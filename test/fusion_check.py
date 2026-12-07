#!/usr/bin/env python3
"""fusion_check.py: read-only verification of server/fusion_snapshot.py (forming-bar rebuild + snapshot output).

It never imports or runs fusion_snapshot.py, because importing it would call asyncio.run(main()) and hit the
broker. Instead it pulls the production functions (forming, with_forming, need, PERIOD) out of the source
with `ast` and execs only those, so the backtest runs the exact production code.

  python3 test/fusion_check.py [extra_summary.json ...]

Part 1  aggregation backtest per (lower→higher) pair on server/cache/<SYM>.json (closed broker bars, t in ms)
Part 1b end-to-end cascade replay: with_forming() at historical instants → box (gann.js math) vs broker truth
Part 1c boundary replays: (a) the first minute after a candle opens, before any M1 of the new bar has closed,
        (b) the closed higher bar not yet returned by the API (publication latency)
Part 2  sanity checks on summary.json files (server/out/fusion, server/data-repo/fusion, plus any argv paths)
Writes $TMPDIR/fusion_check_result.json (machine-readable). Prints the human report.
"""
import ast, glob, json, os, sys, time
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SRV = os.path.join(ROOT, 'server')
SRC = os.path.join(SRV, 'fusion_snapshot.py')
CACHE = os.path.join(SRV, 'cache')
FOCUS = 'XAUUSD XAGUSD EURUSD USDJPY GBPUSD NAS100 GER40 XTIUSD USDTRY USDX'.split()
PAIRS = [('1m', '15m'), ('15m', '1h'), ('1h', '4h'), ('1h', '1d'), ('1d', '1w')]
TFS = ['15m', '1h', '4h', '1d', '1w']
N = 73
REL = 1e-9


# ---------- load production functions without running main() ----------
def load_prod():
    tree = ast.parse(open(SRC).read(), SRC)
    keep = []
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name in ('forming', 'with_forming', 'need'):
            keep.append(node)
        if isinstance(node, ast.Assign) and any(getattr(t, 'id', '') in ('PERIOD', 'KEEP') for t in node.targets):
            keep.append(node)
    ns = {}
    exec(compile(ast.Module(body=keep, type_ignores=[]), SRC, 'exec'), ns)
    return ns


P = load_prod()
forming, with_forming, PERIOD = P['forming'], P['with_forming'], P['PERIOD']
SEC = {tf: PERIOD[tf][1] for tf in PERIOD}


