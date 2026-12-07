// node test/smoke.mjs — boxes for a few symbols, compares with an inline independent calc.
import { boxFromKlines, locate } from '../js/gann.js';
import { fetchUniverse, fetchKlines, TFS } from '../js/data.js';

const u = await fetchUniverse();
console.log('universe', u.length, u.slice(0, 5).map(x => x.base).join(','));
let bad = 0;
for (const sym of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']) {
  for (const tf of TFS) {
    const k = await fetchKlines(sym, tf, 73);
    const b = boxFromKlines(k);
    const prev = k.slice(0, 72), o = +k[72][1];
    const H = Math.max(o, ...prev.map(r => +r[2])), L = Math.min(o, ...prev.map(r => +r[3]));
    if (Math.abs(H - b.H) > 1e-12 || Math.abs(L - b.L) > 1e-12) bad++;
    const c = locate(b, +k[72][4]);
    console.log(sym, tf, 'pos', (c.pos * 100).toFixed(1) + '%', c.zoneKey, 'near', c.nearest, c.nearestDistPct.toFixed(2) + '%');
  }
}
console.log(bad ? 'MISMATCH ' + bad : 'OK');
