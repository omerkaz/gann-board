// node test/parity.mjs — js/gann.js vs. independent Python reference (test/ref_gann.py)
// on IDENTICAL Binance klines (fetched once, written to test/fixtures/, fed to both).
// Also: synthetic edge cases, currentOpen(tf) vs real Binance openTimes.
// Writes test/fixtures/parity_batch.json, test/fixtures/parity_ref.json, test/parity_result.json.
import { boxFromKlines, locate, LEVELS, N } from '../js/gann.js';
import { fetchUniverse, fetchKlines, fetchPrices, currentOpen, TFS, TF_MS } from '../js/data.js';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, 'fixtures');
mkdirSync(FIX, { recursive: true });
const KEYS = LEVELS.map(l => l.key);
const EXPECT_ZONE_AT_LEVEL = { L: 1, L2: 2, L4: 3, L8: 4, MID: 5, U8: 6, U4: 7, U2: 8, H: 8 }; // SPEC boundaries
const out = { startedAt: new Date().toISOString(), sample: [], currentOpen: {}, parity: {}, edge: [], issues: [] };
const log = (...a) => console.log(...a);

// ───────────────────────── 1. sample universe ─────────────────────────
const uni = await fetchUniverse();
const prices = await fetchPrices();
const top = uni.slice(0, 25);
const small = uni.slice(-5);                       // lowest 24h quote volume
const cheapest = [...uni].sort((a, b) => a.price - b.price).slice(0, 2); // 1e-6..1e-8 priced coins
const sample = [...new Map([...top, ...small, ...cheapest].map(u => [u.sym, u])).values()];
out.sample = sample.map(u => ({ sym: u.sym, rank: u.rank, price: u.price }));
log(`universe=${uni.length}  sample=${sample.length}: ${sample.map(u => u.base).join(',')}`);

// ───────────────────────── 2. fetch klines ONCE ─────────────────────────
const sets = [];   // {id, sym, tf, klines, tFetch}
await Promise.all(sample.flatMap(u => TFS.map(async tf => {
  const tFetch = Date.now();
  try {
    const k = await fetchKlines(u.sym, tf, 73);
    sets.push({ id: `${u.sym}|${tf}`, sym: u.sym, tf, klines: k, tFetch, tDone: Date.now() });
  } catch (e) { out.issues.push(`fetch ${u.sym} ${tf}: ${e.message}`); }
})));
sets.sort((a, b) => a.id.localeCompare(b.id));
log(`fetched ${sets.length} kline sets`);

// currentOpen vs forming candle openTime of every fetched set
let coChecked = 0, coBad = [];
for (const s of sets) {
  if (!s.klines.length) continue;
  const ot = +s.klines.at(-1)[0];
  const ok = ot === currentOpen(s.tf, s.tFetch) || ot === currentOpen(s.tf, s.tDone);
  coChecked++;
  if (!ok) coBad.push({ id: s.id, binanceOpen: new Date(ot).toISOString(), currentOpen: new Date(currentOpen(s.tf, s.tFetch)).toISOString() });
}
out.currentOpen.liveSets = { checked: coChecked, mismatches: coBad };

// ───────────────────────── 3. build cases ─────────────────────────
function pricesFor(k, box, live) {
  const p = [];
  if (k.length) p.push(+k.at(-1)[4]);                 // forming close
  if (live > 0) p.push(live);                          // live ticker price
  if (box) {
    const r = box.H - box.L;
    for (const key of KEYS) p.push(box.levels[key]);   // exactly on each gann.js level
    for (let i = 0; i < KEYS.length - 1; i++) p.push((box.levels[KEYS[i]] + box.levels[KEYS[i + 1]]) / 2);
    p.push(box.L - 0.1 * r, box.H + 0.1 * r);          // pos < 0, pos > 1
    p.push(box.L - Number.EPSILON * box.L * 2, box.H + Number.EPSILON * box.H * 2); // 1-2 ulp outside
  }
  return p.filter(x => x > 0);
}
const cases = [];
for (const s of sets) {
  const box = boxFromKlines(s.klines);
  const ps = pricesFor(s.klines, box, prices.get(s.sym));
  cases.push({ id: s.id, kind: 'live', sym: s.sym, tf: s.tf, klines: s.klines, prices: ps, tags: ps.map((_, i) => i < 2 ? 'market' : 'jsLevel/synthetic') });
}

