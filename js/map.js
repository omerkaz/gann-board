// map.js — "Gann map": scatter of every coin, X = pos on TF-X, Y = pos on TF-Y.
// Gann level grid on both axes; MID lines split the plot into 4 quadrants
// (top-right = above MID on both TFs). Below: a market-breadth strip per TF.
// Export: mountMap(el). Subscribes to the store itself; redraws <= ~4/s and never while hidden.

import { LEVELS, ZONES } from './gann.js';
import * as S from './store.js';
import { ZONE_COLORS, BG, PANEL, GRID, TEXT, MUTED } from './palette.js';
import { openDetail, fmtPrice } from './detail.js';

const PMIN = -0.15, PMAX = 1.15;          // axis span in box units
const CLAMP_LO = -0.135, CLAMP_HI = 1.135; // where out-of-range dots are parked (inside the edge band)
const MIN_GAP_MS = 250;                    // max ~4 data redraws per second
const PRICE_GAP_MS = 1000;                 // price-only ticks (websocket, every 1-2 s) redraw at most 1/s
const N_LABELS = 25;                       // always label the top-N by volume
const { state, subscribe, cell, TFS } = S;
const PRIMARY = S.PRIMARY_TF || '15m';
const BROKER_LTF_MSG = 'Broker 1m/3m/5m needs the live backend';
// align score = share of active TFs above MID, bucketed 0..5 → colours taken from the zone palette
const ALIGN_COLORS = [ZONE_COLORS[1], ZONE_COLORS[2], ZONE_COLORS[3], ZONE_COLORS[5], ZONE_COLORS[6], ZONE_COLORS[8]];
const alignBucket = p => (p.alignD ? Math.round(p.align / p.alignD * 5) : 0);
// active TFs in TFS order (state.activeTfs from the store; all TFS with an older store)
function activeTfs() {
  const a = state.activeTfs;
  if (Array.isArray(a) && a.length) { const f = TFS.filter(t => a.includes(t)); if (f.length) return f; }
  return TFS.slice();
}
const QUADS = ['tl', 'tr', 'bl', 'br'];
const GROUPS = ['All', 'Crypto', 'Metals', 'FX', 'Indices', 'Energy', 'Agri'];
const ALWAYS_LABEL = new Set(['Metals', 'Indices']);
const groupOf = u => u.group || 'Crypto';
const rankLv = lv => (lv.key === 'MID' ? 2 : lv.key === 'L' || lv.key === 'H' ? 1 : 0);

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const pct = v => (v * 100).toFixed(1) + '%';

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function makeSelect(label, opts, value) {
  const wrap = h('label', 'gm-ctl');
  wrap.appendChild(h('span', 'gm-ctl-l', label));
  const s = h('select', 'gm-sel');
  for (const [v, t] of opts) { const o = h('option', null, t); o.value = v; s.appendChild(o); }
  s.value = value;
  wrap.appendChild(s);
  return [wrap, s];
}

