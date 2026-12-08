// board.js — the Board view: one row per coin, one compact Gann ladder per active TF.
//
// export mountBoard(el) → { refresh() }
// export savedActiveTfs() → the persisted (or device-default) TF column set, in TFS order.
//
// Row click: dispatches  document.dispatchEvent(new CustomEvent('coin:open', { detail: { sym, tf } }))
// (tf = the TF cell that was clicked, or undefined). app.js listens and calls openDetail(sym, tf).
//
// Timeframes: the 'Timeframes' picker owns the column set. It persists the choice in localStorage
// and calls store.setActiveTFs(list) (list in TFS order); the store lazily fetches newly enabled TFs
// and emits reason 'tfs'. The board renders whatever state.activeTfs says (source of truth).
//
// Performance model (~520 rows × up to 9 TF cells):
//  - Row DOM is built once per coin (when the universe arrives) and kept in `rows`. TF cells are
//    created lazily the first time a TF is active; inactive TF cells are hidden by one generated
//    stylesheet rule per TF (no per-cell DOM work when the picker changes).
//  - On every store notification we walk the active cells but only touch the DOM when the cell's
//    box object, status or price changed (identity check), and then only the parts whose rendered
//    value (marker %, text, zone class) actually changed.
//  - Filter + sort + DOM re-ordering runs at most once per second (timer), or immediately
//    on a user control change. Hidden rows are detached from the DOM.
//  - Level tick marks are a CSS background (built once from gann.LEVELS), not elements.
//  - Tooltips (title) are built lazily on pointerover, not on every tick.

import * as S from './store.js';
import { LEVELS, ZONES } from './gann.js';

const { state, subscribe, cell, TFS } = S;
const PRIMARY = S.PRIMARY_TF || '15m';

const LS_KEY = 'gannBoard.controls.v1';
const TF_KEY = 'gannBoard.tfs.v1';
const PATCH_GAP_MS = 250;   // max ~4 DOM patch passes per second
const DESKTOP_TFS = ['1m', '3m', '5m', '15m', '1h', '4h', '1d', '1w'];
const PHONE_TFS = ['5m', '15m', '1h', '4h', '1d'];
export const BROKER_LTF_MSG = 'Broker 1m/3m/5m needs the live backend';

// TF column groups (visual only)
const TF_GROUP = { '1m': 'LTF', '3m': 'LTF', '5m': 'LTF', '15m': 'core', '1h': 'core', '4h': 'core',
  '1d': 'HTF', '1w': 'HTF', '1M': 'HTF' };
const tfGroup = tf => TF_GROUP[tf] || 'core';

const DEFAULTS = { q: '', sort: 'rank', dir: 'asc', mid: [], zone: 'all', vol: 0, group: 'All' };

// Asset classes (universe items carry `group`; Binance rows default to 'Crypto').
export const GROUPS = ['Crypto', 'Metals', 'FX', 'Indices', 'Energy', 'Agri'];
const GROUP_TAG = { Crypto: 'CRY', Metals: 'MET', FX: 'FX', Indices: 'IDX', Energy: 'NRG', Agri: 'AGR' };
const groupOf = u => u.group || (u.source === 'fusion' ? 'Other' : 'Crypto');

// primary-TF zone filter presets (zone idx sets)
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

const BASE_SORTS = [
  ['rank|asc', 'Volume rank'],
  ['align|desc', 'Align score, high first'],
  ['align|asc', 'Align score, low first'],
  ['chg|desc', '24h change, high first'],
  ['chg|asc', '24h change, low first'],
];
const sortsFor = tfs => [...BASE_SORTS,
  ...tfs.flatMap(tf => [[`pos:${tf}|desc`, `${tf} pos, high first`], [`pos:${tf}|asc`, `${tf} pos, low first`]])];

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
    if (!sortsFor(TFS).some(([v]) => v === `${c.sort}|${c.dir}`)) { c.sort = 'rank'; c.dir = 'asc'; }
    c.vol = +c.vol || 0;
    c.q = String(c.q || '');
    if (c.group !== 'All' && !GROUPS.includes(c.group)) c.group = 'All';
    return c;
  } catch { return { ...DEFAULTS }; }
}
function saveCtl(c) { try { localStorage.setItem(LS_KEY, JSON.stringify(c)); } catch { /* storage blocked */ } }

