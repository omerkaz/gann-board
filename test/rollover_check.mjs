// node test/rollover_check.mjs — real store in node: load 1m/3m/5m/15m for all coins, cross a 5m rollover on the
// websocket, then compare every locally-rolled box with a fresh REST box (same candle).
import * as S from '../js/store.js';
import { fetchKlines } from '../js/data.js';
import { boxFromKlines } from '../js/gann.js';

S.setActiveTFs(['1m', '3m', '5m', '15m']);
const t0 = Date.now();
await S.start();
console.log('loaded', S.state.loaded, '/', S.state.total, 'in', ((Date.now() - t0) / 1000).toFixed(0), 's; wsLive', S.state.wsLive);
const wait = 300000 - Date.now() % 300000 + 20000;
console.log('waiting', Math.round(wait / 1000), 's for a 5m rollover');
await new Promise(r => setTimeout(r, wait));
const syms = S.state.universe.filter(u => u.source === 'binance').slice(0, 40).map(u => u.sym);
const res = {}; const diffs = [];
for (const s of syms) for (const tf of ['1m', '3m', '5m']) {
  const loc = S.state.boxes[s]?.[tf]; if (!loc) continue;
  const k = await fetchKlines(s, tf, 73);
  const ref = boxFromKlines(k); if (!ref) continue;
  const r = (res[tf] ||= { n: 0, same: 0, sameHL: 0, staleCandle: 0 });
  r.n++;
  if (ref.openTime !== loc.openTime) { r.staleCandle++; diffs.push({ s, tf, why: 'candle', loc: loc.openTime, ref: ref.openTime }); continue; }
  const hl = Math.abs(ref.H - loc.H) < 1e-12 && Math.abs(ref.L - loc.L) < 1e-12;
  if (hl) r.sameHL++;
  if (hl && Math.abs(ref.open - loc.open) < 1e-12) r.same++;
  else diffs.push({ s, tf, loc: [loc.open, loc.H, loc.L], ref: [ref.open, ref.H, ref.L] });
}
console.log(JSON.stringify(res));
console.log(JSON.stringify(diffs.slice(0, 8)));
process.exit(0);
