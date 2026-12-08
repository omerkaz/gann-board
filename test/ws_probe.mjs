// node test/ws_probe.mjs — 150 s of kline_1m for top + illiquid coins: do we get an event for every minute?
import { fetchUniverse } from '../js/data.js';
const u = await fetchUniverse();
const pick = [...u.slice(0, 5), ...u.slice(-25)].map(x => x.sym);
const ws = new WebSocket('wss://data-stream.binance.vision/stream');
const seen = {}; let n = 0;
ws.onopen = () => ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: pick.map(s => s.toLowerCase() + '@kline_1m'), id: 1 }));
ws.onmessage = ev => {
  const k = JSON.parse(ev.data).data?.k; if (!k) return; n++;
  (seen[k.s] ||= new Set()).add(k.t);
};
await new Promise(r => setTimeout(r, 150000));
ws.close();
const now = Date.now(), m0 = Math.floor((now - 150000) / 60000) * 60000 + 60000, m1 = Math.floor(now / 60000) * 60000;
const want = []; for (let t = m0; t <= m1; t += 60000) want.push(t);
let gaps = 0;
for (const s of pick) {
  const miss = want.filter(t => !seen[s]?.has(t));
  if (miss.length) gaps++;
  console.log(s.padEnd(14), 'events minutes', seen[s]?.size || 0, 'missing', miss.map(t => new Date(t).toISOString().slice(11, 16)).join(','));
}
console.log('msgs', n, 'msgs/s', (n / 150).toFixed(1), 'symbols with missing minutes', gaps, '/', pick.length);
// does REST include zero-volume klines?
const r = await (await fetch(`https://api.binance.com/api/v3/klines?symbol=${pick[pick.length - 1]}&interval=1m&limit=30`)).json();
console.log('REST last30 1m of', pick[pick.length - 1], 'zero-volume rows', r.filter(x => +x[5] === 0).length, 'consecutive?', r.every((x, i) => !i || x[0] - r[i - 1][0] === 60000));
