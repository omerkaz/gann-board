// node test/universe_check.mjs — data layer review:
//  (a) fetchUniverse() vs exchangeInfo (SPOT, status TRADING, quote USDT) discrepancies
//  (b) peg-like assets that slip past the STABLE list, bStocks, leveraged-token regex false positives
//  (c) rate-limit facts: weights from headers, shared counter between hosts, CORS headers, rateLimits
//  (d) how many coins have < 73 bars on 1w / 1d (box = null forever until enough history)
// Writes test/universe_result.json.
import { fetchUniverse, fetchKlines } from '../js/data.js';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];
const out = {};
const log = (...a) => console.log(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── (c) headers / weights / CORS ──
async function hdr(host, path) {
  const r = await fetch(host + path, { headers: { Origin: 'https://example.github.io' } });
  await r.arrayBuffer();
  return { status: r.status, w: +r.headers.get('x-mbx-used-weight-1m'), acao: r.headers.get('access-control-allow-origin'),
    expose: r.headers.get('access-control-expose-headers'), retryAfter: r.headers.get('retry-after') };
}
const rl = {};
for (const h of HOSTS) {
  const a = await hdr(h, '/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=73');
  const b = await hdr(h, '/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=73');
  const c = await hdr(h, '/api/v3/ticker/price');
  const other = HOSTS.find(x => x !== h);
  const o1 = await hdr(other, '/api/v3/time');
  const d = await hdr(h, '/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1000');
  const o2 = await hdr(other, '/api/v3/time');
  rl[h] = { klines73Weight: b.w - a.w, tickerPriceAllWeight: c.w - b.w, klines1000Weight: d.w - c.w,
    otherHostCounterMovedByThisHostCalls: (o2.w - o1.w) - 1 /* the /time call itself = 1 */,
    usedWeightNow: d.w, CORS_allowOrigin: a.acao, CORS_exposeHeaders: a.expose };
}
for (const h of HOSTS) {
  const r = await fetch(h + '/api/v3/exchangeInfo?symbol=BTCUSDT'); const j = await r.json();
  rl[h].rateLimits = j.rateLimits;
}
out.rateLimit = rl;
log('rate-limit facts', JSON.stringify(rl, null, 1));

// ── (a) universe vs exchangeInfo ──
const ei = await (await fetch(HOSTS[1] + '/api/v3/exchangeInfo?permissions=SPOT')).json();
const usdt = ei.symbols.filter(s => s.quoteAsset === 'USDT');
const trading = new Map(usdt.filter(s => s.status === 'TRADING').map(s => [s.symbol, s]));
const notTrading = new Map(usdt.filter(s => s.status !== 'TRADING').map(s => [s.symbol, s.status]));
const tick = await (await fetch(HOSTS[0] + '/api/v3/ticker/24hr')).json();
const tk = new Map(tick.map(t => [t.symbol, t]));
const uni = await fetchUniverse();
const inUni = new Set(uni.map(u => u.sym));
const STABLE = new Set(['USDC', 'FDUSD', 'TUSD', 'USDP', 'DAI', 'BUSD', 'EUR', 'USD1', 'XUSD', 'USDE',
  'RLUSD', 'AEUR', 'EURI', 'BFUSD', 'USDS', 'PYUSD', 'TRY', 'BRL', 'UST', 'USTC', 'SUSD', 'GBP', 'JPY']); // mirror of data.js
const now = Date.now();
const reason = sym => { const t = tk.get(sym); const base = sym.slice(0, -4);
  if (!t) return 'no 24hr ticker';
  if (STABLE.has(base)) return 'STABLE list';
  if (/(UP|DOWN|BULL|BEAR)USDT$/.test(sym)) return 'leveraged regex';
  if (!(+t.count > 0)) return 'count==0 (no trades 24h)';
  if (now - t.closeTime >= 864e5) return 'stale closeTime';
  return '?'; };
const excludedTrading = [...trading.keys()].filter(s => !inUni.has(s)).map(s => ({ sym: s, reason: reason(s), quoteVol: +(tk.get(s)?.quoteVolume || 0) }));
const includedNotTrading = uni.filter(u => !trading.has(u.sym)).map(u => ({ sym: u.sym, status: notTrading.get(u.sym) || 'absent from exchangeInfo(SPOT)', count: +tk.get(u.sym).count, quoteVol: u.quoteVol }));
const peg = uni.filter(u => Math.abs(u.price - 1) < 0.02 && Math.abs(u.change24h) < 0.5).map(u => ({ sym: u.sym, price: u.price, ch: u.change24h, rank: u.rank }));
const gold = uni.filter(u => ['PAXG', 'XAUT'].includes(u.base)).map(u => u.sym);
const bStocks = uni.filter(u => /B$/.test(u.base) && u.base.length >= 3 && trading.get(u.sym)?.permissionSets?.flat().length >= 0)
  .map(u => u.base);
const levRegexHits = [...trading.keys()].filter(s => /(UP|DOWN|BULL|BEAR)USDT$/.test(s));
out.universe = { exchangeInfoUSDT: usdt.length, trading: trading.size, notTrading: notTrading.size, fetchUniverse: uni.length,
  excludedTrading, includedNotTrading, pegLikeIncluded: peg, goldIncluded: gold, bStockLikeBases: bStocks, levRegexHitsAmongTrading: levRegexHits,
  stableListNotOnBinanceUSDT: [...STABLE].filter(b => !usdt.some(s => s.baseAsset === b)) };
log('\nexchangeInfo USDT', usdt.length, 'TRADING', trading.size, '| fetchUniverse', uni.length);
log('TRADING but excluded:', JSON.stringify(excludedTrading));
log('included but NOT TRADING:', JSON.stringify(includedNotTrading));
log('peg-like included (|p-1|<2%, |24h|<0.5%):', JSON.stringify(peg));
log('gold tokens included:', gold.join(','));
log('bStock-like bases (…B):', bStocks.join(','));
log('leveraged regex hits among TRADING:', levRegexHits.join(','));

// ── (d) short history: 1w for all coins, 1d for those short on 1w; time the data.js limiter ──
const t0 = Date.now();
let failed = 0;
const w = await Promise.all(uni.map(u => fetchKlines(u.sym, '1w', 73).then(k => [u.sym, k.length]).catch(() => { failed++; return [u.sym, -1]; })));
const dt = (Date.now() - t0) / 1000;
const short1w = w.filter(([, n]) => n >= 0 && n < 73);
const d = await Promise.all(short1w.map(([s]) => fetchKlines(s, '1d', 73).then(k => [s, k.length]).catch(() => [s, -1])));
const short1d = d.filter(([, n]) => n >= 0 && n < 73);
const after = await hdr(HOSTS[0], '/api/v3/time'), after2 = await hdr(HOSTS[1], '/api/v3/time');
out.history = { requests1w: uni.length, seconds: dt, reqPerSec: uni.length / dt, failed,
  short1w: short1w.length, short1d: short1d.length, short1dList: short1d.map(([s, n]) => `${s}:${n}`),
  usedWeightAfter: { [HOSTS[0]]: after.w, [HOSTS[1]]: after2.w } };
log(`\n1w klines for ${uni.length} coins via data.js limiter: ${dt.toFixed(1)}s (${(uni.length / dt).toFixed(1)} req/s), failed ${failed}`);
log(`coins with <73 weekly bars (1w box null): ${short1w.length}/${uni.length};  <73 daily bars: ${short1d.length}`);
log('used weight after:', JSON.stringify(out.history.usedWeightAfter));
writeFileSync(join(HERE, 'universe_result.json'), JSON.stringify(out, null, 2));
