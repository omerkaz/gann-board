# Fusion cTrader forming-bar reconstruction: verification

Date: 2026-12-07 ~23:40 UTC. Verify team. Read-only: I did not run `fusion_snapshot.py` or `publish.sh` and did not edit any file outside `test/`.

Reproduce with `python3 test/fusion_check.py [extra_summary.json ...]`. It writes a machine-readable copy to `$TMPDIR/fusion_check_result.json`.

The script never imports `fusion_snapshot.py`, because importing it runs `asyncio.run(main())` and would hit the broker. Instead it pulls `forming`, `with_forming`, `need` and `PERIOD` out of the source with `ast` and execs only those. **The backtest therefore runs the exact production code**, so a later edit to `forming()` is picked up automatically.

Data unit: cache and output timestamps are **ms** (`utcTimestampInMinutes*60000`). This was checked: XAUUSD 1m last t=1796685540000 is Mon 2026-12-07 23:19 UTC.

## Verdict

**The rule itself is sound.** The boundary rule `t >= last_closed.t + sec` reproduces the broker's closed bars bit-exactly on every pair except one case:

| pair | N bars (113 symbols) | open exact | OHLC exact | only failure |
|---|---|---|---|---|
| 1m→15m | 1 220 | 100 % | 100 % | none |
| 15m→1h | 8 206 | 100 % | 100 % | none |
| 1h→4h | 8 685 | 100 % | 100 % | none |
| 1h→1d | 1 482 | 100 % | 100 % | none |
| 1d→1w | 6 829 | 98.35 % | 98.35 % | **113/113 symbols, week of Sun 2026-03-08 21:00 (US DST start)** |

End-to-end: I replayed `with_forming()` at the end of every 15m bar in coverage and computed the gann.js box (H/L of the 72 previous bars plus the forming open) against the broker truth. It matched **100 %** on all 5 TFs for the 10 focus symbols:
- 15m: 2270/2270
- 1h: 2959/2959
- 4h: 2943/2943
- 1d: 2943/2943
- 1w: 2026/2026

Closed bars are the broker's own, so the 72-bar H/L is trustworthy whenever a forming bar is present.

**The published box is NOT always trustworthy, because of when the snapshot runs.**
1. **HIGH.** In the first minute after any candle opens, the snapshot publishes the *previous* candle's box. cTrader serves closed M1 bars only, so between `:00` and `:01` after a 15m boundary no M1 of the new bar exists yet. `forming()` then returns `None`, and the last closed bar becomes "current". The timer fires at `*:0/5:20` with systemd's default `AccuracySec=1min`. The actual start is jittered: observed +2 s, +13 s, +17 s, +54 s, +54 s after the boundary minute. **This was confirmed live in the 23:45 slot: 46 symbols, including XAUUSD, EURUSD and USDJPY, published the 23:30 candle's box. See §2.** XAUUSD is processed 0–18 s after the start. Every 3rd run (the `:00/:15/:30/:45` slots) can therefore publish a stale 15m box for the early symbols (Metals and FX majors first), and it stays up for 5 min until the next run. The same happens to 1h on the hour, 4h on 4h opens, 1d at 22:00 (23:00 for gold) and 1w on Sunday open. Replay results for this state:
   - 15m: box wrong in 2236/2260 cases; H/L (so pos and zone) wrong in 491/2260 (22 %).
   - 1h: H/L wrong in 27 %.
   - 4h: H/L wrong in 33 %.
   - 1d: H/L wrong in 7 of 8 cases.
