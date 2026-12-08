// store.js — scan orchestrator + state. UI modules only read state and subscribe.
//
// state = {
//   universe: [{sym, base, group, source, rank, quoteVol, change24h, price, asOf?, digits?}],
//             // fusion rows first (Metals, FX, Indices, Energy, Agri — curated order), then crypto by volume
//   activeTfs: [...],                          // TFs being loaded/shown (subset of TFS, TFS order); setActiveTFs()
//   boxes:   { [sym]: { [tf]: box|null } },   // from gann.boxFromKlines (frozen until next candle)
//   status:  { [sym]: { [tf]: 'ok' | 'short' (<73 bars) | 'flat' (H==L) | 'error' (stale box kept, retrying)
//                            | 'unsupported' (broker 1m/3m/5m — needs the live backend) } }   undefined = loading
//   prices:  { [sym]: number },
//   loaded, total,                             // Binance kline fetch progress (initial loads of active TFs)
//   fusionAsOf, wsLive,                        // broker snapshot time; crypto websocket connected?
//   updatedAt, error
// }
// cell(sym, tf) → { box, ...gann.locate(box, price) } | null   ← what UIs render.
// subscribe(fn) → fn(state, reason); reason ∈ 'universe'|'tfs'|'boxes'|'prices'|'error'.
//
// Crypto: REST loads the 73-bar window once per active TF. A kline_1m websocket for every coin then gives the live
// price (~1-2 s) and rolls the 1m/3m/5m/15m windows LOCALLY (box = 72 closed + new open; merging max/min of the
// REST forming bar with later 1m updates is exact). 1h+ refetch via REST at each candle open.
// Fusion: snapshot every 60 s (snapshot itself ~5 min fresh); 1m/3m/5m unsupported until the live backend.

import { boxFromKlines, locate, N } from './gann.js';
import { TFS, TF_MS, fetchUniverse, fetchKlines, fetchPrices, currentOpen, fetchFusionSummary,
  openKlineStream } from './data.js';

export const PRIMARY_TF = '15m';
const LOCAL_TFS = new Set(['1m', '3m', '5m', '15m']);        // rolled locally from the 1m stream
const FUSION_UNSUPPORTED = new Set(['1m', '3m', '5m']);
const PRICE_MS = 15000, FUSION_MS = 60000;
export const state = { universe: [], activeTfs: ['5m', '15m', '1h', '4h', '1d'], boxes: {}, status: {}, prices: {},
  loaded: 0, total: 0, fusionAsOf: 0, wsLive: false, updatedAt: 0, error: null };
const subs = new Set();
let notifyQueued = null;
const pending = new Set();
let crypto = [], fusion = [], started = false, lastWsMsg = 0;
const requested = new Set();          // TFs whose initial crypto load has been queued
const win = {};                       // win[sym][tf] = {closed: [[t,o,h,l,c] ×72], forming: [t,o,h,l,c]} for LOCAL_TFS
const resync = new Set();             // `${sym}|${tf}` REST resyncs in flight

export function subscribe(fn) { subs.add(fn); return () => subs.delete(fn); }
function emit(reason, now = false) {
  if (now) { subs.forEach(f => f(state, reason)); return; }
  pending.add(reason);
  if (notifyQueued) return;                        // coalesce bursts (one render per frame), keep every reason
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : f => setTimeout(f, 16);
  notifyQueued = raf(() => {
    notifyQueued = null;
    const rs = [...pending]; pending.clear();
    for (const r of rs) subs.forEach(f => f(state, r));
  });
}

export function cell(sym, tf) {
  const box = state.boxes[sym]?.[tf];
  const price = state.prices[sym];
  if (!box || !price) return null;
  return { box, ...locate(box, price) };
}

function rebuildUniverse() {
  state.universe = [...fusion, ...crypto].map((u, i) => ({ ...u, rank: i + 1 }));
}