// synthetic / edge cases
const row = (t, o, h, l, c) => [t, String(o), String(h), String(l), String(c), '0', t + 1, '0', 1, '0', '0', '0'];
const synth = (bars, curOpen, curH, curL, curC) => {
  const k = bars.map((b, i) => row(i * 60000, b[0], b[1], b[2], b[3]));
  k.push(row(bars.length * 60000, curOpen, curH, curL, curC));
  return k;
};
const rnd = (seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647)(42);
const walk = (n, base, vol) => { const a = []; let p = base; for (let i = 0; i < n; i++) { const o = p; p = Math.max(base * 0.01, p * (1 + (rnd() - 0.5) * vol)); const h = Math.max(o, p) * (1 + rnd() * vol / 4), l = Math.min(o, p) * (1 - rnd() * vol / 4); a.push([o, +h.toPrecision(8), +l.toPrecision(8), p]); } return a.map(b => b.map(x => +(+x).toPrecision(8))); };
const btc1h = sets.find(s => s.id === 'BTCUSDT|1h')?.klines || [];
const edge = [
  ['fewer than 73 bars: 72', btc1h.slice(-72)],
  ['fewer than 73 bars: 1', btc1h.slice(-1)],
  ['fewer than 73 bars: 0', []],
  ['H==L flat (stable-like)', synth(Array(72).fill([1, 1, 1, 1]), 1, 1, 1, 1)],
  ['gap up: open above all prior highs', synth(Array(72).fill(0).map((_, i) => [15, 20, 10, 15]), 25, 26, 24.5, 25.5)],
  ['gap down: open below all prior lows', synth(Array(72).fill(0).map(() => [15, 20, 10, 15]), 5, 5.5, 4, 4.2)],
  ['forming bar extreme high/low must be ignored', synth(Array(72).fill(0).map(() => [15, 20, 10, 15]), 15, 1000, 0.001, 15)],
  ['open == prior high', synth(Array(72).fill(0).map(() => [15, 20, 10, 15]), 20, 21, 19, 20)],
  ['float-nasty 0.1..0.3', synth(Array(72).fill(0).map((_, i) => [0.2, i === 3 ? 0.3 : 0.25, i === 7 ? 0.1 : 0.15, 0.2]), 0.2, 0.2, 0.2, 0.2)],
  ['tiny prices ~1e-8', synth(walk(72, 3.1e-8, 0.08), 3.2e-8, 3.3e-8, 3.0e-8, 3.15e-8)],
  ['large prices ~1e5', synth(walk(72, 98765.43, 0.03), 99000.01, 99100, 98900, 99050)],
  ['random walk 1 (seeded)', synth(walk(72, 1.2345, 0.05), 1.3, 1.31, 1.29, 1.3)],
  ['random walk 2 (seeded)', synth(walk(72, 0.004567, 0.12), 0.0045, 0.0046, 0.0044, 0.00455)],
];
// > 73 rows: gann.js must use only the last 73
const longK = await fetchKlines('BTCUSDT', '15m', 200);
edge.push(['200 rows (only last 73 used)', longK]);
// real recent listings: any sampled set with < 73 bars
for (const s of sets) if (s.klines.length < N) edge.push([`real short history ${s.id} (${s.klines.length} bars)`, s.klines]);
for (const [name, k] of edge) {
  const box = boxFromKlines(k);
  const ps = pricesFor(k, box, 0);
  if (!box && k.length) { const c = +k.at(-1)[4]; ps.push(c * 0.9, c * 1.1); }
  cases.push({ id: 'edge:' + name, kind: 'edge', klines: k, prices: ps, tags: ps.map(() => 'jsLevel/synthetic') });
}

