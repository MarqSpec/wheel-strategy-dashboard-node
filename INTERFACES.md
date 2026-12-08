# Interfaces

Every interface the system consumes or exposes, and what each side may rely on. Section IDs (`A.2`, `D.1`) are cited
from the code. Requirement IDs (`UC-n`, `FR-n`, `NFR-n`) are in [`REQUIREMENTS.md`](REQUIREMENTS.md); decisions
(`D-n`) and threats (`T-n`) in [`ARCHITECTURE.md`](ARCHITECTURE.md); coding rules (`§n`) in
[`CONVENTIONS.md`](CONVENTIONS.md).

Interface A, the Alpaca adapter, is called only when both Alpaca keys are set; Interface B holds the data model;
Interface D serves the health check, the metrics, the OpenAPI document (Development only) and the Positions, Scanner,
History and Backtest routes.

## 0. Summary

| ID | Interface | Direction | Protocol | Auth |
|---|---|---|---|---|
| A | Alpaca market data (the Market Data API, and two read-only reference endpoints of the Trading API host) | consumed | HTTPS, JSON (`fetch`) | API key and secret headers |
| B | Postgres 17 (D-9) | consumed | Postgres wire protocol (`pg`, Kysely) | The login in `DATABASE_URL` |
| D | The system's own HTTP API, which the dashboard calls | exposed | HTTP, JSON | One API key in `X-Api-Key` when `WHEEL_API_KEY` is set (D-18) |

## Interface A — Alpaca market data

Consumed by `AlpacaMarketDataProvider` (`src/options-wheel-dashboard-api/src/market-data/alpaca/`), the Alpaca
implementation of the market-data provider interface (D-2). Nothing else in the system calls Alpaca. It is used only
when both `Alpaca__KeyId` and `Alpaca__SecretKey` are set; otherwise the synthetic market stands in and no call
leaves the machine (UC-5).

### A.1 Base URLs

| Setting | Default | Serves |
|---|---|---|
| `Alpaca__DataBaseUrl` | `https://data.alpaca.markets` | The Market Data API: stocks, options, corporate actions |
| `Alpaca__TradingBaseUrl` | `https://paper-api.alpaca.markets` | Only `GET /v2/assets` and `GET /v2/options/contracts`. Must be the host of the key's account: `https://api.alpaca.markets` for a live key |

Both must be absolute `https` URLs, or the API refuses to start; a blank value keeps the default. A trailing-dot
host, a broker-API host and a sandbox host are refused.

### A.2 Endpoints

The whole of what the adapter may call. Every one is a `GET`, and `alpaca-http.ts` refuses any request whose method,
host or path is not on this list (D-8).

| Method | Path | Purpose | Requirement |
|---|---|---|---|
| GET | `/v2/stocks/{symbol}/snapshot?feed=` | Latest quote and trade | FR-3, FR-9 |
| GET | `/v2/stocks/{symbol}/bars?timeframe=1Day&adjustment=raw&feed=` | Daily bars, unadjusted | FR-7, FR-13 |
| GET | `/v1beta1/options/snapshots/{underlying}?feed=&expiration_date=` | The chain for one expiry: quote, trade, daily bar, greeks, IV | FR-3 |
| GET | `/v1beta1/options/bars?symbols=&timeframe=1Day` | Historical option bars | FR-13 |
| GET | `/v1/corporate-actions?symbols=&types=` | Dividends and splits | FR-13, FR-14 |
| GET | `/v2/assets?status=active&asset_class=us_equity&attributes=has_options` | The optionable universe; Trading API host | FR-1 |
| GET | `/v2/options/contracts?underlying_symbols=&…` | Open interest per contract, merged into the chain, and the contracts listed over a range of expiries, expired ones included; Trading API host | FR-3, FR-13 |

Alpaca has no historical options quote endpoint.

### A.3 Flow

```mermaid
sequenceDiagram
    participant C as scanner / jobs / backtest
    participant P as AlpacaMarketDataProvider
    participant H as alpaca-http (retry, breaker)
    participant D as data.alpaca.markets
    participant T as paper-api.alpaca.markets
    C->>P: option chain for ACME, 2027-01-08
    P->>H: GET /v1beta1/options/snapshots/ACME (each page)
    H->>D: + APCA-API-KEY-ID, APCA-API-SECRET-KEY
    D-->>P: snapshots, next_page_token
    P->>H: GET /v2/options/contracts (each page)
    H->>T: + the same headers
    T-->>P: option_contracts (open interest)
    P-->>C: chain entries, each with its provenance
```

### A.4 Permissions requested (least privilege)