// ── Binance REST
async function loadBox(sym, tf, track, attempt = 0) {
  const want = currentOpen(tf);
  const row = (state.boxes[sym] ||= {}), st = (state.status[sym] ||= {});
  let retry = 0;
  try {
    const k = (await fetchKlines(sym, tf, 73)).map(r => [+r[0], +r[1], +r[2], +r[3], +r[4]]);
    const formingOpen = k.length ? k[k.length - 1][0] : want;
    if (formingOpen < want && attempt < 5) retry = 2000 * (attempt + 1);  // Binance not rolled yet / clock skew
    const box = boxFromKlines(k), prev = row[tf];
    if (!prev || !box || box.openTime >= prev.openTime) {                // ignore out-of-order responses
      row[tf] = box;
      if (LOCAL_TFS.has(tf) && k.length >= N) (win[sym] ||= {})[tf] = initWin(k);
    }
    st[tf] = box ? 'ok' : (k.length < N ? 'short' : 'flat');
  } catch (e) {
    st[tf] = 'error';                                  // keep the previous (stale) box
    if (row[tf] === undefined) row[tf] = null;
    if (attempt < 4) retry = 30000 * 2 ** attempt;     // 30 s, 60 s, 120 s, 240 s
  }
  if (retry) setTimeout(() => loadBox(sym, tf, false, attempt + 1), retry);
  if (track && attempt === 0) state.loaded++;          // each initial job counted once
  emit('boxes');
}

// track=true only for initial loads (progress bar); rollover refetches are silent. Row by row (volume order).
async function loadBoxes(syms, tfs, track) {
  if (!tfs.length) return;
  if (track) state.total += syms.length * tfs.length;
  const jobs = [];
  for (const s of syms) for (const tf of tfs) jobs.push(loadBox(s, tf, track));
  await Promise.all(jobs);
}

// ── Binance websocket → live price + local rollover of LOCAL_TFS
// Window per sym/tf: closed (72), fp = forming bar open time, base = aggregate of the forming bar's COMPLETED
// minutes (or the REST forming bar), cur = latest event of the current minute. Binance revises a minute's values
// while it forms (e.g. the first event can carry a provisional open), so each event REPLACES cur rather than
// being merged — forming = merge(base, cur) is then exactly what REST will report.
const merge = (fp, b, c) => !b ? [fp, c[1], c[2], c[3], c[4]] : !c ? b
  : [fp, b[1], Math.max(b[2], c[2]), Math.min(b[3], c[3]), c[4]];

function initWin(k) {
  const f = k[k.length - 1];
  return { closed: k.slice(-N, -1), fp: f[0], base: f, curT: null, cur: null };
}

function setBox(sym, tf, w) {
  const box = boxFromKlines([...w.closed, merge(w.fp, w.base, w.cur)]);
  state.boxes[sym][tf] = box;
  state.status[sym][tf] = box ? 'ok' : 'flat';
  emit('boxes');
}

function onKline(sym, k) {                       // k = [t1m, o, h, l, c] of the current 1m bar (so far)
  lastWsMsg = Date.now();
  if (!state.wsLive) { state.wsLive = true; emit('prices'); }
  state.prices[sym] = k[4];
  const ws = win[sym];
  if (ws) {
    for (const tf in ws) {
      if (!state.activeTfs.includes(tf)) continue;
      const ms = TF_MS[tf], w = ws[tf];
      const p = Math.floor(k[0] / ms) * ms;
      if (p === w.fp) {
        if (w.curT === k[0]) {
          const openChanged = !w.base && w.cur[1] !== k[1];
          w.cur = k;
          if (openChanged) setBox(sym, tf, w);   // first minute's open revised → box open moves
        } else if (w.curT === null || k[0] > w.curT) {
          if (w.cur) w.base = merge(w.fp, w.base, w.cur);
          w.curT = k[0]; w.cur = k;
        }                                        // k[0] < curT: stale event
      } else if (p > w.fp) {
        // new TF bar. Exact only if it directly follows and this event is its first minute (true open).
        if (p !== w.fp + ms || k[0] !== p) { resyncBox(sym, tf); continue; }
        w.closed.push(merge(w.fp, w.base, w.cur));
        if (w.closed.length > N - 1) w.closed.shift();
        w.fp = p; w.base = null; w.curT = k[0]; w.cur = k;
        setBox(sym, tf, w);
      }                                          // p < fp: stale event, ignore
    }
  }
  emit('prices');
}

function resyncBox(sym, tf) {                    // missed minutes / no-trade gap → REST is the source of truth
  const key = sym + '|' + tf;
  if (resync.has(key)) return;
  resync.add(key);
  delete win[sym][tf];
  loadBox(sym, tf, false).finally(() => resync.delete(key));
}

