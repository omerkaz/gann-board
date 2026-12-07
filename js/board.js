// board.js — the Board view: one row per coin, one compact Gann ladder per TF.
//
// export mountBoard(el) → { refresh() }
//
// Row click: dispatches  document.dispatchEvent(new CustomEvent('coin:open', { detail: { sym, tf } }))
// (tf = the TF cell that was clicked, or undefined). app.js listens and calls openDetail(sym, tf).
//
// Performance model (~520 rows × 5 TF cells):
//  - Row DOM is built once per coin (when the universe arrives) and kept in `rows`.
//  - On every store notification we walk all cells but only touch the DOM when the cell's
//    box object or price changed (identity check), and then only the parts whose rendered
//    value (marker %, text, zone class) actually changed.
//  - Filter + sort + DOM re-ordering runs at most once per second (timer), or immediately
//    on a user control change. Hidden rows are detached from the DOM.
//  - Level tick marks are a CSS background (built once from gann.LEVELS), not elements.
//  - Tooltips (title) are built lazily on pointerover, not on every tick.

import { state, subscribe, cell, TFS } from './store.js';
import { LEVELS, ZONES } from './gann.js';

const LS_KEY = 'gannBoard.controls.v1';
const PRIMARY = TFS[0]; // '15m'

const DEFAULTS = { q: '', sort: 'rank', dir: 'asc', mid: [], zone: 'all', vol: 0, group: 'All' };

// Asset classes (universe items carry `group`; Binance rows default to 'Crypto').
export const GROUPS = ['Crypto', 'Metals', 'FX', 'Indices', 'Energy', 'Agri'];
const GROUP_TAG = { Crypto: 'CRY', Metals: 'MET', FX: 'FX', Indices: 'IDX', Energy: 'NRG', Agri: 'AGR' };
const groupOf = u => u.group || (u.source === 'fusion' ? 'Other' : 'Crypto');

// 15m zone filter presets (zone idx sets)
const ZONE_FILTERS = [
  ['all', 'All zones', null],
  ['ge8', 'U2-H or >H', [8, 9]],
  ['z9', '>H breakout', [9]],
  ['ab', 'Above MID', [5, 6, 7, 8, 9]],
  ['be', 'Below MID', [0, 1, 2, 3, 4]],
  ['le1', 'L-L2 or <L', [0, 1]],
  ['z0', '<L breakdown', [0]],
  ...ZONES.map(z => ['i' + z.idx, 'only ' + z.key, [z.idx]]),
];
const ZONE_SETS = Object.fromEntries(ZONE_FILTERS.map(([k, , v]) => [k, v && new Set(v)]));

const VOL_FILTERS = [[0, 'all'], [1e6, '> 1M'], [1e7, '> 10M'], [1e8, '> 100M']];

const SORTS = [
  ['rank|asc', 'Volume rank'],
  ['align|desc', 'Align score, high first'],
  ['align|asc', 'Align score, low first'],
  ['chg|desc', '24h change, high first'],
  ['chg|asc', '24h change, low first'],
  ...TFS.flatMap(tf => [[`pos:${tf}|desc`, `${tf} pos, high first`], [`pos:${tf}|asc`, `${tf} pos, low first`]]),
];

// ---------- formatting ----------
// u (optional universe item): broker rows use their `digits`; else FX 5 decimals (JPY pairs 3); else by magnitude.
export function fmtPrice(p, u) {
  if (!(p > 0)) return '–';
  if (u && u.source === 'fusion' && Number.isInteger(u.digits) && u.digits >= 0 && u.digits <= 8) return p.toFixed(u.digits);
  if (u && u.group === 'FX') return p.toFixed(/JPY/.test(u.sym) ? 3 : 5);
  if (p >= 1000) return p.toFixed(2);
  if (p >= 100) return p.toFixed(2);
  if (p >= 1) return p.toFixed(4);
  const d = Math.min(10, Math.ceil(-Math.log10(p)) + 3);
  return p.toFixed(d);
}
function fmtVol(v) {
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(0) + 'K';
  return v.toFixed(0);
}
const fmtPct = (x, d = 2) => (x > 0 ? '+' : '') + x.toFixed(d) + '%';
const hasNum = x => typeof x === 'number' && isFinite(x);

