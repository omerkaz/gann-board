# Gann Board: data sources and Supabase backend (research)

Status: research only, nothing has been signed up for, purchased or connected. All sources were checked on **2026-12-08**. Numbers in brackets point to the Sources list at the end. Where a figure is my own arithmetic or engineering judgement it says so; where I could not confirm something it says "not confirmed".

---

## 0. Decision summary

| Question | Recommendation |
|---|---|
| Broker data (metals/FX/indices/energy/agri) | **Primary: the owner's own Fusion cTrader feed** over the Open API, as one always-on connection subscribed to spots plus live M1 trendbars for all ~113 symbols. **Fallback: OANDA v20 practice-account price stream** (free; FX, metals and CFDs). It gives approximate boxes only, because another broker's highs and lows differ. |
| Crypto | **Keep Binance.** Move the box computation server-side: one Binance WS connection carrying 520 `kline_1m` streams, with every TF aggregated from 1m. Browsers keep getting live crypto prices straight from Binance through the single `!miniTicker@arr` stream. |
| Where the ingester runs | **The netcup server, as a systemd service** (one Python asyncio process). Supabase Edge Functions and pg_cron cannot hold a persistent socket. |
| Supabase role | Postgres holds `instruments`, `boxes_current`, broker `bars` (with retention) and `prices_snapshot`. Realtime **Broadcast** (sent through the REST API) carries one batched message per second for broker prices and one batched message per minute for box rollovers. **Do not use Postgres Changes for ticks.** |
| Plan | **Free** works if the site is login-gated or low-traffic and price broadcasts only go out while someone is watching. **Pro ($25/mo)** once there are several regular viewers. Beyond ~50 concurrent viewers, move the 1 s fan-out to a small WS server on netcup. |

---

## 1. Constraints taken from the repo

- The box needs, per (symbol, TF), the H/L of the previous 72 closed bars plus the current bar's open. The live price then gives `pos` (SPEC.md, `js/gann.js`).
- The broker data path today is `server/fusion_snapshot.py`: every 5 minutes it pulls closed trendbars (`ProtoOAGetTrendbarsReq` 2137) at ~0.22 s spacing, rebuilds forming bars from M1, then force-pushes JSON to a `data` branch. Because the API returns closed bars only, the 1m/3m/5m boxes and second-level prices are out of reach, and the script needs a 75 s settle wait after each 15m boundary.
- Target TFs: 1m, 3m, 5m, 15m, 1h, 4h, 1d, 1w, 1M. That is 630 symbols × 9 TFs = **5,670 boxes**.

---

## 2. Broker-grade FX, metals and indices

### 2a. cTrader Open API (Fusion Markets, account 9085008)

