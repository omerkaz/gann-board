// data.js — Binance public market data (CORS-open, no key). Two hosts, rate limited.
// Weight budget: 6000/min per IP; klines(limit<=100) = 2. We stay well under.

// api.binance.com first: its error responses carry CORS headers, so a 429/418 is visible to fetch.
// Both hosts share ONE weight counter per IP — alternating adds redundancy, not capacity.
const HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];
const MAX_CONC = 8;          // concurrent requests
const MIN_GAP_MS = 40;       // ~25 req/s ≈ 3000 weight/min; leaves room for a 2nd device on the same IP
const STABLE = new Set(['USDC', 'FDUSD', 'TUSD', 'USDP', 'DAI', 'BUSD', 'EUR', 'USD1', 'XUSD', 'USDE',
  'RLUSD', 'AEUR', 'EURI', 'BFUSD', 'USDS', 'PYUSD', 'TRY', 'BRL', 'UST', 'USTC', 'SUSD', 'GBP', 'JPY',
  'RWUSD', 'U']);
// Binance leveraged tokens were <MAJOR>UP/DOWN (all delisted) — must never match JUP, SYRUP…
const LEVERAGED = /^(BTC|ETH|BNB|XRP|ADA|DOT|LINK|LTC|TRX|XLM|EOS|FIL|SXP|UNI|AAVE|SUSHI|YFI|1INCH|BCH|XTZ)(UP|DOWN)USDT$|(BULL|BEAR)USDT$/;

export const TFS = ['1m', '3m', '5m', '15m', '1h', '4h', '1d', '1w', '1M'];
// 1M is a calendar month (use currentOpen/nextOpen for boundaries); its TF_MS is a 31-day upper bound.
export const TF_MS = { '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5,
  '1w': 6048e5, '1M': 26784e5 };

let hostIdx = 0, active = 0, last = 0, pausedUntil = 0;
const waiters = [];