2. **MEDIUM.** The weekly forming bar is wrong for one week every year, at the US DST start in March. In winter the week opens Sun 22:00 UTC. The first summer week opens Sun 21:00, which is 1 h *before* `last_closed + 7d`. The rule therefore drops that week's whole first D1 (Monday session). For all of Monday the weekly box is the previous week's; from Tuesday the forming open is Tuesday's open. In March 2026 the open was wrong on 113/113 symbols and the box H/L wrong on 7/113 (EURCHF, EURNOK, SOYBEAN, USDINR, WHEAT, …). The autumn switches (2025-11-02, 2026-11-01) pass.
3. **MEDIUM-LOW.** API publication lag. If a run happens after a higher candle closed but before cTrader serves that closed bar, `forming()` merges two candles: label and open belong to the old bar. The result is the same "previous box" as issue 1 (replay gave identical numbers), and `need()` only retries on the next run, 5 min later. Observed lag is small: M1 23:30 was served by 23:31:16 and 15m 23:15 by 23:31:16. So this is rarer than issue 1, but nothing guards against it.
4. **LOW (cosmetic).** The forming label is the first lower row's time, not the broker's grid time. Overall it differs on 45 % of 1d, 8 % of 4h, 10 % of 15m and 1 % of 1h bars. On gold, silver, oil and indices it differs on **every** 1d bar: gold and oil D1/H4 show 23:00 instead of 22:00, GER40 shows 00:00 and USDX 01:00. The open is still right, so the box is unaffected. But the board tooltip says "box frozen at 23:00 UTC open", and on the detail chart the forming candle jumps back 1–3 h once it closes.

With fixes 1–3 below, the box is exact (bit-identical to what the cTrader chart shows) at every replayed instant.

## 1. Backtest details (focus symbols)

The test: for every closed higher bar k, I took the lower rows that exist just before bar k+1 starts (`t < bar[k+1].t`), ran production `forming(rows, bar[k-1], sec)` and compared the result with bar k. A bar counts only when the lower data starts before bar k and continues past it, so partial coverage is never counted as a failure. The label column is the broker label vs `rows[0].t`.

| sym | 1m→15m N / open / OHLC | 15m→1h | 1h→4h | 1h→1d | 1d→1w | label 4h / 1d |
|---|---|---|---|---|---|---|
| XAUUSD | 11 / 100 / 100 | 74 / 100 / 100 | 78 / 100 / 100 | 12 / 100 / 100 | 60 / 98.3 / 98.3 | 83 % / 0 % |
| XAGUSD | 11 / 100 / 100 | 74 / 100 / 100 | 78 / 100 / 100 | 12 / 100 / 100 | 60 / 98.3 / 98.3 | 83 % / 0 % |
| EURUSD | 15 / 100 / 100 | 74 / 100 / 100 | 74 / 100 / 100 | 12 / 100 / 100 | 60 / 98.3 / 98.3 | 100 / 100 |
| USDJPY | 15 / 100 / 100 | 74 / 100 / 100 | 74 / 100 / 100 | 12 / 100 / 100 | 60 / 98.3 / 98.3 | 100 / 100 |
| GBPUSD | 15 / 100 / 100 | 74 / 100 / 100 | 74 / 100 / 100 | 12 / 100 / 100 | 60 / 98.3 / 98.3 | 100 / 100 |
| NAS100 | 11 / 100 / 100 | 74 / 100 / 100 | 77 / 100 / 100 | 12 / 100 / 100 | 60 / 98.3 / 98.3 | 83 % / 0 % |
| GER40 | 4 / 100 / 100 | 74 / 100 / 100 | 84 / 100 / 100 | 13 / 100 / 100 | 61 / 98.4 / 98.4 | 83 % / 0 % |
| XTIUSD | 11 / 100 / 100 | 74 / 100 / 100 | 78 / 100 / 100 | 12 / 100 / 100 | 60 / 98.3 / 98.3 | 83 % / 0 % |
| USDTRY | 15 / 100 / 100 | 74 / 100 / 100 | 74 / 100 / 100 | 12 / 100 / 100 | 60 / 98.3 / 98.3 | 100 / 100 |
| USDX | 8 / 100 / 100 | 73 / 100 / 100 | 85 / 100 / 100 | 13 / 100 / 100 | 60 / 98.3 / 98.3 | 83 % / 0 % |

