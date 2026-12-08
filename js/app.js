// app.js — wiring: store start, tabs (#board / #map), header status, legend, coin click → detail.
//
// Coin-open mechanism (used by the board, and available to any other view):
//   document.dispatchEvent(new CustomEvent('coin:open', { detail: { sym, tf } }))
// app.js listens for 'coin:open' on document and calls openDetail(sym, tf) from ./detail.js
// (lazy dynamic import, so the board keeps working if detail.js is missing or broken).

import { start, subscribe, state } from './store.js';
import { ZONES } from './gann.js';
import { ZONE_COLORS, BG, PANEL, GRID, TEXT, MUTED } from './palette.js';
import { mountBoard } from './board.js';

const $ = id => document.getElementById(id);

// ---------- palette → CSS vars (palette.js stays the single source of truth) ----------
function hexToRgba(hex, a) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
(function applyPalette() {
  const r = document.documentElement.style;
  r.setProperty('--bg', BG); r.setProperty('--panel', PANEL); r.setProperty('--grid', GRID);
  r.setProperty('--text', TEXT); r.setProperty('--muted', MUTED);
  ZONE_COLORS.forEach((c, i) => {
    r.setProperty(`--z${i}`, c);
    r.setProperty(`--zt${i}`, hexToRgba(c, 0.2));
  });
})();

// ---------- legend ----------
(function buildLegend() {
  const el = $('legend');
  if (!el) return;
  const frag = document.createDocumentFragment();
  for (let i = ZONES.length - 1; i >= 0; i--) {   // top of the box first
    const z = ZONES[i];
    const it = document.createElement('span');
    it.className = 'lg';
    it.title = z.label;
    it.innerHTML = `<i style="background:${ZONE_COLORS[z.idx]}"></i><span class="lg-k"></span>`;
    it.querySelector('.lg-k').textContent = z.key;
    frag.appendChild(it);
  }
  el.appendChild(frag);
})();

// ---------- coin:open → openDetail ----------
let detailMod = null;
function loadDetail() {
  if (!detailMod) detailMod = import('./detail.js').catch(e => { console.warn('[gann] detail.js not available:', e.message); detailMod = null; return null; });
  return detailMod;
}
document.addEventListener('coin:open', async e => {
  const { sym, tf } = e.detail || {};
  if (!sym) return;
  const m = await loadDetail();
  if (m && typeof m.openDetail === 'function') {
    try { m.openDetail(sym, tf); } catch (err) { console.error('[gann] openDetail failed', err); }
  }
});

// ---------- tabs ----------
// mountBoard must run before start(): it calls setActiveTFs(saved Timeframes picker set), so the
// initial scan only fetches the active TFs (each TF costs ~520 requests).
const panes = { board: $('pane-board'), map: $('pane-map') };
const board = mountBoard(panes.board);
let mapMounted = false;

function mountMapOnce() {
  if (mapMounted) return;
  mapMounted = true;
  import('./map.js')
    .then(m => { if (typeof m.mountMap !== 'function') throw new Error('mountMap missing'); m.mountMap(panes.map); })
    .catch(e => {
      console.warn('[gann] map.js not available:', e.message);
      panes.map.innerHTML = '<div class="pane-msg">Map view is not available yet.</div>';
    });
}

function showTab() {
  const name = location.hash === '#map' ? 'map' : 'board';
  for (const [k, el] of Object.entries(panes)) el.hidden = k !== name;
  document.querySelectorAll('.tab').forEach(t => {
    const on = t.dataset.tab === name;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if (name === 'map') mountMapOnce();
  else board.refresh();
}
window.addEventListener('hashchange', showTab);
showTab();

// ---------- header status ----------
const stText = $('status-text'), stDot = $('status-dot'), stProg = $('status-prog'), stBar = $('status-bar');
let firstDone = false, universeAt = 0, lastStatus = '';
const hhmmss = t => new Date(t).toLocaleTimeString('en-GB', { hour12: false });

function renderStatus(s) {
  let txt, cls;
  const loading = s.total > 0 && s.loaded < s.total;
  // total stays 0 when there are no Binance rows (Binance unreachable): only broker rows to show
  const noCrypto = s.universe.length && !s.universe.some(u => u.source !== 'fusion');
  if ((s.total > 0 && !loading) || noCrypto) firstDone = true;
  if (s.error && !s.universe.length) { txt = s.error; cls = 'err'; }
  else if (!s.universe.length) { txt = 'connecting…'; cls = 'wait'; }
  else if (!firstDone) { txt = `loading ${s.loaded}/${s.total}`; cls = 'wait'; }
  else {
    const t = s.updatedAt || universeAt;
    // store.js never clears state.error, so only surface it while prices are actually stale
    const stale = Date.now() - t > 15000 || (s.total === 0 && !!s.error);
    const polling = s.wsLive === false && s.total > 0;   // crypto websocket down → 15 s REST polling
    txt = `live · updated ${hhmmss(t)}` + (polling ? ' · polling' : '') + (loading ? ' · refreshing boxes' : '') + (stale && s.error ? ' · ' + s.error : '');
    cls = stale ? 'warn' : 'live';
  }
  const key = txt + cls;
  if (key !== lastStatus) {
    lastStatus = key;
    stText.textContent = txt;
    stDot.className = 'dot ' + cls;
  }
  renderBroker(s);
  const showProg = loading && s.total > 0;
  stProg.classList.toggle('on', showProg);
  if (showProg) stBar.style.width = (100 * s.loaded / s.total).toFixed(1) + '%';
}

// Broker (Fusion cTrader) snapshot age: max asOf over broker rows (prices refresh ~5 min).
const stBroker = $('status-broker');
let lastBroker = '';
function renderBroker(s) {
  let asOf = s.fusionAsOf || 0;
  if (!asOf) for (const u of s.universe) if (u.asOf > asOf) asOf = u.asOf;
  let txt = '', stale = false;
  if (!asOf && s.universe.length && /broker/.test(s.error || '')) { txt = 'Broker data unavailable'; stale = true; }
  else if (asOf) {
    const ageMin = Math.floor((Date.now() - asOf) / 60000);
    stale = ageMin >= 15;
    txt = `Broker data as of ${hhmmss(asOf).slice(0, 5)}` + (ageMin >= 1 ? ` (${ageMin}m ago)` : '');
  }
  const key = txt + stale;
  if (key === lastBroker) return;
  lastBroker = key;
  stBroker.hidden = !txt;
  stBroker.textContent = txt;
  stBroker.classList.toggle('stale', stale);
}

subscribe((s, reason) => {
  if (s.universe.length && !universeAt) universeAt = Date.now();
  renderStatus(s);
});
renderStatus(state);
setInterval(() => renderStatus(state), 2000);   // catches stale prices even when no events arrive

start();