function pump() {
  while (waiters.length && active < MAX_CONC) {
    const now = Date.now();
    const wait = Math.max(pausedUntil - now, last + MIN_GAP_MS - now);
    if (wait > 0) { setTimeout(pump, wait); return; }
    last = now; active++;
    waiters.shift()();
  }
}
const slot = (hi = false) => new Promise(r => { hi ? waiters.unshift(r) : waiters.push(r); pump(); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const release = () => { active--; pump(); };

async function get(path, tries = 4, hi = false) {
  await slot(hi);
  try {
    for (let t = 0; t < tries; t++) {
      const host = HOSTS[hostIdx++ % HOSTS.length];
      try {
        const r = await fetch(host + path);
        if (r.status === 429 || r.status === 418) {          // 418 = IP ban: back off hard
          pausedUntil = Math.max(pausedUntil, Date.now() + (r.status === 418 ? 300000 : 60000));
          await sleep(pausedUntil - Date.now());               // honour the pause in-flight too
          continue;
        }
        if (!r.ok) {
          if (r.status === 400) throw Object.assign(new Error('400 ' + path), { fatal: true });
          await sleep(1000 * 2 ** t); continue;
        }
        return await r.json();
      } catch (e) {
        if (e.fatal) throw e;
        // opaque network/CORS error — may be a hidden 429 from data-api (no CORS on errors): back off globally
        pausedUntil = Math.max(pausedUntil, Date.now() + 2000 * 2 ** t);
        await sleep(2000 * 2 ** t);
      }
    }
    throw new Error('failed ' + path);
  } finally { release(); }
}

// Every live Binance spot /USDT coin, excluding stablecoins & leveraged tokens, sorted by 24h quote volume.
export async function fetchUniverse() {
  const t = await get('/api/v3/ticker/24hr');
  const now = Date.now();
  return t.filter(x => x.symbol.endsWith('USDT') && +x.count > 0 && now - x.closeTime < 864e5
      && !STABLE.has(x.symbol.slice(0, -4)) && !LEVERAGED.test(x.symbol))
    .map(x => ({ sym: x.symbol, base: x.symbol.slice(0, -4), quoteVol: +x.quoteVolume,
      change24h: +x.priceChangePercent, price: +x.lastPrice }))
    .sort((a, b) => b.quoteVol - a.quoteVol)
    .map((x, i) => ({ ...x, rank: i + 1 }));
}

// ── Fusion cTrader (metals, FX, indices, energy, agri) — server snapshot published to the `data` branch
// every ~5 min by server/publish.sh. Bars are the broker's own (what the owner's cTrader chart shows);
// the last row per TF is the forming bar rebuilt from M1, or the last closed bar when the market is shut.
const LOCAL = typeof location !== 'undefined' && /^(localhost|127\.|0\.0\.0\.0)/.test(location.hostname);
export const FUSION_BASE = LOCAL ? './server/out/fusion/'
  : 'https://raw.githubusercontent.com/omerkaz/gann-board/data/fusion/';
export const fusionSyms = new Set();
const detailCache = new Map(); // sym → {at, promise}

// {asOf, source, symbols:[{sym, group, digits, price, asOf, bars:{tf:[[t_ms,o,h,l,c],...73]}}]}
export async function fetchFusionSummary() {
  const r = await fetch(FUSION_BASE + 'summary.json?t=' + Math.floor(Date.now() / 60000), { cache: 'no-cache' });
  if (!r.ok) throw new Error('fusion summary ' + r.status);
  const d = await r.json();
  d.symbols.forEach(s => fusionSyms.add(s.sym));
  return d;
}

async function fusionDetail(sym) {
  const c = detailCache.get(sym);
  if (c && Date.now() - c.at < 60000) return c.promise;
  const promise = fetch(FUSION_BASE + sym + '.json?t=' + Math.floor(Date.now() / 60000), { cache: 'no-cache' })
    .then(r => { if (!r.ok) throw new Error('fusion ' + sym + ' ' + r.status); return r.json(); });
  detailCache.set(sym, { at: Date.now(), promise });
  promise.catch(() => detailCache.delete(sym));
  return promise;
}

// Klines for the box (73) or more for charts. Last row = forming candle. Same row format for both sources:
// [openTime_ms, open, high, low, close, ...]. Fusion: up to ~300 bars per TF.
export async function fetchKlines(sym, tf, limit = 73) {
  if (fusionSyms.has(sym)) return ((await fusionDetail(sym)).bars[tf] || []).slice(-limit);
  return get(`/api/v3/klines?symbol=${sym}&interval=${tf}&limit=${limit}`);
}

// All last prices in one call (weight 4). Returns Map sym → price.
export async function fetchPrices() {
  const t = await get('/api/v3/ticker/price', 2, true);   // priority lane: jumps the kline queue
  return new Map(t.map(x => [x.symbol, +x.price]));
}

// Open time of the candle currently forming for tf (Binance: UTC-aligned; 1w opens Monday 00:00 UTC,
// 1M opens on the 1st 00:00 UTC).
export function currentOpen(tf, now = Date.now()) {
  if (tf === '1M') { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); }
  if (tf === '1w') { const mon = 4 * 864e5; return Math.floor((now - mon) / TF_MS['1w']) * TF_MS['1w'] + mon; }
  return Math.floor(now / TF_MS[tf]) * TF_MS[tf];
}

// ── Binance websocket: kline_1m for every coin → live price + local rollover of the small TFs.
// Market-data-only endpoint; ≤1024 streams per connection, ≤5 client msgs/s → subscribe in chunks.
const WS_HOSTS = ['wss://data-stream.binance.vision/stream', 'wss://stream.binance.com:9443/stream'];
export function openKlineStream(syms, onKline, onState = () => {}) {
  let ws, closed = false, tries = 0, hostI = 0;
  const conns = [];
  const chunks = [];
  for (let i = 0; i < syms.length; i += 1000) chunks.push(syms.slice(i, i + 1000));
  function connect(list, slot) {
    const sock = new WebSocket(WS_HOSTS[hostI % WS_HOSTS.length]);
    conns[slot] = sock;
    sock.onopen = async () => {
      tries = 0; onState('open');
      const params = list.map(s => s.toLowerCase() + '@kline_1m');
      for (let i = 0, id = 1; i < params.length; i += 200, id++) {
        if (sock.readyState !== 1) return;
        sock.send(JSON.stringify({ method: 'SUBSCRIBE', params: params.slice(i, i + 200), id }));
        await sleep(300);
      }
    };
    sock.onmessage = ev => {
      const m = JSON.parse(ev.data);
      const k = m.data && m.data.k;
      if (k) onKline(k.s, [k.t, +k.o, +k.h, +k.l, +k.c], k.x);
    };
    sock.onclose = () => {
      onState('closed');
      if (closed) return;
      hostI++; tries++;
      setTimeout(() => connect(list, slot), Math.min(30000, 1000 * 2 ** tries));  // Binance drops after 24h too
    };
    sock.onerror = () => { try { sock.close(); } catch (e) {} };
  }
  chunks.forEach((c, i) => connect(c, i));
  return { close() { closed = true; conns.forEach(c => { try { c.close(); } catch (e) {} }); } };
}