// ───────────────────────── 4. run Python reference ─────────────────────────
function runRef(cs, file) {
  writeFileSync(file, JSON.stringify({ cases: cs.map(c => ({ id: c.id, klines: c.klines, prices: c.prices })) }));
  const txt = execFileSync('python3', [join(HERE, 'ref_gann.py'), '--file', file], { maxBuffer: 512 << 20 }).toString();
  return new Map(JSON.parse(txt).cases.map(c => [c.id, c]));
}
let ref = runRef(cases, join(FIX, 'parity_batch.json'));

// pass 2: prices exactly on the PYTHON levels (Pine formulas L+k*s / H-k*s)
for (const c of cases) {
  const r = ref.get(c.id);
  if (r?.box && !r.box.degenerate) {
    for (const key of KEYS) { c.prices.push(r.box.levels[key]); c.tags.push('pyLevel'); }
    // levels that sit exactly on the 1e-8 decimal grid: a real trade can print exactly there
    for (const [key, v] of Object.entries(r.box.gridLevels || {})) { c.prices.push(v); c.tags.push('grid:' + key); }
  }
}
ref = runRef(cases, join(FIX, 'parity_batch.json'));
writeFileSync(join(FIX, 'parity_ref.json'), JSON.stringify([...ref.values()]));

// ───────────────────────── 5. compare ─────────────────────────
// Proposed fix for gann.js locate(): classify by price vs level price with a tiny tolerance
// (1e-12 of the box range, far below any tick) so a price ON a level belongs to the zone above it.
function zonePatched(box, price) {
  const eps = 1e-12 * (box.H - box.L);
  if (price < box.L) return 0;
  if (price > box.H) return 9;
  let idx = 1;
  for (let i = 1; i < LEVELS.length - 1; i++) if (price >= box.levels[LEVELS[i].key] - eps) idx = i + 1;
  return idx;
}
const X = {}; // tag-class -> {n, jsWrong, pyWrong, patchedWrong}
const xAdd = (tag, js, py, pa, ex) => { const t = tag.startsWith('grid') ? 'grid (real-possible price exactly on level)' : tag;
  const o = X[t] ||= { n: 0, jsWrong: 0, pyFloatWrong: 0, patchedWrong: 0 }; o.n++; if (js !== ex) o.jsWrong++; if (py !== ex) o.pyFloatWrong++; if (pa !== ex) o.patchedWrong++; };
const gridFails = [];
const P = { cases: 0, boxes: 0, nullAgree: 0, nullDisagree: [], hlExact: 0, hlDiff: [],
  maxAbsLevel: 0, maxRelLevel: 0, maxAbsLevelAt: '', maxAbsPos: 0, prices: 0,
  zoneMismatch: [], nearestMismatch: [], aboveMidMismatch: 0, selfZone: [] };
