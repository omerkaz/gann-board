# Gann Board: verification report

Date: 2026-12-08 (data pulled live from Binance about 2026-12-07 23:00 UTC). Verify team. I did not edit anything outside `test/`.

## How to reproduce
```
node test/parity.mjs            # gann.js vs ref_gann.py on identical klines + edge cases + currentOpen  (exit 0 = PASS)
python3 test/ref_gann.py        # standalone reference, BTCUSDT 1h live (or --symbol/--interval/--file/--price)
node test/universe_check.mjs    # universe vs exchangeInfo, rate-limit facts, short-history counts
```
Generated artifacts (git-ignored): `test/fixtures/parity_batch.json` (the exact klines both sides saw), `test/fixtures/parity_ref.json`, `test/parity_result.json`, `test/universe_result.json`.

## Summary table

| # | Finding | Severity | Where |
|---|---|---|---|
| 1 | The box math matches Pine exactly: H/L/open bit-identical on 149/149 boxes, max level diff 1.5e-11 abs (1.2e-15 of range), pos diff 0 | ✅ PASS | gann.js |
| 2 | A price that sits exactly on a level often lands in the zone below it (float error in `pos >= f`) | Low-Med | gann.js:62-67 |
| 3 | `aboveMid` (`price > MID`) and zone (`MID` belongs to MID-U8) disagree when price == MID | Low | gann.js:76 |
| 4 | `currentOpen(tf)` is correct for every TF (1w = Monday 00:00 UTC, 4h aligned to 00:00 UTC) | ✅ PASS | data.js:67-70 |
| 5 | The leveraged-token regex wrongly drops **JUPUSDT** and **SYRUPUSDT** | Medium | data.js:49 |
| 6 | USD-pegged **RWUSD** (rank 12) and **U** (rank 17) slip past the STABLE list | Medium | data.js:7-8 |
| 7 | Rate is safe for one client (about 3.4k of 6k weight/min). Both hosts share **one** weight counter. Two tabs or devices behind one IP will hit 429 | Medium | data.js:4-6 |
| 8 | 429/418 handling is broken: retries go out instantly, Retry-After is ignored, and data-api error responses carry no CORS header, so in a browser the status is never visible | High | data.js:31-38 |
| 9 | A failed box is never retried until the next candle (up to 7 days on 1w) and wipes the existing box | High | store.js:36-45 |
| 10 | Out-of-order responses can overwrite a newer box with an older one | Medium | store.js:39 |
| 11 | No check that the refetched box is for the new candle (3 s delay, client clock skew) | Medium | store.js:66-75 |
| 12 | `null` means loading, failed, short history (**193/522 coins on 1w, 44 on 1d**) or flat, with no way to tell them apart | Medium (UX) | store.js:29-45 |
| 13 | The coalesced `emit` drops reasons (first reason in a frame wins) | Medium | store.js:23-27 |
| 14 | `loaded/total` grows on every rollover, so progress dips to about 86% every 15 min | Low | store.js:43,49 |
| 15 | Price refresh queues behind thousands of kline jobs, calls can overlap, and the error is never cleared | Low-Med | store.js:55-62, data.js:25 |
| 16 | About 122 bStocks (tokenized equities, e.g. NVDAB) plus PAXG/XAUT are in the universe | Info (product) | data.js:45-54 |

---

## 1. Reference math and the ThiagoSchmitz source

**ref_gann.py** (stdlib only) is written from `mentor_bias_gann_v4.pine` lines 196-202 (gN=73, gLive=false):
`H = max(highest(high,72)[1], open)`, `L = min(lowest(low,72)[1], open)`, `s=(H-L)/24`. Levels use the Pine formulas literally (`L+k*s` from the bottom, `H-k*s` from the top). gann.js uses `L+f*(H-L)` instead, so diffs of a few ulp are expected.
- Zones are classified by **price vs. level price**, which is a different method from gann.js (pos vs. fraction).
- It also has an **exact rational oracle** (`fractions.Fraction` built from the Binance decimal strings) to decide boundary cases.
- With fewer than 72 completed bars, Pine gives `na`, so the reference returns `None`. When H==L, Pine draws a degenerate box; the reference returns `degenerate=true`, pos/zone `None`.

