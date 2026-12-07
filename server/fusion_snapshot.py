#!/home/hermes/.hermes/hermes-agent/venv/bin/python
"""Fusion cTrader → Gann Board snapshot (read-only trendbars, ProtoOAGetTrendbarsReq 2137).

Writes OUT/fusion/summary.json  {asOf, symbols:[{sym, group, digits, price, asOf, bars:{tf:[[t_ms,o,h,l,c],...last 73]}}]}
       OUT/fusion/<SYM>.json    {sym, asOf, bars:{tf: last 300 bars}}   (detail charts)
Incremental: every run refetches 15m (+ the forming bar's price); 1h/4h/1d/1w only when their candle rolled
over (or not cached). Bars are the broker's (Fusion bid) — identical to what the owner's cTrader chart shows.

  fusion_snapshot.py [--out DIR] [--only XAUUSD,EURUSD]
"""
import asyncio, json, os, sys, time
sys.path.insert(0, os.path.expanduser('~/mt5'))
import ctrader as ct
import websockets

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = sys.argv[sys.argv.index('--out') + 1] if '--out' in sys.argv else os.path.join(HERE, 'out')
CACHE = os.path.join(HERE, 'cache')
KEEP = 300
PERIOD = {'1m': (1, 60), '15m': (7, 900), '1h': (9, 3600), '4h': (10, 14400), '1d': (12, 86400), '1w': (13, 604800)}

GROUPS = [
    ('Metals', 'XAUUSD XAGUSD XPTUSD XPDUSD XCUUSD XAUEUR XAGEUR XAUAUD XALUSD XNIUSD XPBUSD XZNUSD'),
    ('FX', 'EURUSD GBPUSD USDJPY USDCHF AUDUSD NZDUSD USDCAD USDTRY EURTRY GBPTRY TRYJPY '
           'EURGBP EURJPY EURCHF EURAUD EURCAD EURNZD GBPJPY GBPCHF GBPAUD GBPCAD GBPNZD '
           'AUDJPY AUDCHF AUDCAD AUDNZD NZDJPY NZDCHF NZDCAD CADJPY CADCHF CHFJPY '
           'USDCNH USDMXN USDZAR USDSEK USDNOK USDDKK USDPLN USDHUF USDCZK USDSGD USDHKD USDTHB USDILS '
           'USDINR USDIDR USDKRW USDBRL EURMXN EURZAR EURSEK EURNOK EURPLN EURHUF EURCZK EURSGD EURDKK EURILS '
           'GBPZAR GBPMXN GBPSEK GBPNOK GBPPLN GBPSGD ZARJPY MXNJPY SGDJPY NOKJPY SEKJPY NOKSEK'),
    ('Indices', 'USDX NAS100 US500 US30 US2000 GER40 UK100 FRA40 EUSTX50 E35 NETH25 JPN225 HK50 CHINAH AUS200 CA60'),
    ('Energy', 'XTIUSD XBRUSD XNGUSD'),
    ('Agri', 'WHEAT CORN SOYBEAN SUGAR SUGARRAW COTTON USCOCOA UKCOCOA COFARA COFROB OJ'),
]


async def req(c, pt, body):
    for k in range(6):
        try:
            return await c.req(pt, body)
        except SystemExit as e:  # ctrader.C raises SystemExit on API errors
            s = str(e)
            if 'REQUEST_FREQUENCY' in s or 'rate' in s.lower() or 'BLOCKED' in s:
                await asyncio.sleep(1 + 2 * k); continue
            raise RuntimeError(s)
    raise RuntimeError('rate limited')


async def bars(c, aid, sid, tf, now):
    pe, sec = PERIOD[tf]
    span = {'1m': 4 * 3600, '15m': 10 * 86400, '1h': 30 * 86400, '4h': 120 * 86400, '1d': 600 * 86400, '1w': 5 * 365 * 86400}[tf]
    p = await req(c, 2137, {'ctidTraderAccountId': aid, 'fromTimestamp': (now - span) * 1000,
                            'toTimestamp': (now + sec) * 1000, 'period': pe, 'symbolId': sid})
    out = []
    for b in p.get('trendbar', []):
        lo = b.get('low', 0)
        out.append([b['utcTimestampInMinutes'] * 60000, (lo + b.get('deltaOpen', 0)) / 1e5,
                    (lo + b.get('deltaHigh', 0)) / 1e5, lo / 1e5, (lo + b.get('deltaClose', 0)) / 1e5])
    out.sort()
    return out[-KEEP:]