const ulpRel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-300);
for (const c of cases) {
  P.cases++;
  const jb = boxFromKlines(c.klines);
  const r = ref.get(c.id);
  const pyNull = !r.box || r.box.degenerate;
  if (!jb || pyNull) {
    if (!jb && pyNull) P.nullAgree++;
    else P.nullDisagree.push({ id: c.id, js: !!jb, py: r.box ? 'degenerate=' + r.box.degenerate : null });
    if (c.kind === 'edge') out.edge.push({ id: c.id, bars: c.klines.length, js: jb ? 'box' : null, py: r.box ? (r.box.degenerate ? 'degenerate box (H==L)' : 'box') : null });
    continue;
  }
  P.boxes++;
  if (jb.H === r.box.H && jb.L === r.box.L && jb.openTime === r.box.openTime && jb.open === r.box.open) P.hlExact++;
  else P.hlDiff.push({ id: c.id, js: [jb.H, jb.L], py: [r.box.H, r.box.L] });
  for (const key of KEYS) {
    const d = Math.abs(jb.levels[key] - r.box.levels[key]);
    const rel = d / (jb.H - jb.L);
    if (d > P.maxAbsLevel) { P.maxAbsLevel = d; P.maxAbsLevelAt = `${c.id} ${key} js=${jb.levels[key]} py=${r.box.levels[key]}`; }
    if (rel > P.maxRelLevel) P.maxRelLevel = rel;
  }
  c.prices.forEach((p, i) => {
    P.prices++;
    const j = locate(jb, p), y = r.results[i];
    P.maxAbsPos = Math.max(P.maxAbsPos, Math.abs(j.pos - y.pos));
    if (j.zone !== y.zone) {
      // is the price within a few ulp of a boundary level?
      const nearLv = KEYS.map(k => [k, ulpRel(p, jb.levels[k]), ulpRel(p, r.box.levels[k])]).sort((a, b) => Math.min(a[1], a[2]) - Math.min(b[1], b[2]))[0];
      P.zoneMismatch.push({ id: c.id, price: p, jsZone: j.zone, pyZone: y.zone, jsPos: j.pos, pyPos: y.pos,
        nearestLevel: nearLv[0], relToJsLevel: nearLv[1], relToPyLevel: nearLv[2], boundary: Math.min(nearLv[1], nearLv[2]) < 1e-12 });
    }
    if (j.nearest !== y.nearest) {
      const dj = Math.abs(p - jb.levels[j.nearest]), dy = Math.abs(p - jb.levels[y.nearest]);
      P.nearestMismatch.push({ id: c.id, price: p, js: j.nearest, py: y.nearest, tie: ulpRel(dj, dy) < 1e-9 || Math.abs(dj - dy) < 1e-12 * p });
    }
    if (j.aboveMid !== y.aboveMid) P.aboveMidMismatch++;
    const pz = zonePatched(jb, p);
    xAdd(c.tags[i], j.zone, y.zone, pz, y.zoneExact);
    if ((c.tags[i].startsWith('grid') || c.tags[i] === 'market') && j.zone !== y.zoneExact) gridFails.push({ id: c.id, tag: c.tags[i], price: p, js: j.zone, exact: y.zoneExact, jsPos: j.pos });
  });
  // gann.js self-consistency: a price exactly on its own level must land in the SPEC zone
  for (const key of KEYS) {
    const z = locate(jb, jb.levels[key]).zone;
    if (z !== EXPECT_ZONE_AT_LEVEL[key]) P.selfZone.push({ id: c.id, level: key, got: z, want: EXPECT_ZONE_AT_LEVEL[key], pos: locate(jb, jb.levels[key]).pos, f: LEVELS.find(l => l.key === key).f });
  }
  if (c.kind === 'edge') out.edge.push({ id: c.id, bars: c.klines.length, H: jb.H, L: jb.L, open: jb.open, pyH: r.box.H, pyL: r.box.L });
}
out.parity = P; out.exactOracle = X; out.gridFails = gridFails;

// ───────────────────────── 6. currentOpen vs 1000 historical candles per tf ─────────────────────────
for (const tf of TFS) {
  const k = await fetchKlines('BTCUSDT', tf, 1000);
  let bad = 0, gaps = 0, first = null;
  for (let i = 0; i < k.length; i++) {
    const ot = +k[i][0];
    const okStart = currentOpen(tf, ot) === ot;
    const okEnd = currentOpen(tf, ot + TF_MS[tf] - 1) === ot;
    const okNext = currentOpen(tf, ot + TF_MS[tf]) === ot + TF_MS[tf];
    if (!(okStart && okEnd && okNext)) { bad++; first ??= new Date(ot).toISOString(); }
    if (i && ot - +k[i - 1][0] !== TF_MS[tf]) gaps++;
  }
  const lastOt = +k.at(-1)[0];
  out.currentOpen[tf] = { candles: k.length, from: new Date(+k[0][0]).toISOString(), to: new Date(lastOt).toISOString(),
    mismatches: bad, firstBad: first, nonUniformSpacing: gaps,
    weekday: tf === '1w' ? [...new Set(k.map(r => new Date(+r[0]).getUTCDay()))] : undefined,
    liveForming: lastOt === currentOpen(tf) };
}
// hand-picked boundaries
const mon = Date.UTC(2026, 11, 7);  // Monday 2026-12-07 00:00 UTC
out.currentOpen.handpicked = {
  'Mon 00:00:00.000 -> same': currentOpen('1w', mon) === mon,
  'Sun 23:59:59.999 -> prev Mon': currentOpen('1w', mon - 1) === mon - 7 * 864e5,
  'Thu 1970-01-01 -> Mon 1969-12-29': currentOpen('1w', 0) === -3 * 864e5,
  '4h 03:59:59.999 -> 00:00': currentOpen('4h', mon + 4 * 36e5 - 1) === mon,
  '4h 04:00 -> 04:00': currentOpen('4h', mon + 4 * 36e5) === mon + 4 * 36e5,
  '1d 23:59:59.999 -> 00:00': currentOpen('1d', mon + 864e5 - 1) === mon,
};