Lower-TF coverage per pair:
- 1m: last 4 h (179–227 rows).
- 15m: 300 rows, Wed 12-02 → Mon 12-07.
- 1h: 300 rows, 11-17/19 → 12-07, which includes Thanksgiving (Thu 11-26) and Black Friday.
- 1d: 300 rows, 2025-10-08 → 2026-12-06. This covers 60 weeks, three DST switches, Christmas, New Year, Good Friday and Easter Monday.

1h→4h/1d could only be tested in winter time, because H1 history starts 11-17. That is enough: every DST switch happens on a weekend, and the rule can only fail when a bar starts *earlier* than `last + sec`. A ≥48 h weekend gap makes that impossible for TFs up to 1d. Only 1w can fail, and the data confirms it.

**Mismatches (all 113 symbols): exactly 113, all in 1d→1w, all for the week labelled Sun 2026-03-08 21:00.** In every case the rule dropped the first D1 of the week (Sun 2026-03-08 21:00). Examples (sim vs broker O/H/L/C):
- XAUUSD: open 5140.27 vs 5180.46. H, L and C are equal.
- NAS100: open 24952.84 vs 24442.31; low 24322.49 vs 23975.43.
- XTIUSD: open 85.678 vs 98.936; high 99.306 vs 119.462.
- EURUSD: open 1.16346 vs 1.15506.
- USDTRY: open 43.97556 vs 44.04005; low 43.97556 vs 43.61614.

Special cases you asked about:
- **D1 label ≠ first H1** (gold, silver and oil 22:00 vs 23:00; NAS100 the same; GER40 22:00 vs 00:00; USDX 22:00 vs 01:00): rows are **not** mis-assigned. Every H1 of the session is ≥ `prev_label + 86400`, and nothing from the previous session reaches that far. Open, H, L and C are 100 % exact. Only the label differs.
- **4h after the gold/oil/index daily break** (22:00 bar starts with the 23:00 H1): 100 % exact OHLC, label 23:00 instead of 22:00.
- **Sunday opens and weekly bars across weekends:** exact. There is no Saturday or Sunday stub D1 bar. The Friday session is the D1 labelled Thu 22:00, and the next D1 is Sun 22:00.
- **Holidays:** exact OHLC. GER40's Easter Monday (week of 2026-04-05) only shifts the weekly label (first D1 is Tue).
- **Session differences** (indices vs FX vs metals): no effect on OHLC.
- **Coverage:** ample. A forming bar needs at most 15 M1, 4 15m, 4 H1 (4h), 24 H1 (1d, including GER40 and gold) or 6 D1 (1w) rows. The caches hold 179–240 M1 (4 h span), 300 15m (about 3.1 trading days), 300 H1 (about 12.5 days), 300 D1 and 261 W1.

### End-to-end cascade replay (Part 1b)
At T = end of every 15m bar, I built the cache the API would return at T (bars with `t + sec <= T`) and ran production `with_forming()`. The current 15m bar was fed as the single "1m" row, which is safe because 1m→15m is exact. I then compared `box(series[-73:])` with the box built from the broker's bars, where the current bar's open is the broker's. Every T where the lower data does not cover the whole forming bar was skipped (start-of-coverage artefacts).

Result: H, L and open identical on 15m 2270/2270, 1h 2959/2959, 4h 2943/2943, 1d 2943/2943 and 1w 2026/2026 (10 focus symbols).

### Boundary replays (Part 1c)
Only TFs whose broker candle opens exactly at that boundary are counted.

| state | 15m | 1h | 4h | 1d |
|---|---|---|---|---|
| (a) open+30 s, no closed M1 of the new bar yet: box (H, L, open) correct | 24/2260 | 9/709 | 0/167 | 0/8 |
| (a) same, H and L correct | 1769/2260 | 520/709 | 112/167 | 1/8 |
| (b) open+90 s, just-closed higher bar not yet served: identical numbers, because both states show exactly the previous candle's box | | | | |