def need(tf, cached, now):
    """cTrader trendbars return CLOSED bars only. Refetch when another bar should have closed since."""
    if not cached:
        return True
    sec = PERIOD[tf][1]
    return now * 1000 >= cached[-1][0] + 2 * sec * 1000


def forming(lower, last_closed, sec):
    """Aggregate the lower-TF rows (closed + forming) that belong to the bar after last_closed."""
    if not last_closed:
        return None
    rows = [r for r in lower if r[0] >= last_closed[0] + sec * 1000]
    if not rows:
        return None
    return [rows[0][0], rows[0][1], max(r[2] for r in rows), min(r[3] for r in rows), rows[-1][4]]


def with_forming(cache):
    """closed bars + synthetic forming bar per TF, cascading M1 → 15m → 1h → 4h/1d → 1w.
    When the market is closed there is no forming bar and the last closed bar acts as current (= chart view)."""
    out, low = {}, cache.get('1m') or []
    for tf, src in (('15m', None), ('1h', '15m'), ('4h', '1h'), ('1d', '1h'), ('1w', '1d')):
        closed = cache.get(tf) or []
        lower = low if src is None else out.get(src, [])
        f = forming(lower, closed[-1] if closed else None, PERIOD[tf][1])
        out[tf] = closed + [f] if f else list(closed)
    return out


async def main():
    os.makedirs(os.path.join(OUT, 'fusion'), exist_ok=True)
    os.makedirs(CACHE, exist_ok=True)
    only = set(sys.argv[sys.argv.index('--only') + 1].split(',')) if '--only' in sys.argv else None
    at = ct.token()
    t0 = time.time()
    async with websockets.connect(ct.HOST, max_size=2 ** 25) as ws:
        c = ct.C(ws)
        await req(c, 2100, {'clientId': ct.E['CTRADER_CLIENT_ID'], 'clientSecret': ct.E['CTRADER_CLIENT_SECRET']})
        accs = (await req(c, 2149, {'accessToken': at})).get('ctidTraderAccount', [])
        login = int(ct.E.get('CTRADER_ACCOUNT_LOGIN', 0))
        aid = next((a for a in accs if int(a.get('traderLogin', 0)) == login), accs[0])['ctidTraderAccountId']
        await req(c, 2102, {'ctidTraderAccountId': aid, 'accessToken': at})
        syms = (await req(c, 2114, {'ctidTraderAccountId': aid})).get('symbol', [])
        byname = {s.get('symbolName', '').upper(): s['symbolId'] for s in syms}
        todo = [(g, s) for g, names in GROUPS for s in names.split() if s in byname and (not only or s in only)]
        det = (await req(c, 2116, {'ctidTraderAccountId': aid, 'symbolId': [byname[s] for _, s in todo]})).get('symbol', [])
        digits = {d['symbolId']: d.get('digits', 5) for d in det}
        summary = []
        for g, s in todo:
            sid = byname[s]
            fn = os.path.join(CACHE, s + '.json')
            cache = json.load(open(fn)) if os.path.exists(fn) else {}
            now = int(time.time())
            for tf in PERIOD:
                if tf == '1m' or need(tf, cache.get(tf), now):
                    try:
                        cache[tf] = await bars(c, aid, sid, tf, now)
                    except Exception as e:
                        print('ERR', s, tf, e, file=sys.stderr)
                    await asyncio.sleep(0.22)  # <=5 req/s historical limit
            full = with_forming(cache)
            m15 = full.get('15m') or []
            if len(m15) < 2:
                continue
            price = m15[-1][4]
            json.dump(cache, open(fn, 'w'))
            asof = int(time.time() * 1000)
            dg = digits.get(sid, 5)
            full = {tf: [[r[0]] + [round(x, dg) for x in r[1:5]] for r in v] for tf, v in full.items() if tf != '1m'}
            json.dump({'sym': s, 'group': g, 'asOf': asof, 'digits': digits.get(sid, 5), 'bars': full},
                      open(os.path.join(OUT, 'fusion', s + '.json'), 'w'), separators=(',', ':'))
            summary.append({'sym': s, 'group': g, 'digits': digits.get(sid, 5), 'price': price, 'asOf': asof,
                            'bars': {tf: v[-73:] for tf, v in full.items()}})
    json.dump({'asOf': int(time.time() * 1000), 'source': 'Fusion Markets cTrader (bid)', 'symbols': summary},
              open(os.path.join(OUT, 'fusion', 'summary.json'), 'w'), separators=(',', ':'))
    print(f'{len(summary)} symbols in {time.time() - t0:.0f}s → {OUT}/fusion')


asyncio.run(main())