// ── price polling fallback (only while the websocket is silent)
let priceBusy = false;
async function refreshPrices() {
  if (priceBusy || Date.now() - lastWsMsg < 10000) return;
  if (state.wsLive) { state.wsLive = false; emit('prices'); }
  priceBusy = true;
  try {
    const m = await fetchPrices();
    for (const u of crypto) if (m.has(u.sym)) state.prices[u.sym] = m.get(u.sym);
    state.updatedAt = Date.now();
    if (state.error === 'price refresh failed') state.error = null;
    emit('prices');
  } catch (e) { state.error = 'price refresh failed'; emit('error'); } finally { priceBusy = false; }
}

const lastOpen = {};
function watchCandles() {
  state.updatedAt = Math.max(state.updatedAt, lastWsMsg);
  for (const tf of TFS) {
    const o = currentOpen(tf);
    const rolled = lastOpen[tf] && o !== lastOpen[tf];
    lastOpen[tf] = o;
    if (!rolled || !state.activeTfs.includes(tf) || !requested.has(tf)) continue;
    // websocket-rolled TFs only need REST for coins without a local window (short history, resync, ws down)
    const syms = crypto.map(u => u.sym).filter(s => !(LOCAL_TFS.has(tf) && state.wsLive && win[s]?.[tf]));
    if (syms.length) setTimeout(() => loadBoxes(syms, [tf], false), 3000); // let Binance open the candle
  }
}

// ── Fusion snapshot
function change24h(bars1h, price) {
  if (!bars1h?.length) return null;
  const cut = bars1h[bars1h.length - 1][0] - 864e5;
  let ref = null;
  for (const b of bars1h) if (b[0] <= cut) ref = b[4];
  return ref ? (price / ref - 1) * 100 : null;
}

async function refreshFusion(first = false) {
  let d;
  try { d = await fetchFusionSummary(); } catch (e) {
    if (first) state.error = 'broker snapshot unavailable';
    return false;
  }
  if (!first && d.asOf === state.fusionAsOf) return true;
  fusion = d.symbols.map(s => ({ sym: s.sym, base: s.sym, group: s.group, source: 'fusion', quoteVol: null,
    change24h: change24h(s.bars['1h'], s.price), price: s.price, asOf: s.asOf, digits: s.digits }));
  for (const s of d.symbols) {
    state.prices[s.sym] = s.price;
    const b = (state.boxes[s.sym] ||= {}), st = (state.status[s.sym] ||= {});
    for (const tf of TFS) {
      if (FUSION_UNSUPPORTED.has(tf)) { b[tf] = null; st[tf] = 'unsupported'; continue; }
      b[tf] = boxFromKlines(s.bars[tf]);
      st[tf] = b[tf] ? 'ok' : ((s.bars[tf] || []).length < N ? 'short' : 'flat');
    }
  }
  state.fusionAsOf = d.asOf;
  if (!first) { rebuildUniverse(); emit('prices'); }
  return true;
}

// ── public API
export function setActiveTFs(tfs) {
  const next = TFS.filter(t => tfs.includes(t));
  if (!next.length) return;
  state.activeTfs = next;
  emit('tfs', true);
  if (!started || !crypto.length) return;
  const fresh = next.filter(t => !requested.has(t));
  fresh.forEach(t => requested.add(t));
  loadBoxes(crypto.map(u => u.sym), fresh, true);
}

export async function start() {
  if (started) return;
  started = true;
  const [uni] = await Promise.all([
    fetchUniverse().catch(e => { state.error = 'Binance unreachable (' + e.message + ')'; return []; }),
    refreshFusion(true),
  ]);
  crypto = uni.map(u => ({ ...u, group: 'Crypto', source: 'binance' }));
  for (const u of crypto) state.prices[u.sym] = u.price;
  rebuildUniverse();
  emit('universe', true);
  if (state.error) emit('error', true);
  setInterval(refreshFusion, FUSION_MS);
  if (!crypto.length) return;
  openKlineStream(crypto.map(u => u.sym), onKline, s => { if (s === 'closed') { state.wsLive = false; emit('prices'); } });
  watchCandles();
  setInterval(watchCandles, 5000);
  setInterval(refreshPrices, PRICE_MS);
  const tfs = state.activeTfs.slice();
  tfs.forEach(t => requested.add(t));
  await loadBoxes(crypto.map(u => u.sym), tfs, true);
}

export { TFS };