Alpaca keys carry no scopes: **the same key can place orders** through the Trading API. The product stays read-only
because of D-8 in code (the adapter sends only the `GET`s above, and no order client exists), not because of the key
([`CONVENTIONS.md`](CONVENTIONS.md) §11; T-2). Use a **paper-account key**: market data is the same for paper and live
keys, and a leaked paper key cannot move money. The key is never logged, echoed in an error or returned in a result.

### A.5 Data and error semantics

- **Freshness** (FR-17). Stock data from `iex` or `sip` is `LIVE`, from `delayed_sip` `DELAYED`. Options data from the
  free `indicative` feed is `DELAYED`, from `opra` `LIVE`. Corporate actions are `DELAYED`. The feeds are set by
  `Alpaca__StockFeed` (default `iex`) and `Alpaca__OptionFeed` (default `indicative`).
- **As-of time.** A quote's time, else its trade's; for a daily bar, its session's close, taken as 21:00 UTC. Always
  UTC.
- **Missing is null.** A bid or ask of `0`, which Alpaca uses for "no active quote", becomes null, as does a trade
  price of `0`; a contract with no open interest keeps a null open interest.
- **Pagination.** Every list follows `next_page_token` until it is null, at most 50 pages; more is an invalid
  response.
- **Errors** (NFR-3), mapped in one place (`alpaca-errors.ts`) to a typed error: 401 is `authentication`, 403
  `notEntitled`, 429 `rateLimited` (waiting for `Retry-After` within the call's budget), 400, 404 and 422
  `invalidRequest`; 408 and 5xx, network failures, timeouts and an open circuit are `unavailable`, and an unreadable
  payload `invalidResponse`. A message names its kind and never carries a header, the key or the vendor's body.

## Interface B — Postgres 17

The store of every record the product keeps (D-9). Locally it is the `postgres` service in
[`compose.yaml`](compose.yaml) (database `wheel`, login `wheel`, `127.0.0.1:5433`). The API reaches it through
`DATABASE_URL`; the connection string carries the password and is never logged (NFR-2).

The schema is two Kysely migrations in `src/options-wheel-dashboard-api/src/db/migrations/`. In Development the API
applies them at start-up (D-9); elsewhere they are applied by hand ([`DEPLOYMENT.md`](DEPLOYMENT.md) §4). The
Positions routes read and write cycles, legs and their revisions; the Scanner stores every run and candidate (D-6);
the History job stores each scanned put's daily path once it has expired; the Backtest stores its runs and caches
daily bars by feed (D-21). Money is `numeric` and time is `timestamptz` in every column (NFR-4).

## Interface D — the HTTP API (exposed)

### D.1 HTTP endpoints

What the API serves. Every route but `/health`, `/metrics` and `GET /api/scanner/filter-schema` is mounted only when
`DATABASE_URL` is set. In Development, `GET /openapi/v1.json` serves an OpenAPI 3.1 document of every route but
`/health` and `/metrics`, built from typed definitions in `src/options-wheel-dashboard-api/src/openapi/`; this section
owns the contract, and the document owns the shapes.

| Method | Path | Purpose | Requirement |
|---|---|---|---|
| GET | `/health` | 200 while the process serves | — |
| GET | `/metrics` | Prometheus metrics, bounded labels only, answered without a key ([`OBSERVABILITY.md`](OBSERVABILITY.md)) | NFR-7 |
| GET | `/api/scanner/filter-schema` | The `ScanFilter` document's JSON Schema; the API refuses what it refuses | FR-6 |
| POST | `/api/scanner/runs` | Starts a scan with a `ScanFilter` document (`version` 1, `cash`, optional `minSharePrice`, `maxSharePrice`, `ruleSetId` and `entry` overrides); 202 with the stored run, `running`, and its `Location`. A field the document breaks is 400 under its name, a second scan while one runs 409 | FR-1 to FR-6 |
| GET | `/api/scanner/runs/latest` | The newest scan that has ended, merged with the runs one pass was split over: its filter, `status` and `stopReason`, `freshness` and `quotedAt`, and each ticker with its best put, every input, 90 closes and liquidity by day | FR-3 to FR-5, FR-7, FR-17 |
| GET | `/api/scanner/runs/{runId}` | One scan, running or not; 404 when none has that id | FR-4 |
| GET | `/api/scanner/schedule` | Whether the scheduled scan is on, its interval, the next slot in market hours and whether a scan is running | FR-4 |
| GET | `/api/rules` | The saved rule sets, with their entry rules and four cutoffs | FR-11 |
| GET | `/api/positions/cycles` | Wheel cycles, newest first, each with its legs, net premium, cost basis, breakeven and, while open, the four cutoffs against the latest prices; `state` (`open`, `closed` or `void`), `limit` (default 50, at most 200) and `cursor` for the next page | FR-8, FR-9 |
| GET | `/api/positions/cycles/{cycleId}` | One cycle, as the list shows it | FR-9 |
| POST | `/api/positions/cycles` | Opens a cycle with the cash-secured put that starts it, a trade already made at the broker | FR-8, D-3 |
| POST | `/api/positions/cycles/{cycleId}/legs` | Records a leg; a leg the cycle cannot take is a 400 with its field named | FR-8 |
| PUT | `/api/positions/cycles/{cycleId}/legs/{legId}` | Corrects a recorded leg; the whole cycle must still be legal, and the leg's earlier terms are kept | FR-8 |
| POST | `/api/positions/cycles/{cycleId}/legs/{legId}/void` | Marks a mistaken leg void; it stays listed and leaves the cycle's numbers | FR-8 |
| POST | `/api/positions/cycles/{cycleId}/legs/{legId}/restore` | Counts a void leg again | FR-8 |
| GET | `/api/positions/cycles/{cycleId}/legs/{legId}/revisions` | A leg's earlier versions | FR-8 |
| POST | `/api/positions/cycles/{cycleId}/void` | Marks a mistaken cycle void; it keeps its legs and is listed as void | FR-8 |
| POST | `/api/positions/cycles/{cycleId}/restore` | Counts a void cycle again | FR-8 |
| GET | `/api/positions/cycles/{cycleId}/revisions` | A cycle's voids and restores | FR-8 |
| PUT | `/api/positions/cycles/{cycleId}/scan-candidate` | Links the cycle to the scan candidate it came from, or unlinks it | FR-10 |
| GET | `/api/history` | The accuracy measures, overall or for one `ticker`, over New York dates `from` and `to` (`yyyy-MM-dd`, inclusive, optional) | FR-12, FR-20 |
| POST | `/api/backtest/runs` | Starts a backtest; 202 with the run and its `Location`; 400 naming each field it breaks; 409 while another run is going | FR-14, FR-15 |
| GET | `/api/backtest/runs?limit=N` | The newest run summaries first, without cycles or equity; `limit` 1 to 100, default 20 | FR-15 |
| GET | `/api/backtest/runs/{runId}` | The run, its cycles, legs and equity curve, and `progress` while it runs; 404 when no run has the id | FR-15 |
| POST | `/api/backtest/runs/{runId}/cancel` | 202 with the run; 404 when no run has the id; 409 when it is not running, or once it has started storing how it ended | FR-15 |
| GET | `/openapi/v1.json` | The OpenAPI document, Development only; an empty 404 elsewhere | — |

No route places, changes or cancels an order (D-8, FR-18). Every instant in a response is ISO 8601 UTC with
milliseconds and a `Z` (`2026-12-04T20:54:33.000Z`); a calendar date, such as an option's `expiry`, is `YYYY-MM-DD`
(D-22, [`ARCHITECTURE.md`](ARCHITECTURE.md) *Instants on the wire*).

**Every route** answers at its edges as follows ([`ARCHITECTURE.md`](ARCHITECTURE.md) *HTTP edges*):

- A path no route has is an empty 404, with no body and no content type. A method a path does not take is an empty
  405 whose `Allow` names the methods it takes, sorted (`GET, POST`); `HEAD`, and an `OPTIONS` that is not a CORS
  preflight, are such methods.
- A path and a query name match whatever their case (`/API/HISTORY`, `?TICKER=ACME`); a path whose escapes do not
  decode is an unknown path.
- A CORS preflight is a 204 on any path, answered before the key is checked: it names `GET,POST,PUT` and
  `X-Api-Key,Content-Type,X-Correlation-Id` for an allowed origin, and nothing for another.
- A problem's media type is `application/problem+json`, with no charset, and its `type` is the RFC 9110 section for
  the status. A 401 carries `WWW-Authenticate: ApiKey`.
- A body declared longer than 30,000,000 bytes is an empty 413. The scanner and backtest bodies are limited to
  16 KiB, a 400 under `body`.
- A JSON body is UTF-8, and one leading byte order mark is ignored; a second mark, or a U+FEFF anywhere else, is a
  400 under `body`, and so is a UTF-16 body on the scanner and backtest routes (D-25).

**Errors.** Positions errors are RFC 9457 problems: a refused leg or field is 400 with `errors` keyed by the
request's field (`kind` for an illegal transition, `leg.strike` for a field of the leg), and a cycle or leg that does
not exist is 404. A price the provider cannot give is null, never an error. Scanner errors: a document the schema
refuses is 400 keyed by its field (`cash`, `entry.minDelta`), and a second scan while one runs 409; a scan the provider
stops short is stored as `partial` with its `stopReason`, not an error. History errors: a bad or repeated value, or a
`to` before `from`, is 400 under its field.

**The backtest request.** A JSON object of `tickers` (1 to 10), `from` and `to` (`YYYY-MM-DD`, `to` no later than
today's UTC date, spanning at most 1,096 days counting both), `startingCash` (above 0, at most 100,000,000), and
optionally `ruleSetId` (the default rule set when left out), `spreadFraction` (0 to 0.5, default 0.25) and
`commissionPerContract` (0 or more, default 0). Names match whatever their case, a number may come as a string, and an
unknown name is skipped.

**A backtest run.** One runs at a time. It is stored `running` with every input (the rule set and fill model as they
stood), loads each ticker's bars through the cache, replays them and is stored `complete` with its statistics,
cycles and equity curve. A cancelled run, or one the provider failed, is stored `cancelled` or `failed` with its reason
and no partial result; a run the API was stopped during is closed `cancelled` at the next start. Once the run has
started storing how it ended (its final save, a provider failure or an unexpected error) a cancel is a 409 whose
detail begins `Conflict: that backtest is already finishing`, and the run ends as stored. A cancel answered 202 ends
`cancelled`, unless a failure the cancel did not cause surfaces after it was accepted, which ends `failed` with the
failure's reason. The run states every assumption it applied, among them the configured no-quote spread
(`data.spreadPercent`), and `thinBelow` (20) is the sample size under which the dashboard flags a statistic as thin
(FR-20). A `runId` that is not a whole number is an empty 404; a `limit` that is not a whole number, or is given twice,
is a 400 under `body`, and one outside 1 to 100 a 400 under `limit`.

**Authentication** (D-18, NFR-1). When `WHEEL_API_KEY` is set, every route but `/metrics` needs it in the `X-Api-Key`
header, once. The key holds every permission of [`REQUIREMENTS.md`](REQUIREMENTS.md) §2; per-key permissions and the
403 are not built yet. The key is compared by its SHA-256 hash in constant time.

| Case | Status | Body `detail` |
|---|---|---|
| A key is configured and the request has none, the wrong one, or two | 401, `WWW-Authenticate: ApiKey` | `Unauthorized: present a valid API key in the X-Api-Key header.` |
| No key is configured and the request presents one | 401 | the same |
| No key is configured and a `POST` or `PUT` has no `X-Correlation-Id` | 403 | `Forbidden: a keyless write needs the X-Correlation-Id header.` |
| No key is configured and a write's `Origin` is not an allowed CORS origin | 403 | `Forbidden: this origin may not write while the API is not requiring a key.` |
| The `Host` is not allowed (D-18) | 400 | `This host is not in ALLOWED_HOSTS.` |

**Cross-origin calls** (D-16). The API answers CORS only for the origins in `CORS_ALLOWED_ORIGINS`, a comma-separated
list of exact origins (none by default): `GET`, `POST` and `PUT`, the request headers `X-Api-Key`, `Content-Type` and
`X-Correlation-Id`, no credentials. An origin not on the list gets no `Access-Control-Allow-Origin`, so the browser
withholds the answer.

### D.2 Streaming

None. The dashboard polls; real-time streaming quotes are out of scope.

## Non-functional contract

| Interface | Timeouts | Retry / backoff | Circuit breaking | Idempotency | Versioning |
|---|---|---|---|---|---|
| A — Alpaca | `Alpaca__AttemptTimeout` per attempt (default 10 s) and a total budget of at least 60 s per call (NFR-3) | Up to three retries, exponential backoff with jitter (base `Alpaca__RetryDelay`, default 2 s), on 408, 429 (honouring `Retry-After`), 5xx and network failures; never on 401 or 403. On exhaustion the call fails with its typed error; nothing is fabricated | Yes: 10% transient failures over the sampling window, after 100 calls, opens it for 5 s ([`CONVENTIONS.md`](CONVENTIONS.md) §5) | Every call is a `GET` | Alpaca's `v2`, `v1beta1` and `v1` paths |
| B — Postgres | `pg`'s defaults | None in the code | None | Writes are transactional | The schema by Kysely migrations |
| D — the API | Positions' price reads share a five-second deadline | The caller's concern; `GET`s are safe to retry | None | `GET`s are safe; a `POST` that starts work (a scan, a backtest) is not: a second start while one runs is 409, never queued | Not decided yet |

## Open questions

| # | Question | Interface |
|---|---|---|
| 1 | The request limit of the key's Alpaca plan. The adapter does not budget calls: it maps a 429 to `rateLimited` and honours `Retry-After` (A.5) | A |
| 2 | Options history depth and the absence of historical option quotes, against the live API | A |
| 3 | Whether the chain snapshot carries the daily bar, the volume source, on the `indicative` feed | A |
| 4 | What `/v2/stocks/{symbol}/snapshot` returns for an unknown symbol (the adapter assumes 404) | A |