// ---------- persisted controls ----------
function loadCtl() {
  try {
    const o = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
    const c = { ...DEFAULTS, ...o };
    c.mid = Array.isArray(c.mid) ? c.mid.filter(t => TFS.includes(t)) : [];
    if (!(c.zone in ZONE_SETS)) c.zone = 'all';
    if (!SORTS.some(([v]) => v === `${c.sort}|${c.dir}`) && !/^(rank|align|chg|pos:\w+)$/.test(c.sort)) { c.sort = 'rank'; c.dir = 'asc'; }
    c.vol = +c.vol || 0;
    c.q = String(c.q || '');
    if (c.group !== 'All' && !GROUPS.includes(c.group)) c.group = 'All';
    return c;
  } catch { return { ...DEFAULTS }; }
}
function saveCtl(c) { try { localStorage.setItem(LS_KEY, JSON.stringify(c)); } catch { /* storage blocked */ } }

// Tick background for the ladder track, generated from gann.LEVELS (MID emphasized).
function ladderBackground() {
  const imgs = [], pos = [], size = [];
  for (const lv of LEVELS) {
    const mid = lv.key === 'MID';
    const edge = lv.f === 0 || lv.f === 1;
    const col = mid ? 'var(--tick-mid)' : edge ? 'var(--tick-edge)' : 'var(--tick)';
    imgs.push(`linear-gradient(${col},${col})`);
    pos.push(`${(lv.f * 100).toFixed(4)}% 50%`);
    size.push(mid ? '2px 100%' : edge ? '1px 100%' : '1px 70%');
  }
  return { image: imgs.join(','), position: pos.join(','), size: size.join(',') };
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// =====================================================================================
export function mountBoard(root) {
  const ctl = loadCtl();
  root.classList.add('board');
  root.innerHTML = '';

  const lb = ladderBackground();
  root.style.setProperty('--ladder-img', lb.image);
  root.style.setProperty('--ladder-pos', lb.position);
  root.style.setProperty('--ladder-size', lb.size);

  // ---------- controls ----------
  const bar = el('div', 'controls');
  const row0 = el('div', 'ctl-row groups');
  const groupBtns = {};
  for (const g of ['All', ...GROUPS]) {
    const b = el('button', 'gchip' + (g !== 'All' ? ' g-' + g : ''));
    b.type = 'button'; b.dataset.group = g;
    b.append(el('span', 'gl', g), el('span', 'gn', ''));
    groupBtns[g] = b; row0.appendChild(b);
  }
  const row1 = el('div', 'ctl-row');
  const search = el('input', 'ctl-search');
  search.type = 'search'; search.placeholder = 'Search symbol'; search.autocomplete = 'off';
  search.spellcheck = false; search.value = ctl.q; search.setAttribute('aria-label', 'Search symbol');

  const sortSel = el('select', 'ctl-sel');
  sortSel.setAttribute('aria-label', 'Sort');
  for (const [v, t] of SORTS) sortSel.appendChild(new Option('Sort: ' + t, v));

  const volSel = el('select', 'ctl-sel');
  volSel.setAttribute('aria-label', 'Minimum 24h volume');
  for (const [v, t] of VOL_FILTERS) volSel.appendChild(new Option('Vol ' + t, String(v)));
  volSel.value = String(ctl.vol);

  const count = el('span', 'ctl-count', '');
  row1.append(search, sortSel, volSel);

  const row2 = el('div', 'ctl-row');
  const midGrp = el('div', 'chips');
  midGrp.appendChild(el('span', 'ctl-lbl', 'Above MID on:'));
  const chips = {};
  for (const tf of TFS) {
    const b = el('button', 'chip' + (tf === PRIMARY ? ' primary' : ''), tf);
    b.type = 'button'; b.dataset.tf = tf;
    chips[tf] = b; midGrp.appendChild(b);
  }
  const clearBtn = el('button', 'chip clear', 'reset');
  clearBtn.type = 'button'; clearBtn.title = 'Reset all filters';
  const zoneGrp = el('div', 'chips');
  zoneGrp.appendChild(el('span', 'ctl-lbl', PRIMARY + ' zone:'));
  const zoneSel = el('select', 'ctl-sel');
  zoneSel.setAttribute('aria-label', PRIMARY + ' zone filter');
  for (const [v, t] of ZONE_FILTERS) zoneSel.appendChild(new Option(t, v));
  zoneSel.value = ctl.zone;
  zoneGrp.appendChild(zoneSel);
  row2.append(midGrp, zoneGrp, clearBtn, count);
  bar.append(row0, row1, row2);

  // ---------- grid ----------
  const scroller = el('div', 'grid-scroll');
  const grid = el('div', 'grid');
  const head = el('div', 'row head');
  const hcells = {};
  const mkHead = (key, cls, label, title) => {
    const h = el('div', 'hc ' + cls);
    h.dataset.sort = key; h.title = title;
    h.append(el('span', 'hl', label), el('span', 'arr', ''));
    hcells[key] = h; head.appendChild(h);
  };
  mkHead('rank', 'c-rank', '#', 'Sort by 24h volume rank');
  mkHead('chg', 'c-coin', 'Symbol', 'Sort by 24h change');
  for (const tf of TFS) mkHead('pos:' + tf, 'tf-h' + (tf === PRIMARY ? ' primary' : ''), tf, `Sort by position in the ${tf} box`);
  mkHead('align', 'c-align', 'Align', 'Number of TFs with price above MID (0-5)');
  const body = el('div', 'rows');
  grid.append(head, body);
  scroller.appendChild(grid);
  const empty = el('div', 'empty', '');
  scroller.appendChild(empty);

  root.append(bar, scroller);

  // ---------- rows ----------
  const rows = [];            // universe order
  const bySym = new Map();
  let builtFor = null;        // universe array the rows were built from

  function buildSkeleton() {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 18; i++) {
      const r = el('div', 'row skel');
      r.append(el('div', 'c-rank'), el('div', 'c-coin'));
      for (const tf of TFS) {
        const c = el('div', 'tf ld' + (tf === PRIMARY ? ' primary' : ''));
        c.appendChild(el('div', 'trk'));
        r.appendChild(c);
      }
      r.appendChild(el('div', 'c-align'));
      frag.appendChild(r);
    }
    body.replaceChildren(frag);
  }

  // Static (per-universe) row content; re-run when the universe array is replaced.
  function fillStatic(r) {
    const u = r.u, g = groupOf(u);
    r.group = g;
    r.rankEl.textContent = String(u.rank);
    r.baseEl.textContent = u.base;
    r.baseEl.classList.toggle('long', u.base.length >= 7);
    const ch = hasNum(u.change24h);
    r.chgEl.textContent = ch ? fmtPct(u.change24h, 1) : '—';
    r.chgEl.className = 'chg ' + (!ch ? 'nil' : u.change24h >= 0 ? 'up' : 'dn');
    r.tagEl.textContent = GROUP_TAG[g] || g.slice(0, 3).toUpperCase();
    r.tagEl.className = 'gtag g-' + g;
    const vol = hasNum(u.quoteVol) ? ` · 24h vol ${fmtVol(u.quoteVol)} USDT` : '';
    const asOf = u.asOf ? ` · broker snapshot ${new Date(u.asOf).toLocaleTimeString('en-GB', { hour12: false })}` : '';
    r.coinEl.title = `${u.sym} · ${g} · #${u.rank}${vol}${asOf}`;
    r.price = undefined;   // force price text refresh (precision may depend on group)
  }

  function buildRow(u) {
    const r = { u, sym: u.sym, cells: {}, price: undefined, align: -1, alignN: -1 };
    const re = el('div', 'row');
    re.dataset.sym = u.sym;
    r.rankEl = el('div', 'c-rank');
    const coin = r.coinEl = el('div', 'c-coin');
    const l1 = el('div', 'cl1');
    r.baseEl = el('b', 'base'); r.chgEl = el('span', 'chg');
    l1.append(r.baseEl, r.chgEl);
    const l2 = el('div', 'cl2');
    r.priceEl = el('span', 'px'); r.tagEl = el('span', 'gtag');
    l2.append(r.priceEl, r.tagEl);
    coin.append(l1, l2);
    re.append(r.rankEl, coin);
    for (const tf of TFS) {
      const c = el('div', 'tf ld' + (tf === PRIMARY ? ' primary' : ''));
      c.dataset.tf = tf;
      const trk = el('div', 'trk');
      const mk = el('i', 'mk');
      trk.appendChild(mk);
      const tx = el('div', 'tx');
      const pe = el('b', 'pp', '');
      const ze = el('span', 'zk', '');
      tx.append(pe, ze);
      c.append(trk, tx);
      re.appendChild(c);
      r.cells[tf] = { el: c, mk, pe, ze, box: undefined, price: undefined, loc: null, st: 'ld',
        zone: -1, pctTxt: '', left: '', ov: '' };
    }
    r.alignEl = el('div', 'c-align');
    re.appendChild(r.alignEl);
    r.el = re;
    return r;
  }

  // Rows are reused by sym when the universe is replaced (e.g. a new broker snapshot),
  // so per-cell render caches survive and only new symbols get fresh DOM.
  function buildRows(universe) {
    const old = new Map(bySym);
    rows.length = 0; bySym.clear();
    for (const u of universe) {
      const r = old.get(u.sym) || buildRow(u);
      r.u = u;
      fillStatic(r);
      rows.push(r);
      bySym.set(u.sym, r);
    }
    builtFor = universe;
    lastOrderKey = '';
    // per-group counts on the asset-class chips; hide empty classes
    const n = { All: rows.length };
    for (const r of rows) n[r.group] = (n[r.group] || 0) + 1;
    for (const [g, b] of Object.entries(groupBtns)) {
      b.querySelector('.gn').textContent = n[g] ? String(n[g]) : '';
      b.hidden = g !== 'All' && !n[g] && ctl.group !== g;
    }
  }

  // Section header elements (used for 'All' in volume-rank order), cached per group.
  const secEls = {};
  function secEl(g, n) {
    const e = secEls[g] || (secEls[g] = el('div', 'sec g-' + g));
    e.textContent = '';
    e.appendChild(el('span', '', `${g} · ${n}`));
    return e;
  }

  // ---------- patch (cheap, identity-diffed) ----------
  let pendingPatch = false;
  const isHidden = () => root.hidden || root.offsetParent === null;

  function patchCell(r, tf, price) {
    const c = r.cells[tf];
    const box = state.boxes[r.sym]?.[tf];
    if (box === c.box && price === c.price) return false;
    c.box = box; c.price = price;
    let st;
    if (box === undefined) st = 'ld';
    else if (box === null || !(price > 0)) st = 'na';
    else st = 'ok';
    const loc = st === 'ok' ? cell(r.sym, tf) : null;
    if (st === 'ok' && !loc) st = 'na';
    c.loc = loc;
    if (st !== c.st) {
      c.el.classList.remove(c.st);
      c.el.classList.add(st);
      c.st = st;
      if (st !== 'ok') {
        if (c.zone >= 0) c.el.classList.remove('z' + c.zone);
        c.zone = -1;
        c.pctTxt = st === 'na' ? 'n/a' : '';
        c.pe.textContent = c.pctTxt;
        c.ze.textContent = '';
      }
    }
    if (st !== 'ok') return true;
    if (loc.zone !== c.zone) {
      if (c.zone >= 0) c.el.classList.remove('z' + c.zone);
      c.el.classList.add('z' + loc.zone);
      c.zone = loc.zone;
      c.ze.textContent = loc.zoneKey;
    }
    const pctTxt = Math.round(loc.pos * 100) + '%';
    if (pctTxt !== c.pctTxt) { c.pctTxt = pctTxt; c.pe.textContent = pctTxt; }
    const ov = loc.pos < 0 ? 'lo' : loc.pos > 1 ? 'hi' : '';
    if (ov !== c.ov) {
      if (c.ov) c.el.classList.remove('ov-' + c.ov);
      if (ov) c.el.classList.add('ov-' + ov);
      c.ov = ov;
    }
    const left = (Math.min(1, Math.max(0, loc.pos)) * 100).toFixed(1) + '%';
    // marker = full-width layer translated by pos% of its own width → no layout, paint only
    if (left !== c.left) { c.left = left; c.mk.style.transform = `translateX(${left})`; }
    return true;
  }

  function patchAll() {
    if (state.universe !== builtFor && state.universe.length) {
      buildRows(state.universe);
      applyView();
    }
    if (!rows.length) return;
    if (isHidden()) { pendingPatch = true; return; }
    pendingPatch = false;
    let changed = false;
    for (const r of rows) {
      const price = state.prices[r.sym];
      if (price !== r.price) {
        r.price = price;
        r.priceEl.textContent = fmtPrice(price, r.u);
      }
      let rowChanged = false;
      for (const tf of TFS) if (patchCell(r, tf, price)) rowChanged = true;
      if (rowChanged) {
        changed = true;
        let a = 0, n = 0;
        for (const tf of TFS) { const l = r.cells[tf].loc; if (l) { n++; if (l.aboveMid) a++; } }
        if (a !== r.align || n !== r.alignN) {
          if (r.align >= 0) r.alignEl.classList.remove('a' + r.align);
          r.align = a; r.alignN = n;
          r.alignEl.textContent = n ? String(a) : '';
          r.alignEl.classList.add('a' + a);
          r.alignEl.classList.toggle('part', n < TFS.length);
        }
      }
    }
    if (changed) dirty = true;
  }

  // ---------- filter / sort / order (≤ 1/s) ----------
  let dirty = true, lastOrderKey = '';

  function sortVal(r) {
    const s = ctl.sort;
    if (s === 'rank') return r.u.rank;
    if (s === 'align') return r.alignN > 0 ? r.align : null;
    if (s === 'chg') return hasNum(r.u.change24h) ? r.u.change24h : null;
    if (s.startsWith('pos:')) { const l = r.cells[s.slice(4)]?.loc; return l ? l.pos : null; }
    return r.u.rank;
  }

  function applyView() {
    if (!rows.length) return;
    const q = ctl.q.trim().toUpperCase();
    const zset = ZONE_SETS[ctl.zone];
    const mid = ctl.mid;
    const vis = [];
    const grp = ctl.group;
    for (const r of rows) {
      if (grp !== 'All' && r.group !== grp) continue;
      if (q && !r.u.base.toUpperCase().includes(q) && !r.sym.toUpperCase().includes(q)) continue;
      // min-volume filter only applies to rows that have a volume (broker rows have quoteVol null)
      if (ctl.vol && hasNum(r.u.quoteVol) && !(r.u.quoteVol >= ctl.vol)) continue;
      if (mid.length) {
        let ok = true;
        for (const tf of mid) { const l = r.cells[tf].loc; if (!l || !l.aboveMid) { ok = false; break; } }
        if (!ok) continue;
      }
      if (zset) { const l = r.cells[PRIMARY].loc; if (!l || !zset.has(l.zone)) continue; }
      vis.push(r);
    }
    const dir = ctl.dir === 'desc' ? -1 : 1;
    const keyed = vis.map(r => [sortVal(r), r]);
    keyed.sort((A, B) => {
      const a = A[0], b = B[0];
      if (a == null && b == null) return A[1].u.rank - B[1].u.rank;
      if (a == null) return 1;           // no data always last
      if (b == null) return -1;
      if (a !== b) return (a - b) * dir;
      if (ctl.sort === 'align') {        // tie-break: primary TF position
        const pa = A[1].cells[PRIMARY].loc?.pos ?? -1e9, pb = B[1].cells[PRIMARY].loc?.pos ?? -1e9;
        if (pa !== pb) return (pa - pb) * dir;
      }
      return A[1].u.rank - B[1].u.rank;
    });
    const ordered = keyed.map(k => k[1]);
    // group section headers only when showing every class in universe (curated) order
    const sections = grp === 'All' && ctl.sort === 'rank' && ctl.dir === 'asc';
    const key = (sections ? 'S' : '') + ordered.map(r => r.sym).join(',');
    if (key !== lastOrderKey) {
      lastOrderKey = key;
      let nodes;
      if (sections) {
        const per = {};
        for (const r of ordered) per[r.group] = (per[r.group] || 0) + 1;
        nodes = []; let prev = null;
        for (const r of ordered) {
          if (r.group !== prev) { prev = r.group; nodes.push(secEl(r.group, per[r.group])); }
          nodes.push(r.el);
        }
      } else nodes = ordered.map(r => r.el);
      body.replaceChildren(...nodes);
    }
    const total = grp === 'All' ? rows.length : rows.filter(r => r.group === grp).length;
    const filtered = q || ctl.vol || mid.length || zset;
    count.textContent = filtered ? `${ordered.length} / ${total} shown` : `${total} shown`;
    empty.textContent = ordered.length ? '' : 'Nothing matches these filters' + (state.loaded < state.total ? ' (still loading)' : '')
      + (grp !== 'All' && !total ? ` (no ${grp} data yet)` : '') + '.';
    empty.hidden = !!ordered.length;
  }

  setInterval(() => {
    if (pendingPatch && !isHidden()) patchAll();
    if (dirty && !isHidden()) { dirty = false; applyView(); }
  }, 1000);

  // ---------- controls state sync ----------
  function syncControls() {
    const sv = `${ctl.sort}|${ctl.dir}`;
    if ([...sortSel.options].some(o => o.value === sv)) sortSel.value = sv;
    for (const tf of TFS) chips[tf].classList.toggle('on', ctl.mid.includes(tf));
    for (const [g, b] of Object.entries(groupBtns)) b.classList.toggle('on', g === ctl.group);
    for (const [k, h] of Object.entries(hcells)) {
      const on = k === ctl.sort;
      h.classList.toggle('sorted', on);
      h.querySelector('.arr').textContent = on ? (ctl.dir === 'desc' ? '▼' : '▲') : '';
    }
    clearBtn.hidden = !(ctl.q || ctl.vol || ctl.mid.length || ctl.zone !== 'all');
  }
  function changed() { saveCtl(ctl); syncControls(); applyView(); }

  let qTimer = 0;
  search.addEventListener('input', () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => { ctl.q = search.value; changed(); scroller.scrollTop = 0; }, 120);
  });
  sortSel.addEventListener('change', () => {
    const [s, d] = sortSel.value.split('|'); ctl.sort = s; ctl.dir = d; changed();
  });
  volSel.addEventListener('change', () => { ctl.vol = +volSel.value; changed(); });
  zoneSel.addEventListener('change', () => { ctl.zone = zoneSel.value; changed(); });
  row0.addEventListener('click', e => {
    const b = e.target.closest('.gchip');
    if (!b) return;
    ctl.group = b.dataset.group; changed(); scroller.scrollTop = 0;
  });
  midGrp.addEventListener('click', e => {
    const b = e.target.closest('.chip[data-tf]');
    if (!b) return;
    const tf = b.dataset.tf;
    ctl.mid = ctl.mid.includes(tf) ? ctl.mid.filter(t => t !== tf) : TFS.filter(t => t === tf || ctl.mid.includes(t));
    changed();
  });
  clearBtn.addEventListener('click', () => {
    ctl.q = ''; ctl.vol = 0; ctl.mid = []; ctl.zone = 'all';
    search.value = ''; volSel.value = '0'; zoneSel.value = 'all';
    changed();
  });
  head.addEventListener('click', e => {
    const h = e.target.closest('.hc');
    if (!h) return;
    const k = h.dataset.sort;
    const defDir = k === 'rank' ? 'asc' : 'desc';
    if (ctl.sort === k) ctl.dir = ctl.dir === 'desc' ? 'asc' : 'desc';
    else { ctl.sort = k; ctl.dir = defDir; }
    changed();
  });

  // row click → coin:open (app.js turns it into openDetail(sym, tf))
  body.addEventListener('click', e => {
    const re = e.target.closest('.row[data-sym]');
    if (!re) return;
    const tf = e.target.closest('.tf')?.dataset.tf;
    document.dispatchEvent(new CustomEvent('coin:open', { detail: { sym: re.dataset.sym, tf } }));
  });

  // lazy tooltips: built only for the hovered cell
  body.addEventListener('pointerover', e => {
    const c = e.target.closest('.tf');
    if (!c) return;
    const re = c.closest('.row[data-sym]');
    const r = re && bySym.get(re.dataset.sym);
    if (!r) return;
    const tf = c.dataset.tf, cc = r.cells[tf];
    if (cc.st === 'ld') { c.title = `${r.u.base} ${tf}: loading`; return; }
    if (cc.st !== 'ok') { c.title = `${r.u.base} ${tf}: no box (fewer than 73 bars of history, or no data)`; return; }
    const l = cc.loc, b = l.box;
    const fp = v => fmtPrice(v, r.u);
    const lines = [`${r.u.base} ${tf} · price ${fp(l.price)}`,
      `pos ${(l.pos * 100).toFixed(1)}% · zone ${l.zoneKey}`,
      `nearest ${l.nearest} (${fmtPct(l.nearestDistPct)} away)`, ''];
    for (let i = LEVELS.length - 1; i >= 0; i--) {
      const k = LEVELS[i].key, v = b.levels[k];
      lines.push(`${k.padEnd(4)} ${fp(v)}  ${fmtPct((v - l.price) / l.price * 100)}`);
    }
    lines.push('', `box frozen at ${new Date(b.openTime).toISOString().slice(0, 16).replace('T', ' ')} UTC open`);
    if (r.u.asOf) lines.push(`broker price as of ${new Date(r.u.asOf).toLocaleTimeString('en-GB', { hour12: false })}`);
    c.title = lines.join('\n');
  });

  // ---------- init ----------
  syncControls();
  if (state.universe.length) { buildRows(state.universe); patchAll(); applyView(); }
  else buildSkeleton();
  subscribe(() => patchAll());

  return {
    refresh() { if (rows.length) { patchAll(); dirty = false; applyView(); } },
  };
}
