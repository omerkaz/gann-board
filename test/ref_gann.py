#!/usr/bin/env python3
"""ref_gann.py — independent reference for the Gann Square-of-144 box (stdlib only).

Written from the Pine source, NOT from js/gann.js:
  ~/markets/pine/mentor_bias_gann_v4.pine, "Gann box" (gN = 73, gLive = false):
      gH  = math.max(ta.highest(high, gN - 1)[1], open)
      gL  = math.min(ta.lowest(low,  gN - 1)[1], open)
      gS  = (gH - gL) / 24
      gL4 = gL + 4 * gS      gU4 = gH - 4 * gS      gM = gL + 12 * gS
  extended (SPEC.md) with L2 = L + 2s, L8 = L + 8s, U8 = H - 8s, U2 = H - 2s.
  The level formulas are evaluated exactly as Pine writes them (L + k*s from the bottom,
  H - k*s from the top), so tiny float differences vs. a fraction-of-range implementation
  are expected and are what parity.mjs measures.

Pine semantics reproduced:
  * The box is evaluated on the CURRENT (forming) bar: its open + the 72 bars before it.
    The forming bar's own high/low are excluded (non-repainting, frozen at bar open).
  * ta.highest(high, 72)[1] is `na` until 72 completed bars exist -> no box (None).
  * H == L  -> gS = 0; Pine draws a degenerate box (all levels equal). pos is undefined,
    so we report box with degenerate=true, pos=None, zone=None.

Zones (SPEC.md): idx 0 = price < L, 1 = [L, L2), 2 = [L2, L4), 3 = [L4, L8), 4 = [L8, MID),
  5 = [MID, U8), 6 = [U8, U4), 7 = [U4, U2), 8 = [U2, H], 9 = price > H.
  Classification here is done by comparing PRICE against the level PRICES (not via pos),
  which is deliberately a different method from js/gann.js.

Usage:
  python3 test/ref_gann.py                               # BTCUSDT 1h live
  python3 test/ref_gann.py --symbol ETHUSDT --interval 4h
  python3 test/ref_gann.py --file klines.json [--price P]  # file = raw Binance klines array
  python3 test/ref_gann.py --file batch.json              # file = {"cases":[{id, klines, prices:[..]}]}
"""
import argparse
import json
import sys
import urllib.request
from fractions import Fraction

GN = 73                     # 144/2 + 1
LOOKBACK = GN - 1           # bars before the forming one
LEVEL_KEYS = ["L", "L2", "L4", "L8", "MID", "U8", "U4", "U2", "H"]
ZONE_KEYS = ["<L", "L-L2", "L2-L4", "L4-L8", "L8-MID", "MID-U8", "U8-U4", "U4-U2", "U2-H", ">H"]
HOSTS = ["https://data-api.binance.vision", "https://api.binance.com"]


def fetch_klines(symbol, interval, limit=GN):
    last_err = None
    for host in HOSTS:
        url = f"{host}/api/v3/klines?symbol={symbol}&interval={interval}&limit={limit}"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "gann-board-verify/1.0"})
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.loads(r.read().decode())
        except Exception as e:  # try the next host
            last_err = e
    raise RuntimeError(f"klines fetch failed: {last_err}")


