// gann.js — pure Gann Square-of-144 box math. Single source of truth for levels.
// Parity: ~/markets/pine/mentor_bias_gann_v4.pine (gN=73, gLive=false) == ThiagoSchmitz "Gann Square of 144":
//   H = max(highest(high,72)[1], open)   L = min(lowest(low,72)[1], open)   s = (H-L)/24
// The box is frozen at the current bar's OPEN, so it only changes when a new candle opens;
// in between, only the live price moves inside it.

export const N = 73; // 144/2 + 1

// Levels as fraction of box (0 = L, 1 = H). Order bottom → top.
export const LEVELS = [
  { key: 'L',   f: 0 },
  { key: 'L2',  f: 2 / 24 },
  { key: 'L4',  f: 4 / 24 },
  { key: 'L8',  f: 8 / 24 },
  { key: 'MID', f: 12 / 24 },
  { key: 'U8',  f: 16 / 24 },
  { key: 'U4',  f: 20 / 24 },
  { key: 'U2',  f: 22 / 24 },
  { key: 'H',   f: 1 },
];

// Zones bottom → top. idx 0 = below the box (breakdown), 9 = above the box (breakout).
export const ZONES = [
  { idx: 0, key: '<L',     label: 'Below L (breakdown)' },
  { idx: 1, key: 'L-L2',   label: 'L – L2' },
  { idx: 2, key: 'L2-L4',  label: 'L2 – L4' },
  { idx: 3, key: 'L4-L8',  label: 'L4 – L8' },
  { idx: 4, key: 'L8-MID', label: 'L8 – MID' },
  { idx: 5, key: 'MID-U8', label: 'MID – U8' },
  { idx: 6, key: 'U8-U4',  label: 'U8 – U4' },
  { idx: 7, key: 'U4-U2',  label: 'U4 – U2' },
  { idx: 8, key: 'U2-H',   label: 'U2 – H' },
  { idx: 9, key: '>H',     label: 'Above H (breakout)' },
];

// klines: Binance rows [openTime, open, high, low, close, ...] (strings ok), oldest → newest,
// last row = the currently forming candle. Needs >= N rows.
// Returns the frozen box for the CURRENT candle, or null if not enough history.
export function boxFromKlines(klines) {
  if (!klines || klines.length < N) return null;
  const k = klines.slice(-N);
  const cur = k[N - 1];
  const open = +cur[1];
  let H = open, L = open;
  for (let i = 0; i < N - 1; i++) {
    const h = +k[i][2], l = +k[i][3];
    if (h > H) H = h;
    if (l < L) L = l;
  }
  if (!(H > L)) return null;
  const s = (H - L) / 24;
  const levels = {};
  for (const lv of LEVELS) levels[lv.key] = L + lv.f * (H - L);
  return { H, L, s, levels, openTime: +cur[0], open, close: +cur[4] };
}

// Position of a price inside a box. pos: 0 = L, 0.5 = MID, 1 = H (can be <0 or >1).
export function locate(box, price) {
  if (!box || !(price > 0)) return null;
  const pos = (price - box.L) / (box.H - box.L);
  // classify by price vs level PRICE; a price ON a level belongs to the zone above it.
  // eps = 1e-12 of the range absorbs float error in the level values, far below any tick.
  const eps = 1e-12 * (box.H - box.L);
  let idx;
  if (price < box.L) idx = 0;
  else if (price > box.H) idx = 9;
  else {
    idx = 1;
    for (let i = 1; i < LEVELS.length - 1; i++) if (price >= box.levels[LEVELS[i].key] - eps) idx = i + 1;
  }
  // nearest level and its distance in % of price
  let near = LEVELS[0], best = Infinity;
  for (const lv of LEVELS) {
    const d = Math.abs(price - box.levels[lv.key]);
    if (d < best) { best = d; near = lv; }
  }
  return {
    price, pos, zone: idx, zoneKey: ZONES[idx].key,
    aboveMid: idx >= 5,   // consistent with zone: MID itself belongs to MID-U8
    nearest: near.key, nearestDistPct: (price - box.levels[near.key]) / price * 100,
  };
}