What the docs say:
- **Rate limits:** at most **50 requests/s per connection** for non-historical requests and **5 requests/s per connection for historical requests**.[1] Your observed ~5 req/s is the documented historical cap. A rate-limit error with `BLOCKED_PAYLOAD_TYPE` carries `retryAfter` in seconds.[2]
- **Spots:** `ProtoOASubscribeSpotsReq` takes a *repeated* `symbolId`, so one request can subscribe many symbols.[2] The first `ProtoOASpotEvent` carries the latest price even when the market is closed. Events carry `bid`, `ask`, an optional `timestamp`, and a repeated `trendbar` field.[2]
- **Live trendbars:** `ProtoOASubscribeLiveTrendbarReq(period, symbolId)` "requires subscription on the spot events". The live bar then arrives inside `ProtoOASpotEvent.trendbar`.[2][3] Periods include M1, M3, M5, M15, H1, H4, D1, W1 and MN1, so all 9 Gann TFs exist natively.[6] **This is what fixes the 1m/3m/5m problem.** The live bar is the *forming* bar, which gives the current open at the first tick and makes the 75 s settle hack unnecessary.
- **Bars only form when ticks arrive.**[4] Detect M1 rollover from the timestamp of the next spot event, and treat "no tick" as "no bar" (market shut, gold's daily break).
- **Heartbeat:** send one at least every 10 s or the server disconnects you.[4] The API is sometimes down for weekend maintenance.[4]
- **Symbols per connection:** **no documented cap found.** The error enum contains `ALREADY_SUBSCRIBED` and `CONNECTIONS_LIMIT_EXCEEDED` ("Limit of connections is reached for this Open API client") but gives no number.[6] A secondary source says "at most two: one demo, one live" connections per app. I could not confirm this in Spotware's own pages.[7] Practical consequence: **the new ingester should replace the 5-minute batch job** instead of running alongside it.
- **Always-on, read-only use:** the terms say the API "is offered for free" (pricing may change without notice) and require "fair and sensible" use, with access restricted on misuse.[5] They say nothing on persistent connections, symbol counts or **redistribution/public display of prices**.[5] Fusion's own client terms were not checked (open question).
- **Known failure mode:** a forum report describes a spot feed that went silent while the TCP connection stayed up.[45] You need a watchdog that resubscribes or reconnects when no spot arrives for N seconds during market hours.

Budget (my arithmetic from [1]):
- Subscribe: 113 spot subscriptions + 113 M1 live-trendbar subscriptions = 226 non-historical requests, about 5 s at 50/s. Sending one batched spot request instead of 113 cuts this further.
- Bootstrap history: 113 × 9 TFs = 1,017 `GetTrendbars` calls, about **204 s at 5/s**, done once per restart. A local cache (already in `server/cache/`) means only deltas get fetched.
- Ongoing: aggregate the higher TFs from M1 in memory, the same cascade `with_forming()` already uses. Reconcile each just-closed 15m+ bar against `GetTrendbars` at ≤4 req/s, which is 113 calls (~25 s) per 15m boundary. That is well inside budget.
- Spot event rate for 113 symbols: not documented. I estimate hundreds of messages per second at the London/NY overlap, which is trivial for one asyncio process (estimate, not measured).

**Why cTrader is the primary:** these are the bars and quotes the owner's own cTrader charts are drawn from, including Fusion's session times, gold's daily break, the Sunday 22:00 UTC (winter) week open and Fusion's bid. Every alternative below is a different liquidity mix and a different session grid. Its box H/L will **not** match his chart, especially on index CFDs and on 1w/1M bars whose boundaries depend on the broker's server time.

### 2b. Alternatives

Legend: ✔ = confirmed in the cited source, ? = not confirmed, ✘ = not offered.

| Provider | FX majors / crosses / TRY | XAU / XAG | Index CFDs (NAS100, GER40) | Real-time push | Free tier | Paid entry | Public display allowed? | Matches a retail broker feed? |
|---|---|---|---|---|---|---|---|---|
| **cTrader Open API (Fusion)** | ✔ (all 71 pairs already pulled) | ✔ | ✔ (Fusion CFDs) | ✔ spots + live trendbars, Protobuf/JSON over TCP or WS[2][3] | ✔ free[5] | n/a | Not addressed in the terms[5] | **Yes, it is his broker** |
| **OANDA v20 (practice)** | ✔ FX; TRY ? | ✔ "currencies, metals, and CFD's"[9] | ✔ CFDs[9], symbol list by division ? | ✔ HTTP chunked stream, **≤4 prices/s per instrument** (250 ms windows), heartbeat 5 s[8]; **20 active streams per IP**, 120 REST req/s, 2 new conns/s[9] (≤100 req/s recommended on one persistent connection[10]) | ✔ with a practice account (v20 offered in most OANDA divisions[11]) | Live account; OANDA's separate commercial rates API starts at $450/mo[11] | Unclear. Nothing read covers display rights for v20 tokens[11] | Yes, but **OANDA's** retail CFD feed, not Fusion's |
| **MetaApi (MT4/5 cloud)** | depends on the MT account | depends | depends | ✔ socket.io streaming. Streaming uses separate credits: 315,000 per 5 min per account, 2 credits per quote plus 2 per packet[25] | ✘ (pay per hour) | **$0.012 per account-hour (≈$8.76/mo) g2; $0.039 (≈$28.74/mo) g1**[24] | Depends on the broker | Yes, if pointed at a **Fusion MT5** account. Fusion offering MT5: not confirmed here |
| **Massive (ex-Polygon) Currencies** | ✔ FX[15] | ✔ as XAU/USD, XAG/USD[16] | ✘ in Currencies (separate Indices product = index values, not CFDs; ?) | ✔ WebSocket on Starter[15] | EOD only, 5 calls/min[15] | **$49/mo Starter**[15][16] (secondary sources; the site renders prices in JS) | Plans on the pricing page are labelled "Individual use only"[46] | No, aggregated interbank/OTC quotes |
| **Twelve Data** | ✔ forex[13] | ? (commodities listed[13]) | ? (exchange indices, not CFDs) | ✔ WS, full access only from Pro; Pro 610 = up to 1,500 symbols, 3 connections[14] | 8 credits/min, 800/day, WS "trial" only[12] | Pro $99/mo (internal use only)[12]; **Venture $149/mo** for display to the public[13] | Individual plans: data "not shown to anyone outside"; public display needs a business plan; redistribution needs a separate agreement[12][13] | No |
| **Finnhub** | ✔ forex plans[18] | ? | ? | WS on free plan limited to **50 symbols** (US market data row)[17]. Forex WS on free: not confirmed | ✔ personal use[17] | Forex **$49.99/mo** Basic, $129.99/mo Standard, personal use[18] | Personal use[17][18] | No |
| **Tiingo FX** | ? (docs page failed to load) | ? | ? | ? | ✔ Starter $0[19] | $30/mo individual, $50/mo internal commercial[19] | "Internal use… you may not display or share the data"; redistribution priced separately[19] | No |
| **FCS API** | ✔ forex[20] | ? | Indices plan from $39/mo[20] | REST described; WS not confirmed on the pricing page | 500 calls/month, 3 req/min[20] | Forex from $19/mo; all markets $149/mo[20] | ? | No |
| **iTick** | ✔ forex[21] | ✔ precious metals[21] | ✔ "indices"[21] (CFD or cash: ?) | ✔ WS | 1 connection, **3 subscriptions**, personal use[21] | $79/mo Base (200 subs, personal); $159/mo Professional (500 subs, business)[21] | Business use only on Professional[21] | No |
| **Alpaca** | FX *rates* via REST beta endpoints[22] | ✘ | ✘ | Not confirmed for FX | ? | ? | ? | No. Not a fit |
| **TraderMade** | ✔ 64+ pairs[23] | CFD symbols **not included**[23] | Not included (priced on request)[23] | ✔ streaming plan £6,600/yr[23] | Trial | From £149/mo[23] | Public web pages: "Ask us"; third-party display = Enterprise[23] | No |
| **Dukascopy** | ✔ (Dukascopy's own prices) | ✔ | ? | JForex is a Java client library that needs a Dukascopy account[26]; a community bridge exposes REST/WS[27] | Demo account (duration limit not confirmed) | Live account | ? | Its own Swiss ECN/bank feed, not Fusion |
| **FXCM** | ✔ | ✔ | ✔ | REST API with socket.io streaming[44] | Demo (current availability not confirmed) | ? | ? | FXCM's own feed. API status in 2026 not confirmed |

### 2c. Recommendation for broker data

1. **Primary: cTrader Open API, live.** One persistent connection on the netcup server: app auth → account auth → `SubscribeSpots`(113 ids) → `SubscribeLiveTrendbar`(M1 × 113) → bootstrap history → aggregate. Keep **bid**, because the existing snapshot and the owner's charts use the bid (`summary.json` says "Fusion Markets cTrader (bid)"). This is the only option whose boxes will match his cTrader chart bar for bar. It is also free.[5]
2. **Fallback: OANDA v20 practice stream.** It is free, one stream can carry many instruments (20-stream cap per IP[9]), it covers FX, metals and CFDs[9], and it has a candles endpoint for bootstrap.[8] Use it only while cTrader is down, and **label it in the UI** ("OANDA, approximate"), because H/L and session boundaries will differ. If same-broker fidelity during an outage is worth ~$9–29/mo, **MetaApi pointed at a Fusion MT5 demo** is the alternative fallback.[24][25] That assumes Fusion offers MT5 on the same price source, which is not confirmed.
3. Avoid the paid aggregators (Massive, Twelve Data, Finnhub, Tiingo, TraderMade). They cost money, none carries Fusion's index CFDs, and their cheap plans explicitly forbid showing data to the public.[12][19][23][46]

---

## 3. Crypto at scale (Binance plus optional other exchanges)

Binance spot limits:
- WS: **1,024 streams per connection**, **300 connection attempts per 5 min per IP**, **5 incoming messages/s** (ping, pong, subscribe), each connection **valid for 24 h only**, server ping every 20 s with a pong required within 1 min.[28]
- `kline_<interval>` streams push every **2000 ms** (1000 ms for `1s`).[28] `!miniTicker@arr` is **one stream covering all symbols, every 1000 ms**, and contains only tickers that changed.[28]
- REST: **6,000 request weight per minute per IP** (shown in `exchangeInfo.rateLimits`), and limits are per IP, not per API key.[29] `GET /api/v3/klines` costs **weight 2** with `limit` up to 1000.[29] 429 means back off. Continuing gets an automatic **418 ban scaling from 2 min to 3 days**.[29]

Feasibility of one server-side ingester for all USDT pairs × `kline_1m` (my arithmetic):
- 520 streams fit on **one** connection (≤1,024). Subscribe with a few `SUBSCRIBE` messages of ~200 params each, which stays under the 5 msg/s cap. Reconnect proactively before the 24 h cut.
- **Aggregate every higher TF from the 1m stream** (3m/5m/15m/1h/4h/1d/1w/1M, UTC-aligned like Binance). Re-polling REST at rollovers does not fit the budget: at 00:00 UTC all 9 TFs roll for 520 coins, which is 4,680 calls × 2 = **9,360 weight, over the 6,000/min cap**. Use REST only for the bootstrap (~2 min at ~4,500 weight/min) and gap repair after disconnects.
- Server-side boxes also remove the heaviest part of today's design. Every visitor currently fetches thousands of klines from their own IP, and with 9 TFs that exceeds one IP's weight per minute.
- Live crypto prices for browsers: one `!miniTicker@arr` subscription per browser (1 s, all symbols) costs Supabase nothing.[28] A 73-bar 1M box needs ~6 years of listing and a 1w box ~1.4 years, so many coins will show "n/a" on 1M.

Other exchanges, if wanted later:
- **Bybit v5:** no more than 500 connections per 5 min per WS domain. Spot allows **10 args per subscribe request**, and the args array per connection is capped at 21,000 characters.[30]
- **OKX v5:** 3 connection requests/s per IP, **480 subscribe/unsubscribe/login requests per connection per hour**, total subscription payload ≤64 KB.[31]
- **Coinbase Exchange:** 8 req/s per IP (bursts to 20), 100 client messages/s per IP. Non-paid users are capped at **10 subscriptions per product per channel**.[32]
- **CCXT:** MIT-licensed. WebSocket `watch*` methods (formerly "CCXT Pro") ship in the same open-source package through the pro exchange classes.[33] There is an optional 1 bps "builder fee" on *trades* routed through some exchanges, which can be disabled; market data is unaffected.[33] Good for normalising OHLCV across exchanges. For Binance itself a hand-written client is simpler and lighter.

---

## 4. Supabase as the backend

### 4a. Limits that matter

| | Free | Pro ($25/mo) |
|---|---|---|
| Realtime concurrent connections | 200[34] | 500 (10,000 without spend cap)[34] |
| Realtime messages per second | 100[34] | 500 (2,500 without spend cap)[34] |
| Broadcast payload | 256 KB[34] | 3,000 KB[34] |
| Realtime messages per month | 2 M[36] | 5 M, then $2.50 per 1 M[36] |
| DB size | 500 MB, then **read-only**[43] | 8 GB disk, then $0.125/GB[35] |
| Egress (Realtime included[42]) | 5 GB[35] | 250 GB, then $0.09/GB[35] |
| Other | Paused after 1 week of inactivity; max 2 projects[35] | Daily backups; $10 compute credit covers a Micro instance[35] |

How messages are counted:[36]
- **Broadcast** = 1 message sent + 1 per subscribed recipient.
- **Postgres Changes** = 1 per listening client.
- A server that *subscribes* in order to send gets billed for receiving, so **send from the server through the Broadcast REST API.** The batch endpoint is `POST /realtime/v1/api/broadcast` with a `messages[]` body.[40]
- When the plan's msg/s limit is exceeded, clients get disconnected (`tenant_events`).[34]

**Postgres Changes are the wrong tool for ticks.** Every change is authorised per subscriber on a **single thread**, so a bigger instance barely helps. Supabase itself recommends Broadcast for fan-out.[38][41] Broadcast from the database (`realtime.send`) also exists, and those messages are kept in `realtime.messages` for 3 days.[40]

**Edge Functions cannot host the ingester:** 150 s wall clock on Free and 400 s on paid, 2 s CPU per request, 256 MB.[37] **pg_cron** can run every second up to once a year, but Supabase recommends ≤8 concurrent jobs of ≤10 min each.[39] Use it for retention and housekeeping, not for sockets. **So the ingester belongs on the netcup box** (4 vCPU / 7.8 GiB RAM / 130 GB free disk on this host), as a systemd service. The owner already runs a linger-enabled user timer there.

### 4b. Message math (30-day month = 2,592,000 s; 24/5 broker hours ≈ 1,851,429 s; my arithmetic)

| Design | Messages/month |
|---|---|
| Naive: one Postgres Changes event per symbol per second, 630 symbols, **1** listener | **1,633 M** (and 630 msg/s is over even Pro's 500/s cap) |
| One **batched** broker-price broadcast per second, sent 24/7 regardless of viewers (sender only) | 2.59 M (24/5: 1.85 M), which alone eats the Free quota |
| Same at 2 s / 5 s cadence (24/5, sender only) | 0.93 M / 0.37 M |
| Each viewer at a 1 s cadence | +3,600 per viewer-hour |
| Box rollover batch, 1 per minute | 43,200 sent + 60 per viewer-hour |

Batching makes the message count independent of the symbol count. Only egress grows: 113 broker prices at ~14 bytes each is ≈1.6 KB/s, or ~5.9 MB per viewer-hour. Adding all 520 crypto prices takes it to ~33 MB per viewer-hour.

With **viewer gating** (broadcast prices only while at least one viewer is present; see 4d), Realtime messages = 3,600 × online-hours × (1 + concurrent viewers):

| Scenario | Messages/month | Plan and cost |
|---|---|---|
| A. Owner alone, 4 h/day | ≈0.92 M | **Free**, $0 (egress ≈0.7 GB) |
| B. ~10 concurrent viewers, 10 h/day | ≈12.1 M | Pro $25 + 8 × $2.50 = **≈$45/mo** (egress ≈18 GB) |
| C. ~50 concurrent viewers, 12 h/day | ≈67 M | Pro $25 + 63 × $2.50 ≈ **$183/mo**. At this point self-host the price fan-out on netcup (see §5) |

Free also hard-caps you at **100 msg/s**, which means fewer than ~100 concurrent viewers at 1 Hz, and at 200 connections.[34]

### 4c. Schema (recommended)

```sql
create table instruments (
  id smallint primary key, sym text unique not null,
  source text not null check (source in ('binance','fusion')),
  grp text not null, digits smallint, active boolean default true);

-- 630 × 9 = 5,670 rows; the only thing the board needs at page load
create table boxes_current (
  inst smallint references instruments, tf text,      -- '1m','3m',…,'1M'
  open_time timestamptz not null,
  open float8 not null,                               -- current bar's open
  hi72 float8, lo72 float8,                           -- H/L of the previous 72 closed bars
  bars_avail smallint,                                -- <72 => box n/a (young coins on 1w/1M)
  updated_at timestamptz default now(),
  primary key (inst, tf));
-- client: H = max(hi72, open), L = min(lo72, open), levels via js/gann.js

-- closed broker bars for detail charts + restart/reconcile (crypto charts keep using Binance REST)
create table bars (
  inst smallint, tf smallint, t timestamptz, o float8, h float8, l float8, c float8,
  primary key (inst, tf, t)) partition by list (tf);   -- one partition per TF
-- retention: pg_cron hourly, keep the last 300 bars per (inst, tf)

create table prices_snapshot (id int primary key default 1, at timestamptz, data jsonb);
-- {sym_id: bid}, upserted every 5 s; cold-load seed before the Broadcast stream takes over

create table viewers (sid uuid primary key, seen timestamptz);  -- presence via REST, not Realtime
```

Sizes and write rates (my estimates):
- Broker bars: 113 × 9 × 300 ≈ 305k rows × ~110 B ≈ **34 MB**. Storing all 630 symbols would be ~187 MB, which is risky against Free's 500 MB read-only line.[43]
- `boxes_current`: ~1,020 upserts/min on average (630 for 1m, plus 3m/5m/…), with a peak of 5,670 rows at 00:00 UTC. That is easy even on the smallest instance.
- `prices_snapshot`: 1 row every 5 s.
- Ticks are **never** stored in Postgres.
- RLS: read-only `select` for `anon` (or `authenticated` if login-gated); writes only with the secret key from the ingester.

### 4d. Update cadence

| Stream | Path | Cadence |
|---|---|---|
| Crypto prices | Browser → Binance `!miniTicker@arr` directly | 1 s, $0 |
| Broker prices | Ingester → Broadcast REST, topic `px:fusion`, payload = changed `[id,bid]` pairs | 1 s, **only when** `viewers.seen > now()-90s` and the broker market is open |
| Boxes | Ingester → upsert `boxes_current` + one Broadcast `boxes` per rollover batch | at each minute boundary + ~2 s, changed rows only |
| Cold load | Browser → PostgREST `boxes_current` (5,670 rows ≈ 90 KB gzip; my estimate) + `prices_snapshot` | page load |
| Viewer heartbeat | Browser → PostgREST upsert into `viewers` (or an RPC) | every 60 s. API requests are unlimited on all plans[35] |
| Housekeeping | pg_cron: prune `bars`, delete stale `viewers` | hourly / every minute |

---

## 5. Architecture

```
                         netcup Linux (always on, systemd --user, linger)
 Fusion cTrader  ──TCP/WS (1 conn: spots + live M1 trendbars, heartbeat 10s)──┐
 Open API (bid)                                                               │
                                                                              ▼
 Binance WS ──(1 conn, 520 × kline_1m, reconnect <24h)──►  gann-ingester (Python asyncio)
 Binance REST ──(bootstrap/gap repair, ≤4.5k weight/min)──►  • M1 → 3m…1M aggregation (in memory + disk cache)
 [fallback] OANDA v20 practice stream ─────────────────────►  • 72-bar H/L per (sym,tf), rollover detection
                                                              • watchdog (no spot N s → resubscribe/reconnect)
                                                                   │ upsert (secret key)          │ POST /realtime/v1/api/broadcast
                                                                   ▼                              ▼
                                         ┌──────────────────────── Supabase ───────────────────────────┐
                                         │ Postgres: instruments, boxes_current, bars(partitioned),    │
                                         │           prices_snapshot, viewers   + pg_cron retention     │
                                         │ Realtime Broadcast topics: px:fusion (1 s), boxes (per min) │
                                         └─────────────────────────────────────────────────────────────┘
                                                   ▲ PostgREST (cold load, heartbeat)   │ WS (broadcast)
                                                   │                                    ▼
                         Browser (GitHub Pages, js/gann.js unchanged math) ◄── Binance !miniTicker@arr (crypto px)
```

Phase 2, only if viewers grow past roughly scenario B: keep Supabase for state and history, and serve the 1 s `px:*` fan-out from a small WebSocket endpoint on netcup (behind Caddy or a Cloudflare tunnel). This removes the per-recipient message bill, which dominates scenarios B and C.

### Monthly cost estimate

| Item | Cost |
|---|---|
| cTrader Open API | $0 (free; pricing may change)[5] |
| Binance public data | $0 |
| netcup server | already paid (no change) |
| Supabase | **$0 (Free)** for owner/small private use. **$25** Pro. ~$45 at scenario B, ~$183 at scenario C (§4b) |
| Fallback feed | $0 (OANDA practice), or ≈$9–29 (MetaApi + Fusion MT5)[24] |
| **Expected total** | **$0–25/mo** for the owner plus a few friends |

---

## 6. Risks

1. **Licensing / redistribution.** Spotware's terms don't address showing prices publicly.[5] Fusion's terms were not checked. Every cheap vendor plan forbids public display.[12][19][23][46] *Mitigation:* login-gate the site with Supabase Auth (magic link). This also protects the Realtime quota, because public channels can be joined by anyone holding the publishable key.
2. **cTrader connection cap.** `CONNECTIONS_LIMIT_EXCEEDED` exists with an undocumented number.[6] One secondary source says the cap is one live plus one demo connection.[7] The ingester and the old 5-minute job (and any interactive scripts on `~/mt5`) may lock each other out.
3. **Feed stalls and weekend maintenance** on the Open API.[4][45] *Mitigation:* watchdog, last-known `asOf` shown in the UI, OANDA fallback.
4. **Token lifetime.** Access tokens reportedly last ~30 days, and each refresh invalidates the old token pair.[7] If two processes refresh independently, one of them breaks.
5. **Supabase Free behaviour.** Projects pause after 1 week of inactivity.[35] Whether ingester writes count as activity is not confirmed. Above 500 MB the DB goes read-only.[43] There are no backups (all data can be rebuilt from cTrader and Binance anyway).
6. **Quota blow-up.** Forgetting to gate or batch broadcasts can burn the 2M/5M quota within days, and at 100/500 msg/s clients get disconnected.[34][36]
7. **Box parity.** Server-side aggregation must reproduce `with_forming()` (DST weekly slack, gold break, broker grid labels) and Binance's UTC grid. Extend `test/parity.mjs` and `test/fusion_check.py` before switching.
8. **Binance IP bans.** 418 bans run from 2 min to 3 days.[29] The ingester shares the netcup IP with any other Binance scripts (e.g. `gann_mid_scan.py`).
9. **Single host.** If netcup goes down, the board freezes on the last snapshot. Show staleness clearly.

## 7. Open questions for the owner

1. Public site or login-gated? Expected concurrent viewers? This decides Free vs Pro vs Phase 2.
2. Is **bid** right for every broker instrument, or do you want mid?
3. Will you ask Fusion whether showing their prices on a website (public or private) is allowed?
4. Should the GitHub `data` branch stay as a read-only fallback, or be retired once Supabase is live?
5. `js/gann.js`, `data.js` and `store.js` are "core (frozen)" in SPEC.md. Is adding a Supabase data module plus a `box from (hi72, lo72, open)` adapter acceptable?
6. Should crypto prices also go through Supabase (one source, ~33 MB per viewer-hour egress) or stay browser-direct from Binance (recommended)?
7. Broker 1w/1M boundaries: follow Fusion's server-time grid (matches your chart) even though Binance uses UTC?
8. Do you want more than 300 bars per TF stored for detail charts?

---

## Sources

[1] https://help.ctrader.com/open-api — cTrader Open API: Getting started (rate limits)
[2] https://help.ctrader.com/open-api/messages — cTrader Open API: Messages
[3] https://help.ctrader.com/open-api/symbol-data — cTrader Open API: Attain symbol data
[4] https://help.ctrader.com/open-api/faq — cTrader Open API: FAQ
[5] https://help.ctrader.com/open-api/terms-of-use — cTrader Open API: Terms of use
[6] https://help.ctrader.com/open-api/model-messages — cTrader Open API: Model messages (enums, error codes)
[7] https://fincodelabs.com/en/blog/ctrader-api — FinCodeLabs: cTrader API routes (secondary)
[8] https://developer.oanda.com/rest-live-v20/pricing-ep — OANDA v20 Pricing endpoints
[9] https://developer.oanda.com/rest-live-v20/development-guide — OANDA v20 Development guide
[10] https://developer.oanda.com/rest-live-v20/best-practices — OANDA v20 Best practices
[11] https://fincodelabs.com/en/blog/oanda-api-python — FinCodeLabs: OANDA API Python (secondary)
[12] https://twelvedata.com/pricing — Twelve Data pricing (individual)
[13] https://twelvedata.com/pricing-business — Twelve Data pricing (business)
[14] https://support.twelvedata.com/en/articles/5194610-websocket-faq — Twelve Data WebSocket FAQ
[15] https://aifinhub.io/articles/polygon-io-futures-forex-api-2026 — AIFinHub: Massive/Polygon currencies pricing (secondary)
[16] https://goldprice.dev/comparison/polygon-io — goldprice.dev: Massive comparison (secondary)
[17] https://finnhub.io/pricing — Finnhub pricing
[18] https://finnhub.io/pricing-forex-api — Finnhub forex pricing
[19] https://www.tiingo.com/about/pricing — Tiingo pricing
[20] https://fcsapi.com/pricing — FCS API pricing
[21] https://itick.org/en/pricing — iTick pricing
[22] https://jentic.com/apis/alpaca.markets/market-data — Jentic: Alpaca Market Data API summary (secondary)
[23] https://tradermade.com/pricing — TraderMade pricing
[24] https://pipsocket.com/metaapi-alternative — Pipsocket: MetaApi pricing table (secondary)
[25] https://metaapi.cloud/docs/client/rateLimiting — MetaApi rate limiting
[26] https://www.dukascopy.com/swiss/english/forex/api/jforex-api — Dukascopy JForex API
[27] https://github.com/ismailfer/dukascopy-api-websocket — dukascopy-api-websocket (community bridge)
[28] https://github.com/binance/binance-spot-api-docs/blob/master/web-socket-streams.md — Binance Spot WebSocket streams
[29] https://raw.githubusercontent.com/binance/binance-spot-api-docs/master/rest-api.md — Binance Spot REST API
[30] https://bybit-exchange.github.io/docs/v5/ws/connect — Bybit v5 WebSocket connect
[31] https://www.okx.com/docs-v5/en — OKX v5 API docs
[32] https://docs.cdp.coinbase.com/exchange/websocket-feed/rate-limits — Coinbase Exchange WebSocket rate limits
[33] https://github.com/ccxt/ccxt — CCXT README
[34] https://supabase.com/docs/guides/realtime/limits — Supabase Realtime limits
[35] https://supabase.com/pricing — Supabase pricing
[36] https://supabase.com/docs/guides/platform/manage-your-usage/realtime-messages — Supabase: Realtime messages usage
[37] https://supabase.com/docs/guides/functions/limits — Supabase Edge Functions limits
[38] https://supabase.com/docs/guides/realtime/benchmarks — Supabase Realtime benchmarks
[39] https://supabase.com/docs/guides/cron — Supabase Cron
[40] https://supabase.com/docs/guides/realtime/broadcast — Supabase Realtime Broadcast
[41] https://supabase.com/docs/guides/realtime/postgres-changes — Supabase Postgres Changes
[42] https://supabase.com/docs/guides/troubleshooting/realtime-egress-faq — Supabase Realtime egress FAQ
[43] https://supabase.com/docs/guides/platform/database-size — Supabase database size
[44] https://fxcm-api.readthedocs.io/_/downloads/en/stable/pdf — FXCM API docs (PDF)
[45] https://community.ctrader.com/forum/connect-api-support/14776 — cTrader forum: spot subscription stopped
[46] https://massive.com/pricing — Massive pricing page