## 2. summary.json sanity

| file | asOf (UTC) | symbols | failing |
|---|---|---|---|
| `server/data-repo/fusion/summary.json` (what `publish.sh` pushes) | 23:52 (0.5 min old, fresh) | 113 | **0** |
| `server/out/fusion/summary.json` (manual run, not refreshed by the timer) | 23:14 (39 min old: STALE) | 113 | **0** |
| `$TMPDIR/summary_2345.json` (copy of the published 23:45-slot run) | 23:47 | 113 | **0** structural failures, but **46 symbols in LAG** (issue 1) |

Checks per symbol and TF (15m/1h/4h/1d/1w):
- ≥73 bars.
- Timestamps strictly increasing.
- No duplicate rows.
- Last row not after the symbol's asOf or after now.
- H ≥ max(O,C) and L ≤ min(O,C).
- `price == 15m last close`.
- Symbol asOf within 15 min of the file asOf.
- Summary == last 73 rows of `<SYM>.json`, and the detail file has ≥73 bars.
- Each published 1h/4h/1d/1w last row equals production `forming()` over the published lower-TF rows (452 checks per file).

Every check passes on all three files. No symbol fails.

The script also flags a `LAG` state: a TF's current row ended before the 15m current row started, or the 15m row ended <5 min before asOf. This is the live signature of issues 1 and 3.

**Live confirmation of issue 1.** The 23:45 slot fired at 23:45:22 and was published to GitHub. I saved a copy as `$TMPDIR/summary_2345.json`; the script reproduces the result with `python3 test/fusion_check.py $TMPDIR/summary_2345.json`.
- **46 trading symbols** published the 23:30 15m bar as "current": XAUUSD (processed 23:45:23), XAGUSD, XPTUSD, XPDUSD, XAUEUR, XAGEUR, XAUAUD, EURUSD, GBPUSD, USDJPY, USDCHF, AUDUSD, NZDUSD, USDCAD, USDTRY, every EUR/GBP/AUD/NZD/CAD/CHF cross, USDCNH, USDMXN, USDZAR, USDPLN, USDHKD, USDTHB and USDILS.
- Symbols processed from about 23:46:02 on (USDSEK, USDNOK, …) were correct.
- I judged the error against the next snapshot (23:52), which holds the 23:45 open. For 42 symbols it could be judged: the box was wrong on 41/42 and H/L (so pos and zone) on 6/42:
  - XAUAUD H 5766.66 vs 5767.98
  - AUDUSD L 0.65791 vs 0.65764
  - EURAUD H 1.65189 vs 1.6529
  - GBPAUD H 1.97497 vs 1.97615
  - AUDJPY L 105.496 vs 105.439
  - NZDCHF L 0.45882 vs 0.45884
- These boxes stayed live for 5 min.
- Earlier runs fired at +13 s, +17 s, +54 s and +54 s. Whether a slot is hit therefore depends on systemd's `AccuracySec` jitter.

## 3. Issues, severity-ranked, with proposed patches (NOT applied)

The proposed `forming()`, `missing_closed()` and `settle_wait()` are mirrored verbatim in `test/fusion_check.py` (Part 1d) and validated offline:
- **Proposed `forming()`:** open and OHLC 100.00 % on all 5 pairs × 113 symbols, including March 2026, and label 100.00 % on all pairs.
- **`missing_closed()`:** 0 false positives over 23 920 normal instants (end of bar, open+30 s, weekend and break opens). It detects 880/910 simulated lag cases. The 30 misses are bars whose first lower row starts after the bar label (gold/oil H4/D1 opening 23:00), which it catches ≤1 h later.
- **The `main()` wiring** (retry loop, sleeps, heartbeat) is untested, because it needs the broker API.