def utc(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime('%a %Y-%m-%d %H:%M')


def eq(a, b):
    return abs(a - b) <= REL * max(abs(a), abs(b), 1e-12)


def box(rows):
    """gann.js boxFromKlines: H/L of the 72 rows before the last + last row's open."""
    if len(rows) < N:
        return None
    k = rows[-N:]
    o = k[-1][1]
    H = max([o] + [r[2] for r in k[:-1]])
    L = min([o] + [r[3] for r in k[:-1]])
    return (H, L, o) if H > L else None


def box_eq(a, b, n=3):
    """n=3: H, L and open identical; n=2: H and L only (pos/zones depend only on H and L)."""
    return a is not None and b is not None and all(eq(x, y) for x, y in zip(a[:n], b[:n]))


def load_cache(sym):
    c = json.load(open(os.path.join(CACHE, sym + '.json')))
    return {tf: sorted(v) for tf, v in c.items()}


def classify(lo, hi, prev, cur, nxt_start, rows_rule, rows_true):
    """Why did forming() differ from the broker bar?"""
    tr = set(r[0] for r in rows_true)
    ru = set(r[0] for r in rows_rule)
    if tr != ru:
        miss = sorted(tr - ru)
        extra = sorted(ru - tr)
        return 'boundary: rule %s' % ('; '.join(
            x for x in [('dropped %d %s row(s) from %s' % (len(miss), lo, utc(miss[0]))) if miss else '',
                        ('added %d %s row(s) from %s' % (len(extra), lo, utc(extra[0]))) if extra else ''] if x))
    if not rows_true:
        return 'no lower rows for this bar'
    agg = [rows_true[0][1], max(r[2] for r in rows_true), min(r[3] for r in rows_true), rows_true[-1][4]]
    bad = [n for n, a, b in zip('OHLC', agg, cur[1:5]) if not eq(a, b)]
    return 'data: lower bars do not aggregate to the broker bar (%s differ)' % ''.join(bad)


# ---------- Part 1: per-pair backtest ----------
def backtest_pair(c, lo, hi, fn=None):
    fn = fn or forming
    L, Hb, sec = c.get(lo) or [], c.get(hi) or [], SEC[hi] * 1000
    res = {'n': 0, 'open': 0, 'ohlc': 0, 'label': 0, 'mism': [], 'label_mism': [], 'cover': None}
    if len(L) < 2 or len(Hb) < 2:
        return res
    res['cover'] = (utc(L[0][0]), utc(L[-1][0]), len(L))
    for k in range(1, len(Hb)):
        prev, cur = Hb[k - 1], Hb[k]
        nxt = Hb[k + 1][0] if k + 1 < len(Hb) else cur[0] + sec
        if L[0][0] >= cur[0]:          # lower data must start before bar k (else partial)
            continue
        if not any(r[0] >= nxt for r in L):   # lower data must run past bar k
            continue
        avail = [r for r in L if r[0] < nxt]  # rows existing just before bar k+1 starts
        f = fn(avail, prev, SEC[hi])
        res['n'] += 1
        rows_rule = [r for r in avail if r[0] >= prev[0] + sec]
        rows_true = [r for r in avail if cur[0] <= r[0] < nxt]
        if f is None:
            res['mism'].append({'t': utc(cur[0]), 'why': 'forming() returned None ' +
                                classify(lo, hi, prev, cur, nxt, rows_rule, rows_true), 'sim': None, 'broker': cur})
            continue
        o_ok = eq(f[1], cur[1])
        all_ok = all(eq(a, b) for a, b in zip(f[1:5], cur[1:5]))
        res['open'] += o_ok
        res['ohlc'] += all_ok
        if f[0] == cur[0]:
            res['label'] += 1
        else:
            res['label_mism'].append((utc(cur[0]), utc(f[0])))
        if not all_ok:
            res['mism'].append({'t': utc(cur[0]), 'open_ok': o_ok,
                                'why': classify(lo, hi, prev, cur, nxt, rows_rule, rows_true),
                                'sim': f[1:5], 'broker': cur[1:5]})
    return res


# ---------- Part 1b/1c: cascade replay ----------
def closed_at(bars, sec_ms, T):
    return [b for b in bars if b[0] + sec_ms <= T]


def truth_at(bars, T, sec_ms):
    """broker bar containing instant T and the box the chart shows (72 closed + that bar's open)."""
    i = max((j for j, b in enumerate(bars) if b[0] <= T), default=None)
    if i is None or T >= bars[i][0] + sec_ms:   # T not inside a cached broker bar (gap / still forming)
        return None, None
    rows = bars[:i] + [bars[i]]
    return bars[i], box(rows)


def replay(c, T, m1_rows, drop_last_closed=None):
    cache_T = {tf: closed_at(c[tf], SEC[tf] * 1000, T) for tf in TFS}
    if drop_last_closed:
        for tf in drop_last_closed:
            if cache_T[tf] and cache_T[tf][-1][0] + 2 * SEC[tf] * 1000 > T:
                cache_T[tf] = cache_T[tf][:-1]
    cache_T['1m'] = m1_rows
    return with_forming(cache_T)


def cascade(c):
    """Instants T = end of every 15m bar in coverage (minus 1 ms). The forming 15m is fed the closed broker
    15m bar itself as its single '1m' row (1m→15m is verified separately on the real 1m data)."""
    out = {tf: {'n': 0, 'open': 0, 'box': 0, 'hl': 0, 'ex': []} for tf in TFS}
    m15 = c['15m']
    src = {'1h': '15m', '4h': '1h', '1d': '1h', '1w': '1d'}
    for b in m15[1:-1]:
        T = b[0] + 900_000 - 1
        full = replay(c, T, [b])
        h1 = truth_at(c['1h'], T, 3600_000)[0]
        for tf in TFS:
            tb, tbox = truth_at(c[tf], T, SEC[tf] * 1000)
            if tb is None or tbox is None:
                continue
            # lower data must cover the whole forming bar (else it is a coverage artefact, not a rule error)
            if tf != '15m' and (c[src[tf]][0][0] >= tb[0] or h1 is None or m15[0][0] >= h1[0]):
                continue
            ser = full.get(tf) or []
            if not ser:
                continue
            sbox = box(ser)
            o = out[tf]
            o['n'] += 1
            o['open'] += eq(ser[-1][1], tb[1])
            ok = box_eq(sbox, tbox)
            o['box'] += ok
            o['hl'] += box_eq(sbox, tbox, 2)
            if not ok and len(o['ex']) < 4:
                o['ex'].append({'T': utc(T), 'sim_last': ser[-1], 'broker_bar': tb, 'sim_box': sbox, 'true_box': tbox})
    return out


def boundary_lag(c):
    """(a) T = boundary + 30 s: no M1 of the new 15m bar has closed yet (production timer fires at :20 s and
    processes symbols for ~90 s, so at every :00/:15/:30/:45 run the early symbols are in this state).
    (b) T = boundary + 90 s with one closed M1, but the API has not yet returned the higher bar that just
    closed (publication latency; need() then retries next run, 5 min later)."""
    out = {'a': {tf: [0, 0, 0] for tf in TFS}, 'b': {tf: [0, 0, 0] for tf in TFS}}
    m15 = c['15m']
    for i in range(5, len(m15)):
        bnd = m15[i][0]
        if m15[i][0] != m15[i - 1][0] + 900_000:   # skip session opens after gaps
            continue
        for mode, T, m1 in (('a', bnd + 30_000, []),
                            ('b', bnd + 90_000, [m15[i - 1], [bnd, m15[i][1], m15[i][1], m15[i][1], m15[i][1]]])):
            drop = TFS if mode == 'b' else None
            full = replay(c, T, m1, drop)
            for tf in TFS:
                tb = next((b for b in c[tf] if b[0] == bnd), None)
                if tb is None:          # only TFs whose broker candle opens exactly at this boundary
                    continue
                idx = c[tf].index(tb)
                if idx < N - 1:
                    continue
                tbox = box(c[tf][:idx + 1])   # what the chart shows: 72 closed + the new bar's open
                ser = full.get(tf) or []
                if tf in ('4h', '1d', '1w') and c['1h'][0][0] >= tb[0] - SEC[tf] * 1000:
                    continue
                out[mode][tf][0] += 1
                out[mode][tf][1] += box_eq(box(ser), tbox)
                out[mode][tf][2] += box_eq(box(ser), tbox, 2)
    return out


# ---------- proposed fixes (mirrors the diffs in FUSION_VERIFY.md; validated below, NOT applied) ----------
def forming_proposed(lower, last_closed, sec):
    """Aggregate the lower-TF rows (closed + forming) that belong to the bar after last_closed."""
    if not last_closed:
        return None
    step = sec * 1000
    # DST: Fusion's week opens Sun 22:00 UTC in winter and 21:00 in summer, so the first week after the
    # spring switch starts 1h BEFORE last_closed + 7d. No D1 row exists Fri 22:00..Sun 21:00, so 3h slack is safe.
    slack = 3 * 3600 * 1000 if sec >= 604800 else 0
    cut = last_closed[0] + step - slack
    rows = [r for r in lower if r[0] >= cut]
    if not rows:
        return None
    # label on the broker grid, not the first lower row (D1/H4 that starts with the 23:00 H1 after the gold
    # break is labelled 22:00 by the broker). Weekly: step back whole days to the week open (holiday Mondays).
    if sec >= 604800:
        label = rows[0][0] - (rows[0][0] - cut) // 86400000 * 86400000
    else:
        label = cut + (rows[0][0] - cut) // step * step
    return [label, rows[0][1], max(r[2] for r in rows), min(r[3] for r in rows), rows[-1][4]]


def missing_closed(closed, lower, sec, now_ms):
    """True when the API has not yet served a higher bar that already ended and had trades (publication lag);
    forming() would then merge two candles. Proposed: refetch (up to 3x, 2 s apart) while this holds.
    A lower row r after the last closed bar whose r.t + sec <= now can only sit in a bar that has ended."""
    if not closed:
        return False
    a, step = closed[-1][0] + sec * 1000, sec * 1000
    return any(r[0] >= a and r[0] + step <= now_ms for r in lower)


def settle_wait(now_s):
    """Seconds to wait so the first M1 of a just-opened 15m candle has closed (every higher TF candle opens
    on a 15m boundary). Proposed: called before each symbol in main()."""
    d = now_s % 900
    return 0 if d >= 75 else 75 - d


def check_missing_closed(c):
    """false positives at normal instants (end of each 15m bar, open+30 s, weekend opens) and hits in the lag case."""
    src = {'15m': '1m', '1h': '15m', '4h': '1h', '1d': '1h', '1w': '1d'}
    fp = tot = hit = lag = 0
    m15 = c['15m']
    for i in range(1, len(m15)):
        for T, drop in ((m15[i][0] + 900_000 - 1, False), (m15[i][0] + 30_000, False), (m15[i][0] + 90_000, True)):
            cT = {tf: closed_at(c[tf], SEC[tf] * 1000, T) for tf in TFS}
            cT['1m'] = [m15[i - 1]] if drop else []
            for tf in TFS[1:]:
                cl = cT[tf]
                if drop:
                    if not cl or cl[-1][0] + SEC[tf] * 1000 != m15[i][0]:
                        continue          # only TFs whose candle just closed at this boundary
                    cl = cl[:-1]
                    lag += 1
                    hit += missing_closed(cl, cT[src[tf]], SEC[tf], T)
                else:
                    tot += 1
                    fp += missing_closed(cl, cT[src[tf]], SEC[tf], T)
    return fp, tot, hit, lag


# ---------- Part 2: summary checks ----------
def check_summary(path, now_ms):
    d = json.load(open(path))
    fails, notes = [], []
    asof = d.get('asOf', 0)
    age = (now_ms - asof) / 60000
    det_dir = os.path.dirname(path)
    syms = d.get('symbols', [])
    lag = {tf: [] for tf in TFS}
    ncheck = [0]
    for s in syms:
        sym, bars, sa = s['sym'], s.get('bars', {}), s.get('asOf', asof)
        prob = []
        for tf in TFS:
            v = bars.get(tf) or []
            if len(v) < N:
                prob.append('%s only %d bars' % (tf, len(v)))
            ts = [r[0] for r in v]
            if any(b <= a for a, b in zip(ts, ts[1:])):
                prob.append('%s timestamps not strictly increasing' % tf)
            if len(set(map(tuple, v))) != len(v):
                prob.append('%s duplicate rows' % tf)
            if v and v[-1][0] > sa:
                prob.append('%s last row in the future (%s > asOf %s)' % (tf, utc(v[-1][0]), utc(sa)))
            if v and v[-1][0] > now_ms:
                prob.append('%s last row after now' % tf)
            bad = [r for r in v if not (r[2] >= max(r[1], r[4]) - 1e-12 and r[3] <= min(r[1], r[4]) + 1e-12)]
            if bad:
                prob.append('%s %d rows with H<max(O,C) or L>min(O,C), e.g. %s %s' % (tf, len(bad), utc(bad[0][0]), bad[0][1:]))
        m15 = bars.get('15m') or []
        if m15 and not eq(s.get('price', 0), m15[-1][4]):
            prob.append('price %s != 15m last close %s' % (s.get('price'), m15[-1][4]))
        if sa - asof > 0 or asof - sa > 15 * 60000:
            prob.append('symbol asOf %s vs file asOf %s' % (utc(sa), utc(asof)))
        # stale "current" row: TF's last row ended before the 15m current row started (market is trading)
        if m15:
            t15 = m15[-1][0]
            if sa - (t15 + 900_000) >= 0 and sa - (t15 + 900_000) < 5 * 60000:
                lag['15m'].append(sym)
            for tf in TFS[1:]:
                v = bars.get(tf) or []
                if v and t15 >= v[-1][0] + SEC[tf] * 1000:
                    lag[tf].append(sym)
        # internal cascade consistency: recompute forming 1h/4h/1d/1w from the summary's own closed rows
        cl = {tf: (bars.get(tf) or []) for tf in TFS}
        for tf, src in (('1h', '15m'), ('4h', '1h'), ('1d', '1h'), ('1w', '1d')):
            v = cl[tf]
            if len(v) < 2:
                continue
            # whether the last row is forming or (market closed) the last broker bar, it must equal the
            # aggregate of the published lower-TF rows after the previous bar
            f = forming(cl[src], v[-2], SEC[tf])
            ncheck[0] += 1
            if f and not all(eq(a, b) for a, b in zip(f[1:5], v[-1][1:5])):
                prob.append('%s last row %s != aggregate of published %s rows %s' % (tf, v[-1], src, f))
        # summary vs detail file (summary must be last 73 rows of <SYM>.json)
        dp = os.path.join(det_dir, sym + '.json')
        if os.path.exists(dp):
            dd = json.load(open(dp))
            for tf in TFS:
                dv = (dd.get('bars') or {}).get(tf) or []
                if dv[-N:] != (bars.get(tf) or []) and dd.get('asOf') == sa:
                    prob.append('%s summary != last 73 of %s.json' % (tf, sym))
                if len(dv) < N:
                    prob.append('%s detail file only %d bars' % (tf, len(dv)))
        if prob:
            fails.append((sym, prob))
    return {'path': path, 'asOf': utc(asof), 'age_min': round(age, 1), 'n_symbols': len(syms), 'cascade_checks': ncheck[0],
            'fails': fails, 'lag': {tf: v for tf, v in lag.items() if v}}


def lag_impact(old_path, new_path):
    """For symbols whose 15m current row in OLD had already ended (LAG), rebuild the box the chart showed at that
    moment from NEW (the next snapshot holds the new candle's open) and compare H/L/open."""
    a, b = json.load(open(old_path)), json.load(open(new_path))
    nb = {s['sym']: s for s in b['symbols']}
    out = []
    for s in a['symbols']:
        v = s['bars'].get('15m') or []
        if not v or not (0 <= s['asOf'] - (v[-1][0] + 900_000) < 5 * 60000) or s['sym'] not in nb:
            continue
        nxt = next((r for r in nb[s['sym']]['bars'].get('15m') or [] if r[0] == v[-1][0] + 900_000), None)
        if nxt is None:
            continue   # no trade in the new candle yet even in NEW (thin market) -> cannot judge
        pub, tru = box(v), box(v + [nxt])
        out.append((s['sym'], box_eq(pub, tru), box_eq(pub, tru, 2), pub, tru))
    return out


def main():
    now_ms = int(time.time() * 1000)
    syms_all = sorted(os.path.basename(p)[:-5] for p in glob.glob(os.path.join(CACHE, '*.json')))
    focus = [s for s in FOCUS if s in syms_all]
    result = {'generated': utc(now_ms), 'focus': focus, 'pairs': {}, 'all': {}, 'cascade': {}, 'lag': {}, 'summary': []}

    print('=== fusion_check.py  now %s UTC  (%d cached symbols; focus %s)' % (utc(now_ms), len(syms_all), ' '.join(focus)))
    print('production functions loaded from %s via ast: %s' % (SRC, ', '.join(k for k in ('forming', 'with_forming', 'need') if k in P)))
    c0 = load_cache(focus[0])
    print('time unit check: %s 1m last t=%d → %s UTC (ms)' % (focus[0], c0['1m'][-1][0], utc(c0['1m'][-1][0])))
    print('\n--- Part 1: forming() backtest on closed bars (focus symbols) ---')
    print('%-7s %-9s %5s %8s %8s %8s  %s' % ('sym', 'pair', 'N', 'open%', 'OHLC%', 'label%', 'lower coverage'))
    for sym in focus:
        c = load_cache(sym)
        for lo, hi in PAIRS:
            r = backtest_pair(c, lo, hi)
            key = '%s %s>%s' % (sym, lo, hi)
            result['pairs'][key] = r
            n = r['n'] or 1
            cov = '%s .. %s (%d rows)' % r['cover'] if r['cover'] else '-'
            print('%-7s %-9s %5d %7.1f%% %7.1f%% %7.1f%%  %s' % (sym, lo + '>' + hi, r['n'], 100 * r['open'] / n,
                                                               100 * r['ohlc'] / n, 100 * r['label'] / n, cov))
    print('\nMismatches (focus symbols):')
    anym = False
    for key, r in result['pairs'].items():
        for m in r['mism'][:6]:
            anym = True
            print('  %-20s bar %s  open_ok=%s  %s\n      sim=%s broker=%s' % (key, m['t'], m.get('open_ok'), m['why'], m['sim'], m['broker']))
        if len(r['mism']) > 6:
            print('  %-20s ... %d more' % (key, len(r['mism']) - 6))
    if not anym:
        print('  none')
    print('\nLabel differences (forming label = first lower row, broker label = session/grid start), first 3 per pair:')
    for key, r in result['pairs'].items():
        if r['label_mism']:
            print('  %-20s %d x, e.g. %s' % (key, len(r['label_mism']),
                                             '; '.join('broker %s / rule %s' % x for x in r['label_mism'][:3])))

    print('\n--- Part 1 (all %d cached symbols, aggregate) ---' % len(syms_all))
    agg = {p: [0, 0, 0, 0] for p in PAIRS}
    worst = {p: [] for p in PAIRS}
    for sym in syms_all:
        c = load_cache(sym)
        for p in PAIRS:
            r = backtest_pair(c, *p)
            a = agg[p]
            a[0] += r['n']; a[1] += r['open']; a[2] += r['ohlc']; a[3] += r['label']
            for m in r['mism']:
                worst[p].append((sym, m['t'], m.get('open_ok'), m['why']))
    for p in PAIRS:
        a = agg[p]
        n = a[0] or 1
        print('  %-8s N=%6d  open %.2f%%  OHLC %.2f%%  label %.2f%%  mismatches %d' % (
            p[0] + '>' + p[1], a[0], 100 * a[1] / n, 100 * a[2] / n, 100 * a[3] / n, len(worst[p])))
        kinds = {}
        for w in worst[p]:
            k = w[3].split(' from ')[0].split('(')[0].strip()
            kinds.setdefault(k, []).append(w)
        for k, ws in sorted(kinds.items(), key=lambda kv: -len(kv[1])):
            print('      %4d x %s   e.g. %s' % (len(ws), k, ', '.join('%s %s' % (w[0], w[1]) for w in ws[:4])))
        result['all']['%s>%s' % p] = {'n': a[0], 'open': a[1], 'ohlc': a[2], 'label': a[3], 'mism': worst[p][:200]}

    print('\n--- Part 1b: end-to-end cascade replay (with_forming at the end of every 15m bar in coverage) ---')
    print('    box = gann.js (H,L of 72 closed + forming open) vs broker truth; 1m→15m fed as exact')
    tot = {tf: [0, 0, 0, 0] for tf in TFS}
    for sym in focus:
        c = load_cache(sym)
        r = cascade(c)
        result['cascade'][sym] = r
        line = []
        for tf in TFS:
            o = r[tf]
            tot[tf][0] += o['n']; tot[tf][1] += o['open']; tot[tf][2] += o['box']; tot[tf][3] += o['hl']
            line.append('%s %d/%d' % (tf, o['box'], o['n']))
        print('  %-7s box ok: %s' % (sym, '  '.join(line)))
        for tf in TFS:
            for e in r[tf]['ex'][:2]:
                print('      %s @ %s sim_last=%s broker=%s sim_box=%s true_box=%s' % (
                    tf, e['T'], e['sim_last'], e['broker_bar'], e['sim_box'], e['true_box']))
    print('  TOTAL  ' + '  '.join('%s open %d/%d box(H,L,open) %d/%d H,L %d/%d' % (tf, t[1], t[0], t[2], t[0], t[3], t[0])
                                  for tf, t in tot.items()))
    result['cascade_total'] = tot

    print('\n--- Part 1c: boundary replays (focus symbols; TFs whose candle opens at that boundary) ---')
    la = {m: {tf: [0, 0, 0] for tf in TFS} for m in 'ab'}
    for sym in focus:
        r = boundary_lag(load_cache(sym))
        for m in 'ab':
            for tf in TFS:
                for j in range(3):
                    la[m][tf][j] += r[m][tf][j]
    result['lag'] = la
    for m, txt in (('a', 'T=open+30s, no closed M1 of the new bar yet'), ('b', 'T=open+90s, just-closed bar not yet served by API')):
        print('  (%s) %s' % (m, txt))
        print('      ' + '  '.join('%s: box %d/%d, H&L %d/%d' % (tf, v[1], v[0], v[2], v[0]) for tf, v in la[m].items() if v[0]))

    print('\n--- Part 1d: PROPOSED forming() (weekly DST slack + broker-grid label), all %d symbols ---' % len(syms_all))
    aggp = {p: [0, 0, 0, 0] for p in PAIRS}
    badp = {p: [] for p in PAIRS}
    fp = tot = hit = lag = 0
    for sym in syms_all:
        c = load_cache(sym)
        for p in PAIRS:
            r = backtest_pair(c, *p, fn=forming_proposed)
            a = aggp[p]
            a[0] += r['n']; a[1] += r['open']; a[2] += r['ohlc']; a[3] += r['label']
            badp[p] += [(sym, m['t'], m['why']) for m in r['mism']] + [(sym, x[0], 'label ' + x[1]) for x in r['label_mism']]
        if sym in focus:
            x = check_missing_closed(c)
            fp += x[0]; tot += x[1]; hit += x[2]; lag += x[3]
    for p in PAIRS:
        a = aggp[p]
        n = a[0] or 1
        print('  %-8s N=%6d  open %.2f%%  OHLC %.2f%%  label %.2f%%  %s' % (
            p[0] + '>' + p[1], a[0], 100 * a[1] / n, 100 * a[2] / n, 100 * a[3] / n,
            ('e.g. ' + '; '.join('%s %s %s' % b for b in badp[p][:3])) if badp[p] else ''))
    print('  missing_closed(): false positives %d/%d normal instants; detects %d/%d lag cases (focus symbols)' % (fp, tot, hit, lag))
    print('  settle_wait(): open+0s -> %ds, open+30s -> %ds, open+75s -> %ds, open+600s -> %ds' % tuple(
        round(settle_wait(1796684400 + d)) for d in (0, 30, 75, 600)))
    result['proposed'] = {'%s>%s' % p: aggp[p] for p in PAIRS}
    result['missing_closed'] = {'fp': fp, 'normal': tot, 'hit': hit, 'lag': lag}

    print('\n--- Part 2: summary.json sanity ---')
    paths = [p for p in (os.path.join(SRV, 'out', 'fusion', 'summary.json'),
                         os.path.join(SRV, 'data-repo', 'fusion', 'summary.json')) if os.path.exists(p)] + sys.argv[1:]
    for p in paths:
        r = check_summary(p, now_ms)
        result['summary'].append(r)
        print('  %s\n    asOf %s UTC (age %.1f min, %s), %d symbols, %d failing (%d forming-vs-lower cascade checks)' % (
            p, r['asOf'], r['age_min'], 'fresh' if r['age_min'] <= 15 else 'STALE', r['n_symbols'], len(r['fails']),
            r['cascade_checks']))
        for sym, prob in r['fails']:
            print('    FAIL %-8s %s' % (sym, ' | '.join(prob)))
        for tf, v in r['lag'].items():
            print('    LAG  %-3s current row already ended while market trades (%d): %s' % (tf, len(v), ' '.join(v)))
    snaps = sorted(paths, key=lambda q: json.load(open(q)).get('asOf', 0))
    for i in range(len(snaps) - 1):
        imp = lag_impact(snaps[i], snaps[-1])
        if imp:
            bad = [x for x in imp if not x[2]]
            print('  LAG impact, 15m: %s judged with %s: %d symbols showed the previous candle; box wrong %d/%d, '
                  'H/L (pos/zone) wrong %d/%d%s' % (os.path.basename(os.path.dirname(snaps[i])) + '/' + os.path.basename(snaps[i]),
                  os.path.basename(snaps[-1]), len(imp), sum(not x[1] for x in imp), len(imp), len(bad), len(imp),
                  (': ' + ', '.join('%s H/L %s/%s vs %s/%s' % (x[0], x[3][0], x[3][1], x[4][0], x[4][1]) for x in bad[:6])) if bad else ''))
            result.setdefault('lag_impact', []).append({'old': snaps[i], 'new': snaps[-1], 'rows': imp})
    rp = os.path.join(os.environ.get('TMPDIR', '/tmp'), 'fusion_check_result.json')
    json.dump(result, open(rp, 'w'), indent=1, default=str)
    print('\nwrote ' + rp)


if __name__ == '__main__':
    main()