def gann_box(klines):
    """klines: Binance rows [openTime, open, high, low, close, ...], oldest -> newest,
    last row = forming bar. Returns dict or None (not enough history)."""
    if klines is None or len(klines) < GN:
        return None
    cur = klines[-1]                         # forming bar (bar 0 in Pine terms)
    prev = klines[-1 - LOOKBACK:-1]          # bars [1] .. [72]
    assert len(prev) == LOOKBACK
    o = float(cur[1])
    highest_prev = max(float(r[2]) for r in prev)   # ta.highest(high, 72)[1]
    lowest_prev = min(float(r[3]) for r in prev)    # ta.lowest(low, 72)[1]
    H = max(highest_prev, o)
    L = min(lowest_prev, o)
    s = (H - L) / 24
    levels = {
        "L": L,
        "L2": L + 2 * s,
        "L4": L + 4 * s,
        "L8": L + 8 * s,
        "MID": L + 12 * s,
        "U8": H - 8 * s,
        "U4": H - 4 * s,
        "U2": H - 2 * s,
        "H": H,
    }
    # Exact rational box from the decimal strings (oracle for boundary questions).
    oF = Fraction(str(cur[1]))
    HF = max(max(Fraction(str(r[2])) for r in prev), oF)
    LF = min(min(Fraction(str(r[3])) for r in prev), oF)
    sF = (HF - LF) / 24
    exact = {"L": LF, "L2": LF + 2 * sF, "L4": LF + 4 * sF, "L8": LF + 8 * sF, "MID": LF + 12 * sF,
             "U8": HF - 8 * sF, "U4": HF - 4 * sF, "U2": HF - 2 * sF, "H": HF}
    # levels that are exactly on Binance's 1e-8 price grid -> a real trade can print exactly there
    grid = {k: float(v) for k, v in exact.items() if (v * 10 ** 8).denominator == 1}
    return {
        "H": H, "L": L, "s": s, "levels": levels,
        "openTime": int(cur[0]), "open": o, "close": float(cur[4]),
        "degenerate": not (H > L),
        "gridLevels": grid,
        "_exact": exact,
    }


def zone_exact(box, price):
    """Zone with exact rational arithmetic; the price is taken as its shortest decimal repr
    (== the Binance decimal string for real prices)."""
    e = box["_exact"]
    p = Fraction(repr(float(price)))
    if p < e["L"]:
        return 0
    if p > e["H"]:
        return 9
    z = 1
    for i, k in enumerate(LEVEL_KEYS[1:-1], start=2):
        if p >= e[k]:
            z = i
    return z


def zone_of(box, price):
    """Price-vs-level-price classification per SPEC boundaries."""
    lv = box["levels"]
    if price < lv["L"]:
        return 0
    if price > lv["H"]:
        return 9
    # inside [L, H]: the highest level in L..U2 that price has reached
    z = 1
    for i, k in enumerate(LEVEL_KEYS[1:-1], start=2):   # L2 -> 2, L4 -> 3, ..., U2 -> 8
        if price >= lv[k]:
            z = i
    return z


def locate(box, price):
    if box is None or price is None or not (price > 0):
        return None
    if box["degenerate"]:
        return {"price": price, "pos": None, "zone": None, "zoneKey": None,
                "aboveMid": None, "nearest": None, "nearestDistPct": None}
    pos = (price - box["L"]) / (box["H"] - box["L"])
    z = zone_of(box, price)
    best_k, best_d = None, None
    for k in LEVEL_KEYS:
        d = abs(price - box["levels"][k])
        if best_d is None or d < best_d:
            best_k, best_d = k, d
    return {
        "price": price, "pos": pos, "zone": z, "zoneKey": ZONE_KEYS[z],
        "zoneExact": zone_exact(box, price),
        "aboveMid": price > box["levels"]["MID"],
        "nearest": best_k,
        "nearestDistPct": (price - box["levels"][best_k]) / price * 100,
    }


def public(box):
    return None if box is None else {k: v for k, v in box.items() if not k.startswith("_")}


def run_case(klines, prices):
    box = gann_box(klines)
    return {"box": public(box), "results": [locate(box, p) for p in prices]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--symbol", default="BTCUSDT")
    ap.add_argument("--interval", default="1h")
    ap.add_argument("--file", help="raw klines JSON array, or batch {cases:[...]}")
    ap.add_argument("--price", type=float, help="price to locate (default: forming bar close)")
    a = ap.parse_args()

    if a.file:
        with open(a.file) as f:
            data = json.load(f)
        if isinstance(data, dict) and "cases" in data:
            out = []
            for c in data["cases"]:
                r = run_case(c["klines"], c.get("prices", []))
                r["id"] = c.get("id")
                out.append(r)
            json.dump({"cases": out}, sys.stdout)
            return
        klines = data
        src = a.file
    else:
        klines = fetch_klines(a.symbol, a.interval)
        src = f"{a.symbol} {a.interval}"
    box = gann_box(klines)
    price = a.price if a.price is not None else (float(klines[-1][4]) if klines else None)
    print(json.dumps({"source": src, "bars": len(klines), "box": public(box),
                      "locate": locate(box, price)}, indent=2))


if __name__ == "__main__":
    main()