### Issue 1 (HIGH): the first minute of every candle publishes the previous candle's box
Fix A, no code: move the timer off the boundary minute and make it punctual. Edit `~/.config/systemd/user/gann-board-fusion.timer`:
```diff
 [Timer]
-OnCalendar=*:0/5:20
+OnCalendar=*:1/5:10
+AccuracySec=1s
 Persistent=false
```
Runs then start at :01:10, :06:10, …, so the first M1 of every 15m, 1h, 4h, 1d and 1w candle has closed. Runs take about 72 s, so they finish long before the next boundary.

Fix B, belt and braces in code, for runs that cross a boundary such as a first full fetch or a slow API:
```diff
--- a/server/fusion_snapshot.py
+++ b/server/fusion_snapshot.py
@@ def need(tf, cached, now):
     sec = PERIOD[tf][1]
     return now * 1000 >= cached[-1][0] + 2 * sec * 1000
 
 
+def settle_wait(now_s):
+    """cTrader serves CLOSED trendbars only: in the first minute of a 15m candle (every higher-TF candle opens on a
+    15m boundary) no M1 of the new candle exists, forming() returns None and the previous candle's box would be
+    published. Seconds to wait until the first M1 has closed and been served."""
+    d = now_s % 900
+    return 0 if d >= 75 else 75 - d
+
+
+async def idle(ws, sec):
+    """sleep without letting the Open API connection time out (heartbeat every 10 s)."""
+    while sec > 0:
+        await asyncio.sleep(min(10, sec))
+        sec -= 10
+        await ws.send(json.dumps({'payloadType': 51, 'payload': {}}))  # ProtoHeartbeatEvent
+
+
 def forming(lower, last_closed, sec):
@@ async def main():
     only = set(sys.argv[sys.argv.index('--only') + 1].split(',')) if '--only' in sys.argv else None
     at = ct.token()
+    await asyncio.sleep(settle_wait(time.time()))  # before connecting: no heartbeat needed
     t0 = time.time()
@@
         for g, s in todo:
             sid = byname[s]
+            w = settle_wait(time.time())
+            if w:
+                await idle(ws, w)
             fn = os.path.join(CACHE, s + '.json')
```

### Issue 2 (MEDIUM): weekly forming bar drops the first D1 after the March DST switch
### Issue 4 (LOW): forming label ≠ broker label (D1/H4 23:00 vs 22:00, GER40 00:00, USDX 01:00)
One patch fixes both. It is validated in Part 1d: 100 % open, OHLC and label on every pair.
```diff
--- a/server/fusion_snapshot.py
+++ b/server/fusion_snapshot.py
@@
 def forming(lower, last_closed, sec):
     """Aggregate the lower-TF rows (closed + forming) that belong to the bar after last_closed."""
     if not last_closed:
         return None
-    rows = [r for r in lower if r[0] >= last_closed[0] + sec * 1000]
+    step = sec * 1000
+    # DST: Fusion's week opens Sun 22:00 UTC in winter and 21:00 in summer, so the first week after the spring
+    # switch starts 1h BEFORE last_closed + 7d. No D1 row exists Fri 22:00..Sun 21:00, so 3h slack is safe.
+    slack = 3 * 3600 * 1000 if sec >= 604800 else 0
+    cut = last_closed[0] + step - slack
+    rows = [r for r in lower if r[0] >= cut]
     if not rows:
         return None
-    return [rows[0][0], rows[0][1], max(r[2] for r in rows), min(r[3] for r in rows), rows[-1][4]]
+    # label on the broker grid, not the first lower row (the D1/H4 that starts with the 23:00 H1 after the gold
+    # break is labelled 22:00 by the broker). Weekly: step back whole days to the week open (holiday Mondays).
+    if sec >= 604800:
+        label = rows[0][0] - (rows[0][0] - cut) // 86400000 * 86400000
+    else:
+        label = cut + (rows[0][0] - cut) // step * step
+    return [label, rows[0][1], max(r[2] for r in rows), min(r[3] for r in rows), rows[-1][4]]
```
`need()` for 1w has the same 1 h blind spot (Sun 21:00–22:00 at the end of that week). Change it only if you want to remove that hour as well:
```diff
-    return now * 1000 >= cached[-1][0] + 2 * sec * 1000
+    return now * 1000 >= cached[-1][0] + 2 * sec * 1000 - (3600 * 1000 if sec >= 604800 else 0)
```