// ───────────────────────── 7. report ─────────────────────────
writeFileSync(join(HERE, 'parity_result.json'), JSON.stringify(out, null, 2));
const realZone = P.zoneMismatch.filter(z => !z.boundary), boundZone = P.zoneMismatch.filter(z => z.boundary);
log('\n=== PARITY gann.js vs ref_gann.py ===');
log(`cases ${P.cases} (live ${cases.filter(c => c.kind === 'live').length}, edge ${cases.filter(c => c.kind === 'edge').length}) · boxes ${P.boxes} · null/degenerate agree ${P.nullAgree} · disagree ${P.nullDisagree.length}`);
log(`H/L/open/openTime bit-identical: ${P.hlExact}/${P.boxes}`);
log(`max |level diff| = ${P.maxAbsLevel.toExponential(3)}  (max rel to box range ${P.maxRelLevel.toExponential(3)})  at ${P.maxAbsLevelAt}`);
log(`max |pos diff| = ${P.maxAbsPos.toExponential(3)} over ${P.prices} prices`);
log(`zone mismatches: ${P.zoneMismatch.length}  (at-boundary float ties ${boundZone.length}, real ${realZone.length})`);
for (const z of P.zoneMismatch.slice(0, 15)) log('  ', z.id, 'price', z.price, 'js', z.jsZone, 'py', z.pyZone, 'near', z.nearestLevel, 'boundary', z.boundary);
log(`nearest mismatches: ${P.nearestMismatch.length} (ties ${P.nearestMismatch.filter(n => n.tie).length})  aboveMid mismatches: ${P.aboveMidMismatch}`);
log('zone vs EXACT rational oracle (ref_gann.py Fraction arithmetic), by price class:');
for (const [t, o] of Object.entries(X)) log(`   ${t.padEnd(46)} n=${String(o.n).padStart(5)}  gann.js wrong ${o.jsWrong}  py-float wrong ${o.pyFloatWrong}  proposed-fix wrong ${o.patchedWrong}`);
for (const g of [...gridFails.filter(g => g.tag === 'market'), ...gridFails.slice(0, 6)]) log('   fail:', JSON.stringify(g));
log(`gann.js self-zone failures (price == own level lands in wrong SPEC zone): ${P.selfZone.length}`);
const byLevel = {}; for (const s of P.selfZone) byLevel[s.level] = (byLevel[s.level] || 0) + 1; log('   by level:', JSON.stringify(byLevel));
for (const s of P.selfZone.slice(0, 5)) log('  ', s.id, s.level, 'got', s.got, 'want', s.want, 'pos', s.pos, 'f', s.f);
log('null/degenerate disagreements:', JSON.stringify(P.nullDisagree));
log('\n=== EDGE CASES ===');
for (const e of out.edge) log('  ', JSON.stringify(e));
log('\n=== currentOpen ===');
log('live sets checked', coChecked, 'mismatches', coBad.length, coBad.slice(0, 5));
for (const tf of TFS) log('  ', tf, JSON.stringify(out.currentOpen[tf]));
log('  handpicked', JSON.stringify(out.currentOpen.handpicked));
if (out.issues.length) log('issues:', out.issues);
const pass = P.nullDisagree.length === 0 && P.hlExact === P.boxes && realZone.length === 0 && coBad.length === 0
  && TFS.every(tf => out.currentOpen[tf].mismatches === 0) && Object.values(out.currentOpen.handpicked).every(Boolean);
log(pass ? '\nPARITY: PASS (see boundary notes)' : '\nPARITY: FAIL');
process.exit(pass ? 0 : 1);
