// detail.js — coin detail overlay: candles + rolling Gann box history + current box levels,
// plus a per-TF table from the store. Export: openDetail(sym, tf = '15m'), closeDetail().
// Loads Lightweight Charts v4 itself (once). One overlay at a time; cleans up on close.
// Tabs cover every TF in TFS (9), independent of the board's active set: the chart fetches its own
// bars on demand. The table uses store.cell for active TFs and shows a dash for inactive ones.
// Broker (fusion) symbols have no 1m/3m/5m data until the live backend exists: those tabs are disabled.

import { boxFromKlines, LEVELS, N } from './gann.js';
import { fetchKlines, currentOpen, TF_MS } from './data.js';
import * as S from './store.js';
import { ZONE_COLORS, LEVEL_COLORS, BG, PANEL, GRID, TEXT, MUTED } from './palette.js';

const LWC_URL = 'https://unpkg.com/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js';
const BARS = 300;
const { state, subscribe, cell, TFS } = S;
const PRIMARY = S.PRIMARY_TF || '15m';
const BROKER_LTF = new Set(['1m', '3m', '5m']);
const BROKER_LTF_MSG = 'Broker 1m/3m/5m needs the live backend';
const MONTH_MS = 31 * 864e5;
const activeSet = () => (Array.isArray(state.activeTfs) && state.activeTfs.length ? new Set(state.activeTfs) : new Set(TFS));
let lwcPromise = null;
let current = null;

function loadLWC() {
  if (window.LightweightCharts) return Promise.resolve(window.LightweightCharts);
  if (lwcPromise) return lwcPromise;
  lwcPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = LWC_URL;
    s.async = true;
    s.onload = () => (window.LightweightCharts ? resolve(window.LightweightCharts) : reject(new Error('chart library missing')));
    s.onerror = () => { lwcPromise = null; s.remove(); reject(new Error('chart library failed to load')); };
    document.head.appendChild(s);
  });
  return lwcPromise;
}