**ThiagoSchmitz "Gann Square of 144"**: I confirmed it from the published open source. Pine v5 source fetched from TradingView's pine-facade for script `PUB;b692712a50b6481a9d35f86d8a921db0`, version 4.0 (page: https://www.tradingview.com/script/7KmrAB2f-Gann-Square-of-144/). A local copy for audit is at `~/.hermes/cache/scratch/thiago_gann144.pine`.
- `squares = 144`, `candlesPerDivision = 1` (default).
- `highest = ta.highest(floor(144*1/2)+1)` = **73 bars, including the current bar** (lines 71-72). The square starts at `bar_index - 72`, so the current bar is the square's horizontal midpoint.
- The auto mode (default on) recomputes only `if updateNewBar and buildSquareDone and barstate.isnew` (line 425), i.e. on the **first tick of a new bar**. At that tick the bar's high = low = open, so the effective box is `max(highest(high,72)[1], open)`. This is exactly the Pine v4 / gann.js construction ✔.
- Price grid: 144 cells. Labels and lines sit every 6 cells (= **1/24 of the range**, line 191 `for j = 0 to squares by 6`). The square is divided at 1/3 and 2/3 (`onethirdPrice`, lines 76, 225-226), and the midpoint is 72/144.
  - So L8/U8 (8/24 = 48/144) are Thiago's third-lines and MID = 72.
  - L2/L4/U4/U2 (12, 24, 120, 132 of 144) are points on his 6-cell grid.
  - **The names L2/L4/L8/U8/U4/U2 are the owner's convention.** Thiago labels by cell count measured from the top (0…144). I could not confirm those names from his script.
- One nuance (info only): when the chart first loads, Thiago builds the square on `barstate.islast` (line 442) using `ta.highest(73)` with the forming bar's high/low so far. So for the rest of that first bar, his box can be wider than gann.js's. From the next bar on they agree.
- The description (same page) says: "most recent bar as the middle point of the square… highest/lowest price … in the latest 72 bars".

## 2. Parity results (`node test/parity.mjs`, PASS)

Sample: 32 symbols (top 25 by quote volume, the 5 lowest-volume coins, the 2 lowest-priced) × 5 TFs = 160 live kline sets, each fetched **once**. Plus 35 edge cases. In total 5,435 prices were located on both sides.

| metric | result |
|---|---|
| boxes compared | 149 (46 cases correctly `null` on both sides) |
| null/degenerate disagreement | **0** |
| H, L, open, openTime bit-identical | **149/149** |
| max \|level diff\| | **1.455e-11** (BTCUSDT 1d U4: 79488.81166666668 vs …666; 1.19e-15 of range) |
| max \|pos diff\| | **0** |
| zone mismatches JS vs Py-float | 837, **all** within 1e-12 of a level (float tie). Real mismatches: **0** |
| nearest-level mismatches | 43, all exact ties (midpoint prices) |

Edge cases (all agree):
- 72, 1 or 0 bars give null.
- Real new listings give null: BSPB 1d (41 bars), HYPE 1w (12), XAUT 1w (38), U 1w (48), etc.
- H==L flat: gann.js gives `null`, Pine gives a degenerate box. Both mean "no box"; this is acceptable but should be documented in SPEC.
- Gap up and gap down (H or L = open), extreme forming-bar high/low (correctly ignored), open == prior high.
- Float-nasty values 0.1..0.3, prices around 1e-8 and 1e5.
- 200-row input (only the last 73 are used).
- Prices with pos<0, pos>1, and 1-2 ulp outside the box.

### Finding 2: price exactly on a level goes to the wrong zone (Low-Med)
Checked against the exact rational oracle:

| price class | n | gann.js wrong | Py-float wrong | proposed fix wrong |
|---|---|---|---|---|
| market (forming close + live ticker) | 278 | 0 (2 seen in an earlier run) | 0 | 0 |
| **level exactly on the 1e-8 price grid** (a real trade can print there) | 680 (382 interior) | **126** (33% of interior) | 39 | **0** |

Example: BONKUSDT 1h, price 0.0000018 is exactly MID, yet gann.js gives pos 0.4999999999999998 and zone 4 instead of 5. BNBUSDT 15m, 448.375 = L4, gives zone 2 instead of 3.

Self-check: `locate(box, box.levels[k])` misses the SPEC zone in 408 of 1043 interior cases (L2 82, L4 60, U2 59, U8 57, L8 54, U4 50, MID 46).

