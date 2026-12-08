# Gann Board — spec & module contract

Static site (GitHub Pages, no build step, ES modules, no framework). It shows, for **every Binance spot /USDT coin** (~520, stablecoins and leveraged tokens excluded), where the live price sits inside the **Gann Square-of-144 box** on **15m · 1h · 4h · 1d · 1w**. 15m is the primary TF (shown first/most prominent).

Data: Binance public REST, fetched from the browser (CORS open, no key). Boxes refetch only when a TF's candle opens (the box is frozen at bar open). Live prices refresh every 5 s with one call.

Broker data (gold, silver, FX, indices, energy, agri): `server/fusion_snapshot.py` pulls Fusion Markets cTrader trendbars (read-only) for ~113 instruments, rebuilds each TF's forming bar from M1 (cTrader only returns closed bars), and `server/publish.sh` force-pushes `fusion/summary.json` (last 73 bars × 5 TFs per symbol) + `fusion/<SYM>.json` (300 bars, detail charts) to the one-commit `data` branch every 5 min (systemd user timer `gann-board-fusion.timer`). The site reads them from `raw.githubusercontent.com` (CORS `*`, gzip, max-age 300) — or `./server/out/fusion/` when served from localhost. Universe items carry `group` (Crypto | Metals | FX | Indices | Energy | Agri) and `source` (binance | fusion); fusion rows have `quoteVol: null` and `asOf`.

## Gann math (js/gann.js, single source of truth, DO NOT re-implement)
Box = 73 bars (144/2+1), frozen at the current bar's open:
`H = max(highest(high,72)[1], open)`, `L = min(lowest(low,72)[1], open)`, `s = (H-L)/24`.
Levels bottom→top: L, L2=L+2s, L4=L+4s, L8=L+8s, MID=L+12s, U8=H-8s, U4=H-4s, U2=H-2s, H.
`pos` = (price-L)/(H-L): 0=L, 0.5=MID, 1=H. Can be <0 (breakdown) or >1 (breakout) because the forming bar's high/low are excluded.
Zones idx 0..9: `<L, L-L2, L2-L4, L4-L8, L8-MID, MID-U8, U8-U4, U4-U2, U2-H, >H`.

## Modules (ownership)
| file | owner | exports |
|---|---|---|
| js/gann.js | core (frozen) | `N, LEVELS, ZONES, boxFromKlines(klines), locate(box, price)` |
| js/data.js | core (frozen) | `TFS, TF_MS, fetchUniverse(), fetchKlines(sym, tf, limit), fetchPrices(), currentOpen(tf)` |
| js/store.js | core (frozen) | `state, subscribe(fn), cell(sym, tf), start(), TFS` |
| js/palette.js | core (frozen) | `ZONE_COLORS[10], LEVEL_COLORS{}, BG, PANEL, GRID, TEXT, MUTED` |
| index.html, css/style.css, js/app.js, js/board.js | **Board team** | `mountBoard(el)` |
| js/map.js, js/detail.js, css/viz.css | **Viz team** | `mountMap(el)`, `openDetail(sym, tf?)` |
| test/* | **Verify team** | — |

`cell(sym, tf)` returns `null` (still loading / no data) or
`{ box:{H,L,s,levels:{L,L2,...,H},openTime,open,close}, price, pos, zone, zoneKey, aboveMid, nearest, nearestDistPct }`.

`state.universe[i] = {sym:'BTCUSDT', base:'BTC', rank, quoteVol, change24h, price}`; `state.loaded/state.total` = progress.

`subscribe(fn)` → `fn(state, reason)`, reason ∈ `universe | boxes | prices | error`; calls are coalesced to ≤1 per animation frame. Views must update cheaply (patch existing DOM / redraw a canvas), never rebuild 2600 cells from scratch on every tick.

### Wiring
- `index.html` loads `css/style.css`, `css/viz.css`, and `<script type="module" src="js/app.js">`.
- `app.js`: calls `start()` from store.js, mounts the Board tab with `mountBoard(el)`, mounts the Map tab lazily with `mountMap(el)` on first show, and any coin click anywhere calls `openDetail(sym)`.
- `detail.js` creates its own overlay (appended to `document.body`), closes on Esc/backdrop/×, and loads Lightweight Charts v4 itself by injecting `https://unpkg.com/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js` (global `LightweightCharts`) once.
- `mountMap(el)` subscribes to the store itself and must skip redraws while `el` is hidden.

## Look
Dark, dense, trader-grade. Colors only from palette.js (CSS may mirror them as `--z0..--z9`). Mobile first: the owner mostly opens links from Telegram on a phone, so it must work at 390px wide (horizontal scroll for the grid is OK; sticky coin column). UI text is English. No emojis in the UI chrome.

## Timeframes (v2)
`TFS = 1m 3m 5m 15m 1h 4h 1d 1w 1M` (store.js), `PRIMARY_TF = '15m'`. `state.activeTfs` + `setActiveTFs(arr)` (board column picker, persisted) — only active TFs are fetched; reason `'tfs'` on change.
Crypto: REST loads each active TF's 73-bar window once; a Binance `kline_1m` websocket (all coins, ~50 msg/s, an event every minute even with no trades — verified `test/ws_probe.mjs`) gives the live price and rolls 1m/3m/5m/15m locally (gap or missed first minute → REST resync). 1h+ refetch via REST at candle open. Price polling only while the websocket is silent.
Broker: 15m…1M from the snapshot (1M forming bar = D1 rows by session month, label +3h; verified 12/12 closed months). 1m/3m/5m → `status 'unsupported'` until the live backend (see research/DATA_SOURCES.md).
