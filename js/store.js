// store.js — scan orchestrator + state. UI modules only read state and subscribe.
//
// state = {
//   universe: [{sym, base, group, source, rank, quoteVol, change24h, price, asOf?, digits?}],
//             // fusion rows first (Metals, FX, Indices, Energy, Agri — curated order), then crypto by volume
//   boxes:   { [sym]: { [tf]: box|null } },   // from gann.boxFromKlines (frozen until next candle)
//   status:  { [sym]: { [tf]: 'ok' | 'short' (<73 bars, new listing) | 'flat' (H==L) | 'error' (stale box kept, retrying) } }
//            // undefined = still loading
//   prices:  { [sym]: number },
//   loaded, total,                             // Binance kline fetch progress (sym×tf jobs, initial load)
//   fusionAsOf,                                // ms timestamp of the broker snapshot (0 = unavailable)
//   updatedAt, error
// }
// cell(sym, tf) → { box, ...gann.locate(box, price) } | null   ← what UIs render.
// subscribe(fn) → fn(state, reason) on every change; reason ∈ 'universe'|'boxes'|'prices'|'error'.
// Binance boxes refetch when a new candle opens (box is frozen at open); live prices every 5 s.
// Fusion rows refresh from the snapshot every 60 s (the snapshot itself is ~5 min fresh).

import { boxFromKlines, locate, N } from './gann.js';
import { TFS, fetchUniverse, fetchKlines, fetchPrices, currentOpen, fetchFusionSummary } from './data.js';

const PRICE_MS = 5000, FUSION_MS = 60000;
export const state = { universe: [], boxes: {}, status: {}, prices: {}, loaded: 0, total: 0, fusionAsOf: 0, updatedAt: 0, error: null };
const subs = new Set();
let notifyQueued = null;
const pending = new Set();
let crypto = [], fusion = [];

export function subscribe(fn) { subs.add(fn); return () => subs.delete(fn); }
function emit(reason, now = false) {
  if (now) { subs.forEach(f => f(state, reason)); return; }
  pending.add(reason);
  if (notifyQueued) return;                        // coalesce bursts (one render per frame), keep every reason
  notifyQueued = requestAnimationFrame(() => {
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

// ── Binance
async function loadBox(sym, tf, track, attempt = 0) {
  const want = currentOpen(tf);
  const row = (state.boxes[sym] ||= {}), st = (state.status[sym] ||= {});
  let retry = 0;
  try {
    const k = await fetchKlines(sym, tf, 73);
    const formingOpen = k.length ? +k[k.length - 1][0] : want;
    if (formingOpen < want && attempt < 5) retry = 2000 * (attempt + 1);  // Binance not rolled yet / clock skew
    const box = boxFromKlines(k), prev = row[tf];
    if (!prev || !box || box.openTime >= prev.openTime) row[tf] = box;     // ignore out-of-order responses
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

// track=true only for the initial load (progress bar); rollover refetches are silent.
async function loadBoxes(syms, tfs, track) {
  if (track) state.total += syms.length * tfs.length;
  const jobs = [];
  for (const s of syms) for (const tf of tfs) jobs.push(loadBox(s, tf, track));
  await Promise.all(jobs);
}

let priceBusy = false;
async function refreshPrices() {
  if (priceBusy) return;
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
  for (const tf of TFS) {
    const o = currentOpen(tf);
    if (lastOpen[tf] && o !== lastOpen[tf]) {
      setTimeout(() => loadBoxes(crypto.map(u => u.sym), [tf], false), 3000); // let Binance open the candle
    }
    lastOpen[tf] = o;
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
      b[tf] = boxFromKlines(s.bars[tf]);
      st[tf] = b[tf] ? 'ok' : ((s.bars[tf] || []).length < N ? 'short' : 'flat');
    }
  }
  state.fusionAsOf = d.asOf;
  if (!first) { rebuildUniverse(); emit('prices'); }
  return true;
}

export async function start() {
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
  watchCandles();
  setInterval(watchCandles, 5000);
  setInterval(refreshPrices, PRICE_MS);
  await loadBoxes(crypto.map(u => u.sym), TFS, true);
}

export { TFS };