export function mountMap(el) {
  if (el.__gannMap) return el.__gannMap;
  el.classList.add('gm-root');
  el.textContent = '';

  // ---------- DOM ----------
  const ctrls = h('div', 'gm-ctrls');
  let act = activeTfs(), actKey = act.join(',');
  let zTf = act.includes(PRIMARY) ? PRIMARY : act[0];       // colouring TF: 15m, else smallest active
  const tfOpts = () => act.map(t => [t, t]);
  // X default: 15m, else the smallest active TF every symbol has (broker rows have no 1m/3m/5m)
  const pickX = () => (act.includes(PRIMARY) ? PRIMARY : act.find(t => !['1m', '3m', '5m'].includes(t)) || act[0]);
  const pickY = x => (act.includes('1d') && x !== '1d' ? '1d' : act.slice().reverse().find(t => t !== x) || act[act.length - 1]);
  const [cx, selX] = makeSelect('X', tfOpts(), pickX());
  const [cy, selY] = makeSelect('Y', tfOpts(), pickY(selX.value));
  const [cc, selC] = makeSelect('Color', [['zone', zTf + ' zone'], ['align', 'align score']], 'zone');
  const swap = h('button', 'gm-btn', 'swap');
  swap.type = 'button'; swap.title = 'Swap X and Y';
  const search = h('input', 'gm-search');
  search.type = 'search'; search.placeholder = 'find coin'; search.autocomplete = 'off';
  search.spellcheck = false; search.setAttribute('autocapitalize', 'characters');
  const dl = h('datalist'); dl.id = 'gm-dl-' + Math.random().toString(36).slice(2, 8);
  search.setAttribute('list', dl.id);
  const status = h('span', 'gm-status');
  ctrls.append(cx, cy, swap, cc, search, dl, status);

  const groupBar = h('div', 'gm-groups');
  const groupBtns = {};
  for (const g of GROUPS) {
    const b = h('button', 'gm-gchip');
    b.type = 'button'; b.dataset.g = g;
    b.append(h('span', null, g), h('span', 'gm-gcount', ''));
    groupBar.appendChild(b); groupBtns[g] = b;
  }
  groupBtns.All.classList.add('gm-on');

  const wrap = h('div', 'gm-wrap');
  const canvas = h('canvas', 'gm-canvas');
  const tip = h('div', 'gm-tip');
  tip.hidden = true;
  wrap.append(canvas, tip);

  const legend = h('div', 'gm-legend');
  const qlist = h('div', 'gm-qlist');
  qlist.hidden = true;

  const breadth = h('div', 'gm-breadth');
  const bTitle = h('div', 'gm-breadth-t');
  bTitle.innerHTML = '<span>TF distribution <b class="gm-bgroup"></b></span><span class="gm-muted">zones L&rarr;H, % above MID</span>';
  breadth.appendChild(bTitle);
  const bRows = {};
  for (const tf of TFS) {
    const row = h('div', 'gm-brow');
    const lab = h('span', 'gm-btf', tf);
    const bar = h('div', 'gm-bbar');
    const segs = ZONES.map(z => {
      const s = h('span', 'gm-bseg');
      s.style.background = `var(--z${z.idx}, ${ZONE_COLORS[z.idx]})`;
      s.style.flexGrow = '0';
      bar.appendChild(s);
      return s;
    });
    const midMark = h('i', 'gm-bmid');
    bar.appendChild(midMark);
    const txt = h('span', 'gm-bpct', '--');
    row.append(lab, bar, txt);
    row.hidden = !act.includes(tf);
    breadth.appendChild(row);
    bRows[tf] = { row, segs, txt, midMark, sig: '' };
  }
  const zLegend = h('div', 'gm-zlegend');
  for (const z of ZONES) {
    const it = h('span', 'gm-zl');
    const sw = h('i'); sw.style.background = `var(--z${z.idx}, ${ZONE_COLORS[z.idx]})`;
    it.append(sw, document.createTextNode(z.key));
    zLegend.appendChild(it);
  }
  breadth.appendChild(zLegend);

  el.append(ctrls, groupBar, wrap, legend, qlist, breadth);
  const bGroup = bTitle.querySelector('.gm-bgroup');

  // ---------- state ----------
  const ctx = canvas.getContext('2d');
  let cssW = 0, cssH = 0, dpr = 1;
  let plot = { l: 34, t: 8, r: 8, b: 30, w: 0, h: 0 };
  let pts = [];              // computed points (sorted by volume asc so big dots draw last / on top)
  let bySym = new Map();
  let quad = { tl: [], tr: [], bl: [], br: [] };
  let quadRects = [];        // corner badges for hit-testing
  let hover = null;          // sym under the mouse
  let pinned = null;         // sym selected by tap (touch) or search
  let selQuad = null;        // quadrant shown in the list panel
  let dirty = true, timer = null, lastDraw = 0, rafPending = false;
  let lastPointer = 'mouse';
  let qlistSig = '';
  let dlCount = -1;
  let group = 'All';
  let groupSig = '';
  const inGroup = u => group === 'All' || groupOf(u) === group;

  const X = () => selX.value, Y = () => selY.value;
  const px = p => plot.l + (clamp(p, CLAMP_LO, CLAMP_HI) - PMIN) / (PMAX - PMIN) * plot.w;
  const py = p => plot.t + (1 - (clamp(p, CLAMP_LO, CLAMP_HI) - PMIN) / (PMAX - PMIN)) * plot.h;
  const gx = p => plot.l + (p - PMIN) / (PMAX - PMIN) * plot.w;   // unclamped (grid)
  const gy = p => plot.t + (1 - (p - PMIN) / (PMAX - PMIN)) * plot.h;

  // ---------- data → points ----------
  function compute() {
    const tx = X(), ty = Y();
    const out = [];
    const q = { tl: [], tr: [], bl: [], br: [] };
    let minV = Infinity, maxV = -Infinity;
    for (const u of state.universe) if (u.quoteVol > 0) { const l = Math.log10(u.quoteVol); if (l < minV) minV = l; if (l > maxV) maxV = l; }
    const span = maxV > minV ? maxV - minV : 1;
    const small = cssW < 520;
    for (const u of state.universe) {
      if (!inGroup(u)) continue;
      const a = cell(u.sym, tx), b = cell(u.sym, ty);
      if (!a || !b) continue;
      const cells = {};
      let align = 0, alignD = 0;
      const st = state.status[u.sym];
      for (const tf of act) {
        const c = tf === tx ? a : tf === ty ? b : cell(u.sym, tf);
        cells[tf] = c;
        if (st && (st[tf] === 'unsupported' || st[tf] === 'short' || st[tf] === 'flat')) continue;   // can't have a box
        alignD++;
        if (c && c.aboveMid) align++;
      }
      const z15 = cells[zTf] ? cells[zTf].zone : -1;
      // null quoteVol (broker symbols) → fixed medium radius
      const lv = u.quoteVol > 0 ? (Math.log10(u.quoteVol) - minV) / span : u.quoteVol == null ? 0.5 : 0;
      const r = (small ? 1.6 : 2) + lv * (small ? 4.4 : 6);
      const g = groupOf(u);
      const p = { u, sym: u.sym, base: u.base || u.sym, rank: u.rank, group: g, a, b, cells, align, alignD, z15, r,
        clipped: a.pos < PMIN || a.pos > PMAX || b.pos < PMIN || b.pos > PMAX };
      out.push(p);
      q[(b.aboveMid ? 't' : 'b') + (a.aboveMid ? 'r' : 'l')].push(p);
    }
    out.sort((m, n) => m.r - n.r);
    pts = out;
    bySym = new Map(out.map(p => [p.sym, p]));
    quad = q;
  }

  function colorOf(p) {
    if (selC.value === 'align') return ALIGN_COLORS[alignBucket(p)];
    return p.z15 >= 0 ? ZONE_COLORS[p.z15] : MUTED;
  }

  // ---------- drawing ----------
  function draw() {
    if (!cssW || !cssH) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, cssW, cssH);
    const { l, t, w, h: ph } = plot;
    const small = cssW < 520;

    // plot background + edge bands (breakdown < 0, breakout > 1)
    ctx.fillStyle = PANEL;
    ctx.fillRect(l, t, w, ph);
    ctx.save();
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = ZONE_COLORS[0];
    ctx.fillRect(gx(PMIN), t, gx(0) - gx(PMIN), ph);           // X < L
    ctx.fillRect(l, gy(0), w, gy(PMIN) - gy(0));                // Y < L
    ctx.fillStyle = ZONE_COLORS[9];
    ctx.fillRect(gx(1), t, gx(PMAX) - gx(1), ph);               // X > H
    ctx.fillRect(l, gy(PMAX), w, gy(1) - gy(PMAX));             // Y > H
    ctx.restore();

    // Gann grid
    ctx.font = `${small ? 9 : 10}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    const stepX = 2 / 24 * w / (PMAX - PMIN);   // px between L and L2
    const stepY = 2 / 24 * ph / (PMAX - PMIN);
    // minor lines first, then L/H, MID last so the bold MID cross is never cut by dashes
    const order = LEVELS.slice().sort((a, b) => rankLv(a) - rankLv(b));
    for (const lv of order) {
      const isMid = lv.key === 'MID', isEdge = lv.key === 'L' || lv.key === 'H';
      const x = Math.round(gx(lv.f)) + 0.5, y = Math.round(gy(lv.f)) + 0.5;
      ctx.strokeStyle = isMid ? '#e5e7eb' : isEdge ? '#4b5563' : GRID;
      ctx.lineWidth = isMid ? 2 : 1;
      ctx.setLineDash(isMid || isEdge ? [] : [3, 3]);
      ctx.beginPath(); ctx.moveTo(x, t); ctx.lineTo(x, t + ph); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(l, y); ctx.lineTo(l + w, y); ctx.stroke();
      ctx.setLineDash([]);
      const minor = lv.key === 'L2' || lv.key === 'U2';
      ctx.fillStyle = isMid ? TEXT : MUTED;
      ctx.font = `${isMid ? 'bold ' : ''}${small ? 9 : 10}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      if (!minor || stepX > 22) { ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText(lv.key, x, t + ph + 3); }
      if (!minor || stepY > 13) { ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(lv.key, l - 4, y); }
    }
    // axis titles
    ctx.font = `${small ? 9 : 10}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.fillStyle = MUTED;
    ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
    ctx.fillText(`X: ${X()} position`, l + w, cssH - 1);
    ctx.save();
    ctx.translate(9, t + ph / 2); ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(`Y: ${Y()} position`, 0, 0);
    ctx.restore();

    // dots
    const focus = hover || pinned;
    const hl = pinned;
    for (const p of pts) {
      const x = px(p.a.pos), y = py(p.b.pos);
      p.x = x; p.y = y;
      ctx.globalAlpha = focus && focus !== p.sym ? 0.55 : 0.88;
      ctx.fillStyle = colorOf(p);
      ctx.beginPath(); ctx.arc(x, y, p.r, 0, Math.PI * 2); ctx.fill();
      if (p.clipped) { ctx.globalAlpha = 0.9; ctx.strokeStyle = TEXT; ctx.lineWidth = 0.8; ctx.stroke(); }
    }
    ctx.globalAlpha = 1;

    // labels: top-N by volume, then hover / pinned on top
    const placed = [];
    const fontL = `${small ? 9 : 10}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    const label = (p, strong) => {
      ctx.font = (strong === true ? 'bold ' : '') + fontL;
      const tw = ctx.measureText(p.base).width;
      let lx = p.x + p.r + 2, ly = p.y - p.r - 1;
      if (lx + tw > cssW - 2) lx = p.x - p.r - 2 - tw;
      if (ly < 10) ly = p.y + p.r + 10;
      const rect = [lx - 1, ly - 9, tw + 2, 11];
      if (strong !== 'force' && !strong && placed.some(q => rect[0] < q[0] + q[2] && rect[0] + rect[2] > q[0] && rect[1] < q[1] + q[3] && rect[1] + rect[3] > q[1])) return;
      placed.push(rect);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      ctx.lineWidth = 3; ctx.strokeStyle = BG; ctx.strokeText(p.base, lx, ly);
      ctx.fillStyle = strong === true ? '#ffffff' : TEXT; ctx.fillText(p.base, lx, ly);
    };
    // always: Metals + Indices; top crypto by volume; everything when few dots are shown
    const few = pts.length <= 40;
    for (const p of pts) if (ALWAYS_LABEL.has(p.group) || (few && p.group !== 'Crypto')) label(p, 'force');
    const top = pts.filter(p => p.group === 'Crypto').sort((m, n) => (n.u.quoteVol || 0) - (m.u.quoteVol || 0))
      .slice(0, few ? 40 : small ? 15 : N_LABELS);
    for (const p of top) label(p, false);
    for (const s of [hl, hover]) {
      const p = s && bySym.get(s);
      if (!p) continue;
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 4, 0, Math.PI * 2); ctx.stroke();
      if (s === hl && s !== hover) {   // crosshair for the searched / pinned coin
        ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(p.x, t); ctx.lineTo(p.x, t + ph); ctx.moveTo(l, p.y); ctx.lineTo(l + w, p.y); ctx.stroke();
        ctx.setLineDash([]);
      }
      label(p, true);
    }

    // quadrant counts in the corners
    const total = pts.length || 1;
    ctx.font = `bold ${small ? 10 : 11}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    quadRects = [];
    const tx = X(), ty = Y();
    const desc = { tr: `${ty}>MID ${tx}>MID`, tl: `${ty}>MID ${tx}<MID`, br: `${ty}<MID ${tx}>MID`, bl: `${ty}<MID ${tx}<MID` };
    for (const k of QUADS) {
      const n = quad[k].length;
      const line1 = `${n}  ${Math.round(n / total * 100)}%`;
      const line2 = desc[k];
      ctx.font = `bold ${small ? 10 : 11}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      const w1 = ctx.measureText(line1).width;
      ctx.font = `${small ? 8 : 9}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      const w2 = ctx.measureText(line2).width;
      const bw = Math.max(w1, w2) + 10, bh = small ? 27 : 30;
      const bx = k[1] === 'r' ? l + w - bw - 3 : l + 3;
      const by = k[0] === 't' ? t + 3 : t + ph - bh - 3;
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = BG;
      ctx.fillRect(bx, by, bw, bh);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = selQuad === k ? TEXT : (k === 'tr' ? ZONE_COLORS[6] : k === 'bl' ? ZONE_COLORS[1] : '#4b5563');
      ctx.lineWidth = selQuad === k ? 1.5 : 1;
      ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
      ctx.textBaseline = 'top';
      ctx.textAlign = k[1] === 'r' ? 'right' : 'left';
      const tx0 = k[1] === 'r' ? bx + bw - 5 : bx + 5;
      ctx.fillStyle = k === 'tr' ? ZONE_COLORS[6] : k === 'bl' ? ZONE_COLORS[1] : TEXT;
      ctx.font = `bold ${small ? 10 : 11}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.fillText(line1, tx0, by + 3);
      ctx.fillStyle = MUTED;
      ctx.font = `${small ? 8 : 9}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.fillText(line2, tx0, by + (small ? 15 : 17));
      quadRects.push({ k, x: bx, y: by, w: bw, h: bh });
    }
  }

  // ---------- tooltip ----------
  function showTip(sym) {
    const p = sym && bySym.get(sym);
    if (!p) { tip.hidden = true; return; }
    const price = state.prices[p.sym];
    let rows = '';
    const st = state.status[p.sym] || {};
    for (const tf of act) {
      const c = p.cells[tf];
      const mark = tf === X() ? 'x' : tf === Y() ? 'y' : '';
      const why = st[tf] === 'unsupported' ? 'needs live backend' : st[tf] === 'short' ? 'n/a (&lt;73 bars)' : '--';
      rows += c
        ? `<tr><td>${tf}<sup>${mark}</sup></td><td class="gm-num">${pct(c.pos)}</td><td><i class="gm-chip" style="background:${ZONE_COLORS[c.zone]}"></i>${c.zoneKey}</td><td class="${c.aboveMid ? 'gm-up' : 'gm-dn'}">${c.aboveMid ? '&gt;MID' : '&lt;MID'}</td></tr>`
        : `<tr${st[tf] === 'unsupported' ? ` title="${BROKER_LTF_MSG}"` : ''}><td>${tf}</td><td colspan="3" class="gm-muted">${why}</td></tr>`;
    }
    const ch = p.u.change24h;
    const chTxt = ch == null || !isFinite(ch) ? '<span class="gm-num gm-muted">\u2014</span>'
      : `<span class="gm-num ${ch >= 0 ? 'gm-up' : 'gm-dn'}">${ch >= 0 ? '+' : ''}${(+ch).toFixed(2)}%</span>`;
    const meta = p.group === 'Crypto' && p.rank ? `#${p.rank}` : p.group;
    tip.innerHTML = `<div class="gm-tip-h"><b>${p.base}</b><span class="gm-num">${fmtPrice(price, p.u)}</span>${chTxt}</div>`
      + `<table>${rows}</table><div class="gm-tip-f"><span>align ${p.align}/${p.alignD} &middot; ${meta}</span>`
      + `<button type="button" class="gm-open" data-sym="${p.sym}">chart</button></div>`;
    tip.hidden = false;
    // position next to the dot, kept inside the wrap
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let x = p.x + p.r + 10, y = p.y - th / 2;
    if (x + tw > cssW - 4) x = p.x - p.r - 10 - tw;
    if (x < 4) x = Math.max(4, Math.min(cssW - tw - 4, p.x - tw / 2));
    if (x < 4) x = 4;
    y = clamp(y, 4, Math.max(4, cssH - th - 4));
    if (x < p.x && x + tw > p.x && y < p.y + p.r + 6 && y + th > p.y - p.r - 6) y = p.y + p.r + 10 + th > cssH ? p.y - p.r - 10 - th : p.y + p.r + 10;
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(Math.max(0, y))}px)`;
  }
  tip.addEventListener('click', e => {
    const b = e.target.closest('.gm-open');
    if (b) { e.stopPropagation(); openDetail(b.dataset.sym); }
  });

  // ---------- quadrant coin list ----------
  function updateQList() {
    if (!selQuad) { if (!qlist.hidden) { qlist.hidden = true; qlistSig = ''; } return; }
    const list = quad[selQuad].slice().sort((m, n) => (m.rank ?? 1e9) - (n.rank ?? 1e9) || m.base.localeCompare(n.base));
    const tx = X(), ty = Y();
    const desc = { tr: `above MID on ${ty} and ${tx}`, tl: `above MID on ${ty}, below on ${tx}`,
      br: `below MID on ${ty}, above on ${tx}`, bl: `below MID on ${ty} and ${tx}` }[selQuad];
    const sig = selQuad + tx + ty + selC.value + list.map(p => p.sym + colorOf(p)).join(',');
    if (sig === qlistSig) return;
    qlistSig = sig;
    qlist.hidden = false;
    qlist.textContent = '';
    const head = h('div', 'gm-qhead');
    head.appendChild(h('span', null, `${list.length} coins ${desc}`));
    const x = h('button', 'gm-btn', 'close'); x.type = 'button';
    x.addEventListener('click', () => { selQuad = null; updateQList(); render(); });
    head.appendChild(x);
    const chips = h('div', 'gm-qchips');
    const frag = document.createDocumentFragment();
    for (const p of list) {
      const c = h('button', 'gm-qchip', p.base);
      c.type = 'button';
      c.dataset.sym = p.sym;
      c.style.borderLeftColor = colorOf(p);
      c.title = `${p.base}  ${tx} ${pct(p.a.pos)}  ${ty} ${pct(p.b.pos)}  align ${p.align}/${p.alignD}`;
      frag.appendChild(c);
    }
    chips.appendChild(frag);
    qlist.append(head, chips);
  }
  qlist.addEventListener('click', e => {
    const c = e.target.closest('.gm-qchip');
    if (c) openDetail(c.dataset.sym);
  });

  // ---------- breadth strip ----------
  function updateBreadth() {
    for (const tf of act) {
      const counts = new Array(10).fill(0);
      let n = 0, above = 0;
      for (const u of state.universe) {
        if (!inGroup(u)) continue;
        const c = cell(u.sym, tf);
        if (!c) continue;
        counts[c.zone]++; n++; if (c.aboveMid) above++;
      }
      const row = bRows[tf];
      const sig = group + '|' + counts.join(',') + '|' + above;
      if (sig === row.sig) continue;
      row.sig = sig;
      let below = 0;
      for (let i = 0; i < 5; i++) below += counts[i];
      counts.forEach((v, i) => {
        row.segs[i].style.flexGrow = String(v);
        row.segs[i].title = `${tf} ${ZONES[i].key}: ${v} (${n ? Math.round(v / n * 100) : 0}%)`;
        row.segs[i].textContent = n && v / n >= 0.07 ? String(v) : '';
      });
      row.midMark.style.left = n ? (below / n * 100) + '%' : '50%';
      row.txt.innerHTML = n ? `<b class="${above / n >= 0.5 ? 'gm-up' : 'gm-dn'}">${Math.round(above / n * 100)}%</b> &gt;MID <span class="gm-muted">${n}</span>` : '--';
    }
  }

  function updateStatus() {
    const loading = state.total && state.loaded < state.total ? ` loading ${Math.round(state.loaded / state.total * 100)}%` : '';
    const nIn = group === 'All' ? state.universe.length : state.universe.filter(inGroup).length;
    status.textContent = state.error ? state.error : `${pts.length}/${nIn} plotted${loading}`;
    bGroup.textContent = group === 'All' ? '' : group;
    const cnt = {};
    for (const u of state.universe) { const g = groupOf(u); cnt[g] = (cnt[g] || 0) + 1; }
    cnt.All = state.universe.length;
    const gs = GROUPS.map(g => cnt[g] || 0).join(',');
    if (gs !== groupSig) {
      groupSig = gs;
      for (const g of GROUPS) {
        groupBtns[g].querySelector('.gm-gcount').textContent = String(cnt[g] || 0);
        groupBtns[g].disabled = !cnt[g] && g !== group;
      }
    }
    if (dlCount !== state.universe.length) {
      dlCount = state.universe.length;
      const frag = document.createDocumentFragment();
      for (const u of state.universe) { const o = document.createElement('option'); o.value = u.base || u.sym; frag.appendChild(o); }
      dl.textContent = ''; dl.appendChild(frag);
    }
  }

  function updateLegend() {
    legend.textContent = '';
    if (selC.value === 'align') {
      legend.appendChild(h('span', 'gm-muted', `align = share of the ${act.length} active TFs above MID:`));
      ALIGN_COLORS.forEach((c, i) => {
        const it = h('span', 'gm-zl'); const sw = h('i'); sw.style.background = c;
        it.append(sw, document.createTextNode(i * 20 + '%')); legend.appendChild(it);
      });
    } else {
      legend.appendChild(h('span', 'gm-muted', zTf === PRIMARY ? `color = ${zTf} zone` : `color = ${zTf} zone (${PRIMARY} not active)`));
    }
    legend.appendChild(h('span', 'gm-muted', ' \u00b7 size = 24h volume (broker symbols: fixed) \u00b7 ringed = off-scale \u00b7 tap a corner count to list coins'));
  }

  // ---------- render scheduling ----------
  function visible() { return el.offsetParent !== null && cssW > 0; }
  function render() {         // cheap redraw from cached points (hover etc.)
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      if (!visible()) return;
      draw();
      showTip(hover || pinned);
    });
  }
  function frame() {
    if (!dirty || !visible()) return;     // stays dirty while hidden
    dirty = false;
    lastDraw = performance.now();
    compute();
    draw();
    showTip(hover || pinned);
    updateBreadth();
    updateQList();
    updateStatus();
  }
  function request(now, gap = MIN_GAP_MS) {
    dirty = true;
    if (timer) return;
    const wait = now ? 0 : Math.max(0, gap - (performance.now() - lastDraw));
    timer = setTimeout(() => { timer = null; requestAnimationFrame(frame); }, wait);
  }

  // ---------- sizing ----------
  function resize() {
    const w = Math.floor(wrap.clientWidth);
    if (!w) { cssW = 0; return; }
    const vh = window.innerHeight || 800;
    const hh = Math.round(clamp(Math.min(w * 0.92, vh * 0.72, 760), 300, 2000));
    if (w === cssW && hh === cssH && dpr === (window.devicePixelRatio || 1)) { request(true); return; }
    cssW = w; cssH = hh; dpr = window.devicePixelRatio || 1;
    wrap.style.height = hh + 'px';
    canvas.style.width = w + 'px';
    canvas.style.height = hh + 'px';
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hh * dpr);
    const small = w < 520;
    plot = { l: small ? 34 : 40, t: 6, r: 6, b: small ? 28 : 32 };
    plot.w = cssW - plot.l - plot.r;
    plot.h = cssH - plot.t - plot.b;
    request(true);
  }
  const ro = new ResizeObserver(resize);
  ro.observe(wrap);
  window.addEventListener('resize', resize);

  // ---------- interaction ----------
  function pick(mx, my, slop) {
    let best = null, bd = Infinity;
    for (let i = pts.length - 1; i >= 0; i--) {   // topmost first
      const p = pts[i];
      if (p.x == null) continue;
      const d = Math.hypot(p.x - mx, p.y - my) - p.r;
      if (d < bd) { bd = d; best = p; }
    }
    return best && bd <= slop ? best : null;
  }
  const local = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

  // Mouse: hover + click. Touch/pen: handle the tap on pointerup ourselves (synthetic clicks are
  // unreliable for quick repeated taps), first tap pins the tooltip, second tap on it opens the chart.
  let down = null;
  canvas.addEventListener('pointerdown', e => {
    lastPointer = e.pointerType || 'mouse';
    down = { x: e.clientX, y: e.clientY, t: performance.now() };
  });
  canvas.addEventListener('pointermove', e => {
    if (e.pointerType !== 'mouse') return;
    const [mx, my] = local(e);
    const p = pick(mx, my, 6);
    const s = p ? p.sym : null;
    const overQuad = quadRects.some(q => mx >= q.x && mx <= q.x + q.w && my >= q.y && my <= q.y + q.h);
    canvas.style.cursor = s || overQuad ? 'pointer' : 'crosshair';
    if (s !== hover) { hover = s; render(); }
  });
  canvas.addEventListener('pointerleave', e => {
    if (e.pointerType === 'mouse' && hover) { hover = null; render(); }
  });
  function activate(mx, my, touch) {
    const q = quadRects.find(r => mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h);
    if (q) {
      selQuad = selQuad === q.k ? null : q.k;
      qlistSig = '';
      updateQList(); render();
      if (selQuad && touch) qlist.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    const p = pick(mx, my, touch ? 14 : 6);
    if (!p) { if (pinned) { pinned = null; render(); } return; }
    if (!touch || pinned === p.sym) { openDetail(p.sym); return; }
    pinned = p.sym;
    render();
  }
  canvas.addEventListener('pointerup', e => {
    if (e.pointerType === 'mouse' || !down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y), dt = performance.now() - down.t;
    down = null;
    if (moved > 12 || dt > 700) return;   // scroll / long-press, not a tap
    const [mx, my] = local(e);
    activate(mx, my, true);
  });
  canvas.addEventListener('pointercancel', () => { down = null; });
  canvas.addEventListener('click', e => {
    if (lastPointer !== 'mouse') return;  // touch taps already handled on pointerup
    const [mx, my] = local(e);
    activate(mx, my, false);
  });

  function applySearch() {
    const raw = search.value.trim().toUpperCase();
    if (!raw) { pinned = null; search.classList.remove('gm-miss'); render(); return; }
    const q = raw.replace(/USDT$/, '');
    const nm = x => x.base || x.sym;
    const u = state.universe.find(x => x.sym === raw || nm(x) === q) || state.universe.find(x => nm(x).startsWith(q));
    if (u && !inGroup(u)) { setGroup('All'); }
    pinned = u ? u.sym : null;
    search.classList.toggle('gm-miss', !u || !bySym.has(u.sym));
    render();
  }
  search.addEventListener('input', applySearch);
  search.addEventListener('keydown', e => {
    if (e.key === 'Enter' && pinned) { e.preventDefault(); openDetail(pinned); }
    if (e.key === 'Escape') { search.value = ''; applySearch(); }
  });

  function setGroup(g) {
    group = g;
    for (const k in groupBtns) groupBtns[k].classList.toggle('gm-on', k === g);
    selQuad = null; qlistSig = ''; groupSig = '';
    request(true);
  }
  groupBar.addEventListener('click', e => {
    const b = e.target.closest('.gm-gchip');
    if (b && !b.disabled && b.dataset.g !== group) setGroup(b.dataset.g);
  });

  selX.addEventListener('change', () => { qlistSig = ''; request(true); });
  selY.addEventListener('change', () => { qlistSig = ''; request(true); });
  selC.addEventListener('change', () => { updateLegend(); qlistSig = ''; request(true); });
  swap.addEventListener('click', () => { const a = selX.value; selX.value = selY.value; selY.value = a; qlistSig = ''; request(true); });

  // active TF set changed (store reason 'tfs'): X/Y options, breadth rows, colouring TF, legend
  function syncTfs() {
    const a = activeTfs(), key = a.join(',');
    if (key === actKey) return false;
    act = a; actKey = key;
    zTf = act.includes(PRIMARY) ? PRIMARY : act[0];
    selC.options[0].textContent = zTf + ' zone';
    let x = selX.value, y = selY.value;
    if (!act.includes(x)) x = pickX();
    if (!act.includes(y) || (y === x && act.length > 1)) y = pickY(x);
    for (const s of [selX, selY]) s.replaceChildren(...act.map(t => { const o = h('option', null, t); o.value = t; return o; }));
    selX.value = x; selY.value = y;
    for (const tf of TFS) { bRows[tf].row.hidden = !act.includes(tf); bRows[tf].sig = ''; }
    updateLegend();
    qlistSig = '';
    return true;
  }

  const unsub = subscribe((s, reason) => {
    if (reason === 'tfs' || reason === 'universe') { if (syncTfs()) { request(true); return; } }
    request(false, reason === 'prices' ? PRICE_GAP_MS : MIN_GAP_MS);
  });
  updateLegend();
  resize();
  request(true);

  const api = {
    redraw: () => request(true),
    // introspection (tests / other views): plotted points with canvas coords + quadrant counts
    points: () => pts.map(p => ({ sym: p.sym, x: p.x, y: p.y, r: p.r, ax: p.a.pos, by: p.b.pos, align: p.align, alignD: p.alignD })),
    quadrants: () => Object.fromEntries(QUADS.map(k => [k, quad[k].length])),
    setGroup: g => { if (GROUPS.includes(g)) setGroup(g); },
    destroy() { unsub(); ro.disconnect(); window.removeEventListener('resize', resize); clearTimeout(timer); el.textContent = ''; delete el.__gannMap; },
  };
  el.__gannMap = api;
  return api;
}