This matters mostly for coarse-tick, low-priced coins (BONK, PEPE, BTTC), where the range is only tens of ticks and the price really does sit on a level. Proposed fix (verified in parity.mjs as `zonePatched`, 0 errors on realistic prices):
```diff
--- a/js/gann.js
+++ b/js/gann.js
@@ export function locate(box, price) {
   if (!box || !(price > 0)) return null;
   const pos = (price - box.L) / (box.H - box.L);
+  // classify by price vs level PRICE; a price ON a level belongs to the zone above it (SPEC).
+  // tolerance = 1e-12 of the range absorbs float error in the level values, far below any tick.
+  const eps = 1e-12 * (box.H - box.L);
   let idx;
-  if (pos < 0) idx = 0;
-  else if (pos > 1) idx = 9;
+  if (price < box.L) idx = 0;
+  else if (price > box.H) idx = 9;
   else {
     idx = 1;
-    for (let i = 1; i < LEVELS.length - 1; i++) if (pos >= LEVELS[i].f) idx = i + 1;
+    for (let i = 1; i < LEVELS.length - 1; i++) if (price >= box.levels[LEVELS[i].key] - eps) idx = i + 1;
   }
@@
-    aboveMid: price > box.levels.MID,
+    aboveMid: idx >= 5,          // finding 3: consistent with zone (MID belongs to MID-U8)
```

## 3. currentOpen(tf) (PASS)
- I checked 1000 historical BTCUSDT candles per TF (1w: all 487 since 2017-08-14). For every candle, `currentOpen(tf, openTime) == openTime`, `currentOpen(tf, openTime+TF-1) == openTime`, and the next boundary is correct. **0 mismatches.** Weekly opens are all weekday 1 (Monday).
- On all 160 live sets, the forming candle's openTime equals `currentOpen(tf, fetchTime)`.
- Hand-picked boundaries all pass: Mon 00:00:00.000, Sun 23:59:59.999 → previous Monday, epoch Thursday → Mon 1969-12-29, 4h 03:59:59.999/04:00, 1d 23:59:59.999.
- Caveat: it uses the **client** clock. See finding 11.

## 4. Data and rate-limit layer