// Price decimals: FX 5 (JPY pairs 3), everything else by magnitude. `u` = universe row (or {sym, group}).
export function priceDecimals(p, u) {
  if (u && u.group === 'FX') return /JPY/.test(u.sym || '') ? 3 : 5;
  if (!(p > 0)) return 2;
  return p >= 1000 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : Math.min(10, Math.ceil(-Math.log10(p)) + 4);
}
export const fmtPrice = (p, u) => (p > 0 ? p.toFixed(priceDecimals(p, u)) : '--');
const fmtPct = (v, sign) => (v == null || !isFinite(v) ? '\u2014' : (sign && v > 0 ? '+' : '') + v.toFixed(2) + '%');
const fmtTime = ms => {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// data.js queues every request FIFO (max 8 concurrent); during the initial ~2600-request box scan a
// detail chart would wait a minute+ behind it. For Binance symbols do one direct request (weight 2)
// and fall back to the queued fetchKlines on any failure. Broker (fusion) symbols always use fetchKlines.
async function getKlines(sym, tf, limit, binance) {
  if (binance) {
    try {
      const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=${tf}&limit=${limit}`);
      if (r.ok) { const k = await r.json(); if (Array.isArray(k) && k.length) return k; }
    } catch (e) { /* fall through */ }
  }
  return fetchKlines(sym, tf, limit);
}

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export function closeDetail() { if (current) current.close(); }

export function openDetail(sym, tf = PRIMARY) {
  if (current) current.close();
  if (!TFS.includes(tf)) tf = PRIMARY;
  const fallback = { sym, base: sym.replace(/USDT$/, ''), change24h: null, price: NaN,
    source: /USDT$/.test(sym) ? 'binance' : 'fusion', group: /USDT$/.test(sym) ? 'Crypto' : undefined };
  // universe rows may be replaced on refresh (fusion snapshot ~5 min) → always look the row up fresh
  const getU = () => state.universe.find(x => x.sym === sym) || fallback;
  let u = getU();
  const isFusion = () => (u.source || (/USDT$/.test(sym) ? 'binance' : 'fusion')) === 'fusion';
  const fmt = p => fmtPrice(p, u);
  const decimals = p => priceDecimals(p, u);
  // TF not available for this symbol (broker LTF until the live backend exists)
  const unsupported = t => state.status[sym]?.[t] === 'unsupported' || (isFusion() && BROKER_LTF.has(t));
  if (unsupported(tf)) tf = PRIMARY;

  // ---------- DOM ----------
  const overlay = h('div', 'gd-overlay');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', `${u.base || sym} detail`);
  const modal = h('div', 'gd-modal');
  overlay.appendChild(modal);

  const head = h('div', 'gd-head');
  const title = h('div', 'gd-title');
  const base = u.base || sym;
  title.append(h('b', null, base));
  if (!isFusion()) title.append(h('span', 'gd-muted', '/USDT'));
  const priceEl = h('span', 'gd-price gd-num', '--');
  const chgEl = h('span', 'gd-chg gd-num', '');
  const srcEl = h('span', 'gd-src', '');
  const xBtn = h('button', 'gd-x', '\u00d7');
  xBtn.type = 'button'; xBtn.setAttribute('aria-label', 'Close');
  head.append(title, priceEl, chgEl, srcEl, h('span', 'gd-spacer'));
  if (!isFusion()) {
    const ext = h('a', 'gd-ext', 'Binance');
    ext.href = `https://www.binance.com/en/trade/${base}_USDT?type=spot`;
    ext.target = '_blank'; ext.rel = 'noopener';
    head.appendChild(ext);
  }
  head.appendChild(xBtn);

  const tabs = h('div', 'gd-tabs');
  const tabBtns = {};
  for (const t of TFS) {
    const b = h('button', 'gd-tab', t);
    b.type = 'button'; b.dataset.tf = t;
    if (t === '15m' || t === '1d') b.classList.add('gd-gs');   // LTF | core | HTF group starts
    if (unsupported(t)) { b.disabled = true; b.title = BROKER_LTF_MSG; }
    tabs.appendChild(b); tabBtns[t] = b;
  }
  const boxInfo = h('span', 'gd-boxinfo gd-num', '');
  tabs.appendChild(boxInfo);

  const chartWrap = h('div', 'gd-chartwrap');
  const chartEl = h('div', 'gd-chart');
  const msg = h('div', 'gd-msg', 'loading chart...');
  chartWrap.append(chartEl, msg);

  const legend = h('div', 'gd-legend');
  legend.innerHTML =
    `<span><i style="background:${LEVEL_COLORS.H}"></i>H</span>`
    + `<span><i class="gd-thick" style="background:${LEVEL_COLORS.MID}"></i>MID</span>`
    + `<span><i style="background:${LEVEL_COLORS.L}"></i>L</span>`
    + `<span><i class="gd-dot" style="border-color:${LEVEL_COLORS.U4}"></i>U4 / L4</span>`
    + '<span class="gd-muted">lines = rolling 73-bar box per candle; dashed + axis labels = current box</span>';

  const table = h('table', 'gd-table');
  table.innerHTML = '<thead><tr><th>TF</th><th>Zone</th><th>Pos</th><th>Nearest</th><th>MID</th><th>vs MID</th></tr></thead>';
  const tbody = h('tbody');
  const rows = {};
  for (const t of TFS) {
    const tr = h('tr');
    tr.dataset.tf = t;
    const cells = ['tf', 'zone', 'pos', 'near', 'mid', 'vs'].map(k => { const td = h('td', 'gd-c-' + k); tr.appendChild(td); return td; });
    cells[0].textContent = t;
    tbody.appendChild(tr);
    rows[t] = { tr, cells, sig: '' };
  }
  table.appendChild(tbody);

  modal.append(head, tabs, chartWrap, legend, table);
  document.body.appendChild(overlay);
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  // ---------- state ----------
  let chart = null, candles = null, lines = {}, priceLines = [];
  let last = null;           // last candle {time, open, high, low, close}
  let curTf = tf, loadToken = 0, closed = false, reloadPending = false;
  let curBox = null;
  let reloadedFor = 0;       // candle open (s) we already refetched for (avoid reload loops on stale symbols)
  let asOfLoaded = u.asOf || 0;

  // ---------- header + table ----------
  function livePrice() { return state.prices[sym] || (last && last.close) || u.price; }
  function updateHeader() {
    u = getU();
    const p = livePrice();
    priceEl.textContent = fmt(p);
    // 24h change re-based on the live price (open24h derived from the universe snapshot); null → em dash
    let ch = u.change24h == null ? null : +u.change24h;
    if (ch != null && isFinite(ch) && u.price > 0 && p > 0) ch = (p / (u.price / (1 + ch / 100)) - 1) * 100;
    chgEl.textContent = fmtPct(ch, true);
    chgEl.className = 'gd-chg gd-num ' + (ch == null || !isFinite(ch) ? 'gd-muted' : ch >= 0 ? 'gd-up' : 'gd-dn');
    srcEl.textContent = isFusion()
      ? `Fusion cTrader${u.group ? ' \u00b7 ' + u.group : ''}${u.asOf ? ' \u00b7 as of ' + fmtTime(u.asOf) : ''}`
      : 'Binance spot';
  }
  function updateTable() {
    const actv = activeSet();
    for (const t of TFS) {
      const r = rows[t];
      r.tr.classList.toggle('gd-active', t === curTf);
      const un = unsupported(t), on = actv.has(t);
      const st = state.status[sym]?.[t];
      const c = !un && on ? cell(sym, t) : null;
      const sig = c ? [c.zone, c.pos.toFixed(4), c.nearest, c.nearestDistPct.toFixed(3), c.box.levels.MID, c.aboveMid].join('|')
        : un ? 'un' : !on ? 'off' : 'x' + (st || '');
      if (sig === r.sig) continue;
      r.sig = sig;
      const [, zone, pos, near, mid, vs] = r.cells;
      r.tr.classList.toggle('gd-dis', un);
      r.tr.classList.toggle('gd-off', !un && !on);
      r.tr.title = un ? BROKER_LTF_MSG : !on ? `${t} is not an active board column (enable it in Timeframes); open the tab for its chart` : '';
      if (!c) {
        const why = un ? 'needs live backend' : !on ? '\u2014' : st === 'short' ? 'n/a (<73 bars)'
          : st === 'flat' ? 'flat box' : st === 'error' ? 'error, retrying' : st === undefined ? 'loading' : 'no data';
        zone.innerHTML = '';
        zone.appendChild(h('span', 'gd-muted', why));
        pos.textContent = near.textContent = mid.textContent = vs.textContent = un || !on ? '\u2014' : '--';
        vs.className = 'gd-c-vs';
        continue;
      }
      zone.innerHTML = `<span class="gd-chip" style="background:var(--z${c.zone}, ${ZONE_COLORS[c.zone]});color:${c.zone === 0 || c.zone === 1 || c.zone === 9 ? '#fff' : '#0b0f14'}">${c.zoneKey}</span>`;
      pos.textContent = (c.pos * 100).toFixed(1) + '%';
      near.innerHTML = `<b style="color:${LEVEL_COLORS[c.nearest]}">${c.nearest}</b> <span class="${c.nearestDistPct >= 0 ? 'gd-up' : 'gd-dn'}">${fmtPct(c.nearestDistPct, true)}</span>`;
      mid.textContent = fmt(c.box.levels.MID);
      vs.textContent = c.aboveMid ? '\u25b2 above' : '\u25bc below';
      vs.className = 'gd-c-vs ' + (c.aboveMid ? 'gd-up' : 'gd-dn');
    }
  }

  // ---------- chart ----------
  function buildChart(LWC) {
    chart = LWC.createChart(chartEl, {
      autoSize: true,
      layout: { background: { type: 'solid', color: BG }, textColor: MUTED, fontSize: 11,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
      grid: { vertLines: { color: GRID }, horzLines: { color: GRID } },
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.06, bottom: 0.06 } },
      timeScale: { borderColor: GRID, timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { mode: LWC.CrosshairMode.Normal },
      localization: { locale: 'en-GB' },
    });
    const lineOpts = (color, width, style) => ({
      color, lineWidth: width, lineStyle: style, lineType: LWC.LineType.WithSteps,
      priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
    });
    // box history first so candles draw on top
    lines.U4 = chart.addLineSeries(lineOpts(LEVEL_COLORS.U4, 1, LWC.LineStyle.Dotted));
    lines.L4 = chart.addLineSeries(lineOpts(LEVEL_COLORS.L4, 1, LWC.LineStyle.Dotted));
    lines.H = chart.addLineSeries(lineOpts(LEVEL_COLORS.H, 1, LWC.LineStyle.Solid));
    lines.L = chart.addLineSeries(lineOpts(LEVEL_COLORS.L, 1, LWC.LineStyle.Solid));
    lines.MID = chart.addLineSeries(lineOpts(LEVEL_COLORS.MID, 2, LWC.LineStyle.Solid));
    candles = chart.addCandlestickSeries({
      upColor: '#22c55e', downColor: '#ef4444', borderUpColor: '#22c55e', borderDownColor: '#ef4444',
      wickUpColor: '#22c55e', wickDownColor: '#ef4444', priceLineColor: TEXT,
    });
  }

  async function load(t) {
    const token = ++loadToken;
    reloadPending = false;
    curTf = t;
    for (const k in tabBtns) tabBtns[k].classList.toggle('gd-on', k === t);
    updateTable();
    msg.textContent = 'loading ' + t + '...';
    msg.hidden = false;
    let LWC, k;
    try {
      [LWC, k] = await Promise.all([loadLWC(), getKlines(sym, t, BARS, !isFusion())]);
    } catch (e) {
      if (token === loadToken && !closed) msg.textContent = 'failed: ' + e.message;
      return;
    }
    if (token !== loadToken || closed) return;
    if (!chart) buildChart(LWC);
    if (!k || !k.length) {
      msg.textContent = 'no data';
      candles.setData([]); for (const key in lines) lines[key].setData([]);
      for (const pl of priceLines) candles.removePriceLine(pl);
      priceLines = []; last = null; curBox = null;
      boxInfo.textContent = `box ${t}: no data`;
      return;
    }

    const cd = k.map(r => ({ time: Math.floor(+r[0] / 1000), open: +r[1], high: +r[2], low: +r[3], close: +r[4] }));
    const series = { H: [], L: [], MID: [], U4: [], L4: [] };
    for (let i = N - 1; i < k.length; i++) {
      const b = boxFromKlines(k.slice(i - N + 1, i + 1));
      if (!b) continue;
      const time = cd[i].time;
      for (const key in series) series[key].push({ time, value: b.levels[key] });
    }
    const d = decimals(cd[cd.length - 1].close);
    const priceFormat = { type: 'price', precision: d, minMove: Math.pow(10, -d) };
    candles.applyOptions({ priceFormat });
    for (const key in lines) { lines[key].applyOptions({ priceFormat }); lines[key].setData(series[key]); }
    candles.setData(cd);
    last = { ...cd[cd.length - 1] };

    // current box: 9 price lines
    for (const pl of priceLines) candles.removePriceLine(pl);
    priceLines = [];
    curBox = boxFromKlines(k);
    if (curBox) {
      for (const lv of LEVELS) {
        priceLines.push(candles.createPriceLine({
          price: curBox.levels[lv.key], color: LEVEL_COLORS[lv.key],
          lineWidth: lv.key === 'MID' ? 2 : 1,
          lineStyle: lv.key === 'MID' ? LWC.LineStyle.Solid : LWC.LineStyle.Dashed,
          axisLabelVisible: true, title: lv.key,
        }));
      }
      const range = (curBox.H - curBox.L) / curBox.L * 100;
      boxInfo.textContent = `box ${t}: L ${fmt(curBox.L)} \u2013 H ${fmt(curBox.H)} (${range.toFixed(1)}%)`;
    } else {
      boxInfo.textContent = `box ${t}: not enough history (${k.length} of ${N} bars)`;
    }
    chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, cd.length - 160), to: cd.length + 3 });
    msg.hidden = true;
    reloadPending = false;
    asOfLoaded = Math.max(asOfLoaded, getU().asOf || 0);
    updateLive();
  }

  // live price → last candle + header + table; refetch when a new candle opened
  const scheduleReload = () => {
    if (reloadPending) return;
    reloadPending = true;
    setTimeout(() => { if (!closed) load(curTf); }, 3000);
  };
  function updateLive() {
    updateHeader();
    updateTable();
    if (!candles || !last) return;
    if (isFusion()) {
      // broker snapshot: refetch bars when a newer snapshot lands; only touch the bar while it is still forming
      if (u.asOf && u.asOf > asOfLoaded) { asOfLoaded = u.asOf; scheduleReload(); return; }
      if (Date.now() >= last.time * 1000 + (TF_MS[curTf] || MONTH_MS)) return;   // closed bar / weekend gap: leave it
    } else {
      const openNow = Math.floor(currentOpen(curTf) / 1000);
      if (openNow > last.time) {        // NaN (TF unknown to currentOpen) → never true, no reload loop
        if (reloadedFor !== openNow) { reloadedFor = openNow; scheduleReload(); }
        return;
      }
    }
    const p = state.prices[sym];
    if (!(p > 0)) return;
    last.close = p;
    if (p > last.high) last.high = p;
    if (p < last.low) last.low = p;
    candles.update({ ...last });
  }

  // ---------- events ----------
  tabs.addEventListener('click', e => {
    const b = e.target.closest('.gd-tab');
    if (b && !b.disabled && b.dataset.tf !== curTf) load(b.dataset.tf);
  });
  tbody.addEventListener('click', e => {
    const tr = e.target.closest('tr');
    if (tr && tr.dataset.tf && tr.dataset.tf !== curTf && !unsupported(tr.dataset.tf)) load(tr.dataset.tf);
  });
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  xBtn.addEventListener('click', close);
  // 'prices' fires nearly every frame (websocket for all coins): only react when this symbol changed
  let seenPrice, seenUni;
  const unsub = subscribe((st, reason) => {
    if (reason === 'error') return;
    if (reason === 'prices' && st.prices[sym] === seenPrice && st.universe === seenUni) return;
    seenPrice = st.prices[sym]; seenUni = st.universe;
    updateLive();
  });

  function close() {
    if (closed) return;
    closed = true;
    loadToken++;
    unsub();
    document.removeEventListener('keydown', onKey);
    if (chart) { chart.remove(); chart = null; }
    overlay.remove();
    document.body.style.overflow = prevOverflow;
    if (current && current.sym === sym && current.close === close) current = null;
  }

  current = { sym, close, setTf: t => load(t) };
  updateHeader();
  load(curTf);
  xBtn.focus({ preventScroll: true });
  return current;
}