### Issue 3 (MEDIUM-LOW): closed higher bar not yet served → two candles merged
```diff
--- a/server/fusion_snapshot.py
+++ b/server/fusion_snapshot.py
@@
 PERIOD = {'1m': (1, 60), '15m': (7, 900), '1h': (9, 3600), '4h': (10, 14400), '1d': (12, 86400), '1w': (13, 604800)}
+LOWER = {'15m': '1m', '1h': '15m', '4h': '1h', '1d': '1h', '1w': '1d'}
@@ def need(tf, cached, now):
+def missing_closed(closed, lower, sec, now_ms):
+    """True when the API has not yet served a higher bar that already ended and had trades (publication lag);
+    forming() would then merge two candles. A lower row r after the last closed bar with r.t + sec <= now
+    can only sit in a bar that has ended."""
+    if not closed:
+        return False
+    a, step = closed[-1][0] + sec * 1000, sec * 1000
+    return any(r[0] >= a and r[0] + step <= now_ms for r in lower)
+
+
@@ async def main():
             now = int(time.time())
             for tf in PERIOD:
                 if tf == '1m' or need(tf, cache.get(tf), now):
-                    try:
-                        cache[tf] = await bars(c, aid, sid, tf, now)
-                    except Exception as e:
-                        print('ERR', s, tf, e, file=sys.stderr)
-                    await asyncio.sleep(0.22)  # <=5 req/s historical limit
+                    for attempt in range(3):
+                        try:
+                            cache[tf] = await bars(c, aid, sid, tf, int(time.time()))
+                        except Exception as e:
+                            print('ERR', s, tf, e, file=sys.stderr)
+                        await asyncio.sleep(0.22)  # <=5 req/s historical limit
+                        if tf == '1m' or not missing_closed(cache.get(tf), cache.get(LOWER[tf]) or [],
+                                                            PERIOD[tf][1], int(time.time() * 1000)):
+                            break
+                        await asyncio.sleep(2)  # broker has not published the just-closed bar yet
```
The fetch order 1m→15m→1h→4h→1d→1w is preserved, so the lower TF is always fresh when the higher one is checked.

### Issue 5 (LOW): stale 1m after a fetch error is published as fresh
If the 1m request fails, the old M1 rows stay in the cache. The forming 15m and `price` are then stale while `asOf` says "now". Exposing the data time lets the UI tell the difference. The field is non-breaking: unknown fields are ignored by store.js.
```diff
             summary.append({'sym': s, 'group': g, 'digits': digits.get(sid, 5), 'price': price, 'asOf': asof,
+                            'priceAt': (cache.get('1m') or [[0]])[-1][0] + 60000,  # close time of the last M1
                             'bars': {tf: v[-73:] for tf, v in full.items()}})
```

### Info
- `server/out/fusion/` is only written by manual runs. The timer writes `server/data-repo/fusion/`, so a localhost dev server (which reads `./server/out/fusion/`) shows stale broker data. Pointing `FUSION_BASE` (LOCAL) at `./server/data-repo/fusion/` would fix that, but it is outside this team's files.
- `price` is the close of the last **closed** M1, so it lags 0–60 s on top of the 5-min snapshot cadence.
- The docstring says "every run refetches 15m", but the code refetches 15m only via `need()`. This is harmless, because 1m rebuilds the forming 15m.