Measured facts (`universe_check.mjs`):
- **data-api.binance.vision and api.binance.com share one weight counter** (calls on one host move the other host's `x-mbx-used-weight-1m`; after the run both read about 3360). Both report `REQUEST_WEIGHT 6000/min` and `RAW_REQUESTS 300000/5min`. Alternating hosts adds redundancy only, not capacity.
- Background usage from other processes on this IP was already 500-2000/min, so per-call weight deltas were noisy. They were consistent with the documented values: klines 2, ticker/price (all) 4, ticker/24hr (all) 80.
- data.js limiter throughput, measured: **27.8 req/s** (522 1w requests in 18.8 s, 0 failures). Extrapolated startup: 2600 jobs ≈ 94 s at about 3,340 weight/min, plus 80 (universe) and 48/min (prices), ≈ **3.5k of 6k**.
- **Verdict:** MIN_GAP_MS=30 / MAX_CONC=8 is safe for **one** client. **Two** clients behind one IP (phone + desktop on home Wi-Fi, or two tabs) reach about 7k/min during startup or a Monday 00:00 rollover (all 5 TFs refetch = 2600 jobs) and will get 429.
  - Suggestion: MIN_GAP_MS=45 (≈2.7k/min, startup ≈ 2 min), or load 15m first and the other TFs lazily or on visibility.
- CORS: successful responses send `Access-Control-Allow-Origin: *` on both hosts. **No `Access-Control-Expose-Headers`**, so browser JS cannot read `x-mbx-used-weight-1m` or `Retry-After`; throttling must be self-imposed.
- **data-api.binance.vision error responses (tested with 400) have NO `Access-Control-Allow-Origin`.** api.binance.com error responses do have it.

### Finding 8: 429/418 handling (High), data.js:31-38
1. On 429/418, `pausedUntil` is set but the loop `continue`s **immediately** to the other host. That host shares the counter, so it also returns 429. All 4 tries burn in well under a second, then `throw 'failed'`, and the box ends up `null` (see finding 9). `pausedUntil` only gates *new* slots (line 19); in-flight and retrying requests ignore it.
2. In a browser, a 429/418/400 from data-api.binance.vision has no CORS header, so `fetch` rejects with an opaque `TypeError`. That path goes to the `catch` branch: no pause, a 0.5-2 s backoff, and the 400 is not treated as fatal (it gets retried). So the 429 branch only fires for the api.binance.com half of the traffic. **Node tests cannot see this**, because Node does not enforce CORS.
3. 418 is an IP ban (2 min up to 3 days, escalating). A 30 s pause followed by hammering again makes it longer.
4. Other non-OK statuses (5xx, 403 WAF) retry with no backoff.
```diff
--- a/js/data.js
+++ b/js/data.js
-const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];
+// api.binance.com first: its error responses carry CORS headers, so 429/418 is visible to fetch.
+const HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];
@@ async function get(path, tries = 4) {
-        if (r.status === 429 || r.status === 418) { pausedUntil = Date.now() + 30000; continue; }
-        if (!r.ok) { if (r.status === 400) throw Object.assign(new Error('400 ' + path), { fatal: true }); continue; }
+        if (r.status === 429 || r.status === 418) {
+          pausedUntil = Math.max(pausedUntil, Date.now() + (r.status === 418 ? 300000 : 60000));
+          await new Promise(res => setTimeout(res, pausedUntil - Date.now()));   // honour the pause in-flight too
+          continue;
+        }
+        if (!r.ok) { if (r.status === 400) throw Object.assign(new Error('400 ' + path), { fatal: true });
+          await new Promise(res => setTimeout(res, 1000 * 2 ** t)); continue; }
         return await r.json();
-      } catch (e) { if (e.fatal) throw e; await new Promise(r => setTimeout(r, 500 * (t + 1))); }
+      } catch (e) { if (e.fatal) throw e;
+        // opaque network/CORS error: may be a hidden 429 from data-api -> back off globally
+        pausedUntil = Math.max(pausedUntil, Date.now() + 2000 * 2 ** t);
+        await new Promise(r => setTimeout(r, 2000 * 2 ** t)); }
```

### Universe vs exchangeInfo (`/api/v3/exchangeInfo?permissions=SPOT`)
753 USDT pairs, 536 with status TRADING; `fetchUniverse()` returns 522.
- **Included but not TRADING: none.** The `count>0 && closeTime<24h` filter works today. Theoretical gap: a pair halted less than 24 h ago is still included, with a stale price.
- **TRADING but excluded (14):**
  - Intentional, via the STABLE list: USDC, FDUSD, TUSD, EUR, USTC, EURI, XUSD, USD1, BFUSD, USDE, RLUSD, USDS.
  - **Wrong: JUPUSDT** ($1.9M/24h) and **SYRUPUSDT** ($0.8M/24h), caught by `/(UP|DOWN|BULL|BEAR)USDT$/`. Binance's leveraged tokens are all delisted; the regex matches no real leveraged token today.
- **Peg-like coins included:** **RWUSDUSDT** (price 1.0000, 24h change 0.00%, rank 12) is Binance's USD yield token. **UUSDT** (1.0003, rank 17) is a stablecoin. Both have PRICE_FILTER 0.8–1.2.
- STABLE entries with no USDT pair (harmless): DAI, BUSD, USDP, AEUR, PYUSD, TRY, BRL, UST, SUSD, GBP, JPY.
- Gold tokens PAXG and XAUT are included. About **122 bStocks** (tokenized equities with a B suffix: NVDAB, TSLAB, SPCXB, MSTRB, QQQB, …) are included. They make up about 23% of the board, and most have short histories. Whether to keep them is a product decision; consider a toggle or tag.
```diff
--- a/js/data.js
+++ b/js/data.js
 const STABLE = new Set(['USDC', 'FDUSD', 'TUSD', 'USDP', 'DAI', 'BUSD', 'EUR', 'USD1', 'XUSD', 'USDE',
-  'RLUSD', 'AEUR', 'EURI', 'BFUSD', 'USDS', 'PYUSD', 'TRY', 'BRL', 'UST', 'USTC', 'SUSD', 'GBP', 'JPY']);
+  'RLUSD', 'AEUR', 'EURI', 'BFUSD', 'USDS', 'PYUSD', 'TRY', 'BRL', 'UST', 'USTC', 'SUSD', 'GBP', 'JPY',
+  'RWUSD', 'U']);
+// Binance leveraged tokens were <COIN>UP/<COIN>DOWN on majors (all delisted); never match JUP, SYRUP…
+const LEVERAGED = /^(BTC|ETH|BNB|XRP|ADA|DOT|LINK|LTC|TRX|XLM|EOS|FIL|SXP|UNI|AAVE|SUSHI|YFI|1INCH|BCH|XTZ)(UP|DOWN)USDT$|(BULL|BEAR)USDT$/;
@@ export async function fetchUniverse() {
-      && !STABLE.has(x.symbol.slice(0, -4)) && !/(UP|DOWN|BULL|BEAR)USDT$/.test(x.symbol))
+      && !STABLE.has(x.symbol.slice(0, -4)) && !LEVERAGED.test(x.symbol))
```
A more robust option is to intersect with `exchangeInfo` status TRADING (weight 20). The full SPOT payload is large, though, and adds mobile load time. Nothing in it is needed today.

## 5. store.js review

**Finding 9 (High), failed loads are never retried and they wipe the box** (store.js:40-42). Any fetch failure sets `boxes[sym][tf] = null` and nothing retries it until that TF's next rollover: 15 min on 15m, 24 h on 1d, **up to 7 days on 1w**. Combined with finding 8, one 429 burst during startup can blank hundreds of cells. On refetch, a failure also wipes a still-useful (stale) box.

**Finding 10 (Medium), out-of-order overwrite** (store.js:39). Requests for the same sym/tf can be in flight together: a 15m rollover during the roughly 94 s startup, or slow retries with backoff. A late older response overwrites the newer box.

**Finding 11 (Medium), no new-candle validation** (store.js:66-75). `watchCandles` uses the client clock plus a fixed 3 s delay. If the client clock runs ahead by more than 3 s, or Binance is slow to roll, the response's forming candle is the **previous** one. That box is then kept for the whole next period, a full week on 1w. If the clock runs behind, the refetch is late by the skew. Fix: compare the forming row's openTime against `currentOpen(tf)` and retry. Optionally compute the server offset once from `/api/v3/time` (weight 1); the `Date` header is not CORS-readable.

**Finding 12 (Medium, UX), ambiguous null.** `cell()` returns null for four different things: still loading (undefined), fetch failed, fewer than 73 bars, and H==L. Measured: **193/522 coins have fewer than 73 weekly bars** (1w box can never exist) and **44 have fewer than 73 daily bars**. The UI cannot show "new listing: n/a" as distinct from "loading" or "error". Add a status map.

Combined patch for 9-12:
```diff
--- a/js/store.js
+++ b/js/store.js
-import { boxFromKlines, locate } from './gann.js';
+import { boxFromKlines, locate, N } from './gann.js';
-export const state = { universe: [], boxes: {}, prices: {}, loaded: 0, total: 0, updatedAt: 0, error: null };
+export const state = { universe: [], boxes: {}, status: {}, prices: {}, loaded: 0, total: 0, updatedAt: 0, error: null };
+// status[sym][tf] ∈ 'ok' | 'short' (<73 bars, new listing) | 'flat' (H==L) | 'error' (box kept stale, retrying)
@@
-async function loadBox(sym, tf) {
+async function loadBox(sym, tf, attempt = 0) {
+  const want = currentOpen(tf);
+  const row = (state.boxes[sym] ||= {}), st = (state.status[sym] ||= {});
+  let retry = 0;
   try {
     const k = await fetchKlines(sym, tf, 73);
-    (state.boxes[sym] ||= {})[tf] = boxFromKlines(k);
+    const formingOpen = k.length ? +k[k.length - 1][0] : want;
+    if (formingOpen < want && attempt < 5) retry = 2000 * (attempt + 1);  // Binance not rolled yet / clock ahead
+    const box = boxFromKlines(k), prev = row[tf];
+    if (!prev || !box || box.openTime >= prev.openTime) row[tf] = box;   // ignore out-of-order responses
+    st[tf] = box ? 'ok' : (k.length < N ? 'short' : 'flat');
   } catch (e) {
-    (state.boxes[sym] ||= {})[tf] = null;
+    st[tf] = 'error';                                     // keep the previous (stale) box
+    if (row[tf] === undefined) row[tf] = null;
+    if (attempt < 4) retry = 30000 * 2 ** attempt;        // 30 s, 60 s, 120 s, 240 s
   }
-  state.loaded++;
+  if (retry) setTimeout(() => loadBox(sym, tf, attempt + 1), retry);
+  if (attempt === 0) state.loaded++;                      // count each job once; retries don't recount
   emit('boxes');
 }
```
(Expose `state.status` in SPEC so cells can render "n/a" for new listings, "…" while loading and "!" on error.)

**Finding 13 (Medium), coalesced emit drops reasons** (store.js:23-27). If `'boxes'` is queued and `'prices'` arrives in the same frame, subscribers only get `reason='boxes'`. A view that patches prices on `'prices'` misses ticks, and `'error'` can be swallowed.
```diff
-let notifyQueued = null;
+let notifyQueued = null; const pending = new Set();
 function emit(reason, now = false) {
   if (now) { subs.forEach(f => f(state, reason)); return; }
+  pending.add(reason);
   if (notifyQueued) return;
-  notifyQueued = requestAnimationFrame(() => { notifyQueued = null; subs.forEach(f => f(state, reason)); });
+  notifyQueued = requestAnimationFrame(() => {
+    notifyQueued = null; const rs = [...pending]; pending.clear();
+    for (const r of rs) subs.forEach(f => f(state, r));
+  });
 }
```

**Finding 14 (Low), progress counters** (store.js:43,49). Every rollover does `total += 520*k` and `loaded` catches up. This is not double counting, but `loaded/total` stops meaning "boxes ready". The progress shown drops to about 86% (3120/3640) every 15 min and about 50% at Monday 00:00. Fix: count initial-load jobs in `loaded/total` only, and track refetches in a separate `state.refreshing` counter. Or derive progress as `#status entries for current candle / (universe × 5)`.

**Finding 15 (Low-Med), prices** (store.js:55-62, data.js:25).
- `ticker/price` goes into the same FIFO queue as up to 2600 kline jobs, so "live" prices freeze for about 90 s at startup and at every big rollover.
- `setInterval` keeps queueing one more request every 5 s, and they can land out of order.
- `state.error = 'price refresh failed'` is never cleared on success.

Fix: give price requests a priority lane, skip if one is already in flight, and clear the error on success.
```diff
--- a/js/data.js
-const slot = () => new Promise(r => { waiters.push(r); pump(); });
+const slot = (hi = false) => new Promise(r => { hi ? waiters.unshift(r) : waiters.push(r); pump(); });
-async function get(path, tries = 4) {
-  await slot();
+async function get(path, tries = 4, hi = false) {
+  await slot(hi);
@@ export async function fetchPrices() {
-  const t = await get('/api/v3/ticker/price');
+  const t = await get('/api/v3/ticker/price', 2, true);
--- a/js/store.js
+let priceBusy = false;
 async function refreshPrices() {
+  if (priceBusy) return; priceBusy = true;
   try {
     const m = await fetchPrices();
     for (const u of state.universe) if (m.has(u.sym)) state.prices[u.sym] = m.get(u.sym);
     state.updatedAt = Date.now();
+    if (state.error === 'price refresh failed') state.error = null;
     emit('prices');
-  } catch (e) { state.error = 'price refresh failed'; emit('error'); }
+  } catch (e) { state.error = 'price refresh failed'; emit('error'); } finally { priceBusy = false; }
 }
```

Minor (Low):
- The universe is frozen at `start()` (store.js:79). New listings never appear; a delisted pair's klines return 400 and the cell goes null. Acceptable for a page that is reloaded often.
- Calling `start()` twice duplicates the intervals.
- `cell()` falls back to the startup `u.price` forever for a symbol missing from `ticker/price`.
- `requestAnimationFrame` does not exist in Node, so store.js cannot be unit-tested headless without a shim.
- In background tabs, timers are throttled (refetch up to about 1 min late). The math is unaffected.

## Files
- `test/ref_gann.py`: independent Pine-derived reference plus exact rational oracle (stdlib only).
- `test/parity.mjs`: parity, edge cases, currentOpen; exits 0 on PASS.
- `test/universe_check.mjs`: universe and rate-limit audit.
- `test/.gitignore`: ignores generated fixtures and results.
- `test/VERIFY_REPORT.md`: this report.