// Saved TF column set (TFS order), else the device default (desktop > 900px wide, else phone).
export function savedActiveTfs() {
  try {
    const a = JSON.parse(localStorage.getItem(TF_KEY) || 'null');
    if (Array.isArray(a)) { const f = TFS.filter(t => a.includes(t)); if (f.length) return f; }
  } catch { /* ignore */ }
  const def = (window.innerWidth || 1024) > 900 ? DESKTOP_TFS : PHONE_TFS;
  const f = TFS.filter(t => def.includes(t));
  return f.length ? f : TFS.slice();
}
function saveTfs(a) { try { localStorage.setItem(TF_KEY, JSON.stringify(a)); } catch { /* storage blocked */ } }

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

  // generated per active-TF-set rules (hide inactive TF columns/chips, group separators)
  const dynStyle = el('style');
  dynStyle.dataset.gann = 'board-tfs';
  document.head.appendChild(dynStyle);

  // active TF set: state.activeTfs is the source of truth; localSel covers an older store without it
  let localSel = savedActiveTfs();
  const activeTfs = () => {
    const a = state.activeTfs;
    if (Array.isArray(a) && a.length) { const f = TFS.filter(t => a.includes(t)); if (f.length) return f; }
    return localSel;
  };
  let act = [];          // active TFs (TFS order), as currently rendered
  let actKey = '';
  let zt = PRIMARY;      // TF used for the zone filter / tie-break (PRIMARY, or smallest active)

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

  // Timeframes picker (horizontal scroll row; chips grouped LTF / core / HTF)
  const tfRow = el('div', 'ctl-row tfpick');
  tfRow.setAttribute('role', 'group');
  tfRow.setAttribute('aria-label', 'Timeframe columns');
  tfRow.appendChild(el('span', 'ctl-lbl', 'Timeframes'));
  const pickBtns = {};
  let prevG = null;
  for (const tf of TFS) {
    const g = tfGroup(tf);
    if (g !== prevG) { tfRow.appendChild(el('span', 'tfg-l', g)); prevG = g; }
    const b = el('button', 'chip pick' + (tf === PRIMARY ? ' primary' : ''), tf);
    b.type = 'button'; b.dataset.pick = tf;
    b.title = `${tf} column (each timeframe loads about 520 requests)`;
    pickBtns[tf] = b; tfRow.appendChild(b);
  }

  const row1 = el('div', 'ctl-row');
  const search = el('input', 'ctl-search');
  search.type = 'search'; search.placeholder = 'Search symbol'; search.autocomplete = 'off';
  search.spellcheck = false; search.value = ctl.q; search.setAttribute('aria-label', 'Search symbol');

  const sortSel = el('select', 'ctl-sel');
  sortSel.setAttribute('aria-label', 'Sort');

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
  for (const tf of TFS) {   // inactive TFs are hidden by the generated stylesheet ([data-tf])
    const b = el('button', 'chip' + (tf === PRIMARY ? ' primary' : ''), tf);
    b.type = 'button'; b.dataset.tf = tf;
    chips[tf] = b; midGrp.appendChild(b);
  }
  const clearBtn = el('button', 'chip clear', 'reset');
  clearBtn.type = 'button'; clearBtn.title = 'Reset all filters';
  const zoneGrp = el('div', 'chips');
  const zoneLbl = el('span', 'ctl-lbl', PRIMARY + ' zone:');
  zoneGrp.appendChild(zoneLbl);
  const zoneSel = el('select', 'ctl-sel');
  zoneSel.setAttribute('aria-label', PRIMARY + ' zone filter');
  for (const [v, t] of ZONE_FILTERS) zoneSel.appendChild(new Option(t, v));
  zoneSel.value = ctl.zone;
  zoneGrp.appendChild(zoneSel);
  row2.append(midGrp, zoneGrp, clearBtn, count);
  bar.append(row0, tfRow, row1, row2);

  // ---------- grid ----------
  const scroller = el('div', 'grid-scroll');
  const grid = el('div', 'grid');
  const heads = el('div', 'heads');
  const ghead = el('div', 'row ghead');
  const head = el('div', 'row head');
  const hcells = {};
  const mkHead = (key, cls, label, title, tf) => {
    const h = el('div', 'hc ' + cls);
    h.dataset.sort = key; h.title = title;
    if (tf) h.dataset.tf = tf;
    h.append(el('span', 'hl', label), el('span', 'arr', ''));
    hcells[key] = h; head.appendChild(h);
  };
  mkHead('rank', 'c-rank', '#', 'Sort by 24h volume rank');
  mkHead('chg', 'c-coin', 'Symbol', 'Sort by 24h change');
  for (const tf of TFS) mkHead('pos:' + tf, 'tf-h' + (tf === PRIMARY ? ' primary' : ''), tf, `Sort by position in the ${tf} box`, tf);
  mkHead('align', 'c-align', 'Align', 'Active TFs with price above MID');
  heads.append(ghead, head);
  const body = el('div', 'rows');
  grid.append(heads, body);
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
        c.dataset.tf = tf;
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

  // TF cell, created on first use and inserted in TFS order (between the coin and align columns).
  function ensureCell(r, tf) {
    if (r.cells[tf]) return r.cells[tf];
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
    let before = r.alignEl;
    for (let i = TFS.indexOf(tf) + 1; i < TFS.length; i++) if (r.cells[TFS[i]]) { before = r.cells[TFS[i]].el; break; }
    r.el.insertBefore(c, before);
    return (r.cells[tf] = { el: c, mk, pe, ze, box: undefined, price: undefined, sts: undefined, loc: null, st: 'ld',
      zone: -1, pctTxt: '', left: '', ov: '' });
  }

  function buildRow(u) {
    const r = { u, sym: u.sym, cells: {}, price: undefined, align: -1, alignN: -1, alignD: -1 };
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
    r.alignEl = el('div', 'c-align');
    r.alNum = el('b', 'an', ''); r.alDen = el('small', 'ad', '');
    r.alignEl.append(r.alNum, r.alDen);
    re.append(r.rankEl, coin, r.alignEl);
    r.el = re;
    for (const tf of act) ensureCell(r, tf);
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

  // ---------- active TF set → columns, header, controls ----------
  function applyTfs() {
    const a = activeTfs();
    const key = a.join(',');
    if (key === actKey) return false;
    actKey = key; act = a;
    zt = a.includes(PRIMARY) ? PRIMARY : a[0];

    // hide inactive columns + their 'Above MID' chips; subtle separator at each group start
    const css = [];
    for (const tf of TFS) if (!a.includes(tf)) css.push(`.board [data-tf="${tf}"]{display:none}`);
    let pg = null;
    a.forEach((tf, i) => {
      const g = tfGroup(tf);
      if (i > 0 && g !== pg) css.push(`.board .tf[data-tf="${tf}"],.board .hc[data-tf="${tf}"]{border-left:1px solid var(--gsep)}`);
      pg = g;
    });
    dynStyle.textContent = css.join('\n');
    const nP = a.includes(PRIMARY) ? 1 : 0;
    root.style.setProperty('--tf-cols', a.map(tf => (tf === PRIMARY ? 'var(--w-tf1)' : 'var(--w-tf)')).join(' '));
    root.style.setProperty('--tf-w', `calc(${nP} * var(--w-tf1) + ${a.length - nP} * var(--w-tf))`);

    // group header row (LTF / core / HTF spans over the active columns)
    const kids = [el('div', 'c-rank'), el('div', 'c-coin')];
    for (let i = 0; i < a.length;) {
      const g = tfGroup(a[i]);
      let n = 0;
      while (i < a.length && tfGroup(a[i]) === g) { n++; i++; }
      const d = el('div', 'gh gh-' + g, g);
      d.style.gridColumn = 'span ' + n;
      kids.push(d);
    }
    kids.push(el('div', 'c-align'));
    ghead.replaceChildren(...kids);

    // lazily create cells for newly active TFs; force align recompute
    for (const r of rows) { for (const tf of a) ensureCell(r, tf); r.alignD = -1; }

    // controls that depend on the set
    const sorts = sortsFor(a);
    sortSel.replaceChildren(...sorts.map(([v, t]) => new Option('Sort: ' + t, v)));
    const midBefore = ctl.mid.length;
    ctl.mid = ctl.mid.filter(t => a.includes(t));
    let ctlChanged = ctl.mid.length !== midBefore;
    if (!sorts.some(([v]) => v === `${ctl.sort}|${ctl.dir}`) && !(ctl.sort.startsWith('pos:') && a.includes(ctl.sort.slice(4)))) {
      ctl.sort = 'rank'; ctl.dir = 'asc'; ctlChanged = true;
    }
    if (ctlChanged) saveCtl(ctl);
    zoneLbl.textContent = zt + ' zone:';
    zoneLbl.title = zt === PRIMARY ? '' : `${PRIMARY} is not active; using ${zt}`;
    zoneSel.setAttribute('aria-label', zt + ' zone filter');
    for (const tf of TFS) {
      const on = a.includes(tf);
      pickBtns[tf].classList.toggle('on', on);
      pickBtns[tf].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    syncControls();
    lastOrderKey = '';
    dirty = true;
    return true;
  }

  function setTfs(next) {
    localSel = next;
    saveTfs(next);
    if (typeof S.setActiveTFs === 'function') S.setActiveTFs(next);
    if (applyTfs()) { patchAll(); applyView(); dirty = false; }
  }

  // ---------- patch (cheap, identity-diffed) ----------
  let pendingPatch = false;
  const isHidden = () => root.hidden || root.offsetParent === null;

  function patchCell(r, tf, price) {
    const c = r.cells[tf];
    const box = state.boxes[r.sym]?.[tf];
    const sts = state.status[r.sym]?.[tf];
    if (box === c.box && price === c.price && sts === c.sts) return false;
    c.box = box; c.price = price; c.sts = sts;
    let st;
    if (sts === 'unsupported') st = 'un';
    else if (box === undefined && sts === undefined) st = 'ld';
    else if (!box || !(price > 0)) st = 'na';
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
        if (c.ov) { c.el.classList.remove('ov-' + c.ov); c.ov = ''; }
        c.zone = -1;
        c.pctTxt = st === 'na' ? 'n/a' : st === 'un' ? '—' : '';
        c.pe.textContent = c.pctTxt;
        c.ze.textContent = '';
        c.left = '';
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

  // align = active TFs above MID / active TFs that can have a box for this row. Excluded from the
  // denominator: 'unsupported' (broker LTF) and permanent 'short'/'flat' (e.g. 1M on young coins).
  // 'part' (dimmed) = some counted TFs still loading or failed.
  function patchAlign(r) {
    let a = 0, n = 0, d = 0;
    for (const tf of act) {
      const c = r.cells[tf];
      if (c.st === 'un' || (c.st === 'na' && (c.sts === 'short' || c.sts === 'flat'))) continue;
      d++;
      if (c.loc) { n++; if (c.loc.aboveMid) a++; }
    }
    if (a === r.align && n === r.alignN && d === r.alignD) return;
    if (r.alignCls) r.alignEl.classList.remove(r.alignCls);
    r.align = a; r.alignN = n; r.alignD = d;
    r.alNum.textContent = n ? String(a) : '';
    r.alDen.textContent = n ? '/' + d : '';
    r.alignCls = 'a' + (d ? Math.round(a / d * 5) : 0);
    r.alignEl.classList.add(r.alignCls);
    r.alignEl.classList.toggle('part', n < d);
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
      let rowChanged = r.alignD < 0;
      for (const tf of act) if (patchCell(r, tf, price)) rowChanged = true;
      if (rowChanged) { changed = true; patchAlign(r); }
    }
    if (changed) dirty = true;
  }

  // ---------- filter / sort / order (≤ 1/s) ----------
  let dirty = true, lastOrderKey = '';

  function sortVal(r) {
    const s = ctl.sort;
    if (s === 'rank') return r.u.rank;
    if (s === 'align') return r.alignN > 0 && r.alignD > 0 ? r.align / r.alignD : null;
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
        for (const tf of mid) { const l = r.cells[tf]?.loc; if (!l || !l.aboveMid) { ok = false; break; } }
        if (!ok) continue;
      }
      if (zset) { const l = r.cells[zt]?.loc; if (!l || !zset.has(l.zone)) continue; }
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
      if (ctl.sort === 'align') {        // tie-break: zone TF position (primary, or smallest active)
        const pa = A[1].cells[zt]?.loc?.pos ?? -1e9, pb = B[1].cells[zt]?.loc?.pos ?? -1e9;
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
    hcells.align.title = `Active TFs with price above MID, out of the ${act.length} active TFs that have a box for the row`
      + ' (unsupported broker 1m/3m/5m and too-short histories are left out)';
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
  tfRow.addEventListener('click', e => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    const tf = b.dataset.pick;
    const next = act.includes(tf) ? act.filter(t => t !== tf) : TFS.filter(t => t === tf || act.includes(t));
    if (!next.length) return;          // keep at least one column
    setTfs(next);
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
    if (!cc) return;
    if (cc.st === 'un') { c.title = BROKER_LTF_MSG; return; }
    if (cc.st === 'ld') { c.title = `${r.u.base} ${tf}: loading`; return; }
    if (cc.st !== 'ok') {
      const why = cc.sts === 'short' ? 'fewer than 73 bars of history'
        : cc.sts === 'flat' ? 'flat box (H = L)'
        : cc.sts === 'error' ? 'fetch failed, retrying' : 'no data';
      c.title = `${r.u.base} ${tf}: no box (${why})`;
      return;
    }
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
    if (cc.sts === 'error') lines.push('stale box: last refetch failed, retrying');
    if (r.u.asOf) lines.push(`broker price as of ${new Date(r.u.asOf).toLocaleTimeString('en-GB', { hour12: false })}`);
    c.title = lines.join('\n');
  });

  // ---------- init ----------
  // Tell the store which TFs to load (mountBoard runs before store.start(), so only these get fetched).
  if (typeof S.setActiveTFs === 'function') S.setActiveTFs(localSel);
  applyTfs();
  syncControls();
  if (state.universe.length) { buildRows(state.universe); patchAll(); applyView(); }
  else buildSkeleton();
  // The websocket makes 'prices' (and local rollovers 'boxes') fire almost every frame: patch at most
  // every PATCH_GAP_MS. TF set / universe changes apply immediately.
  let patchTimer = 0, lastPatch = 0;
  function schedulePatch() {
    if (patchTimer) return;
    const wait = Math.max(0, PATCH_GAP_MS - (performance.now() - lastPatch));
    patchTimer = setTimeout(() => { patchTimer = 0; lastPatch = performance.now(); patchAll(); }, wait);
  }
  subscribe((s, reason) => {
    if (reason === 'tfs' || reason === 'universe') { applyTfs(); lastPatch = performance.now(); patchAll(); return; }
    schedulePatch();
  });

  return {
    refresh() { applyTfs(); if (rows.length) { patchAll(); dirty = false; applyView(); } },
  };
}
