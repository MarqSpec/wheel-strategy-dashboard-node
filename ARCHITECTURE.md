# Architecture

How the Wheel Strategy Dashboard is put together: what runs, the projects in the repository and how they depend on
one another, the major components, the design decisions behind them (`D-n`), the security findings (`T-n`) and the
performance baselines. What the system must do is in [`REQUIREMENTS.md`](REQUIREMENTS.md); how it is built and
released is in [`DEPLOYMENT.md`](DEPLOYMENT.md).

This is a Node.js and TypeScript implementation of a product first built on .NET. It answers every route as the
.NET implementation does, so the same dashboard runs over either; where the two differ, the component below says so.

## What it is

A read-only Wheel strategy dashboard ([`REQUIREMENTS.md`](REQUIREMENTS.md) §1): a browser dashboard over an HTTP
API, which reads market data through one provider interface and stores its records in Postgres. It runs on the
investor's own machine under `compose.yaml`, every port published on 127.0.0.1 only (NFR-6).

### Today

```mermaid
flowchart LR
    browser["Browser<br/>dashboard, src/web<br/>nginx :5174"]
    subgraph api["API, src/options-wheel-dashboard-api (Fastify) :5081"]
        routes["routes<br/>Positions, Scanner, History, Backtest"]
        jobs["background jobs<br/>scan, scan retention,<br/>put paths, cache purge"]
    end
    db[("Postgres 17 :5433")]
    alpaca["Alpaca<br/>market data, GETs only"]
    synthetic["synthetic market<br/>no key needed"]
    prom["Prometheus<br/>(optional)"]
    browser -- "HTTP JSON, CORS<br/>X-Api-Key when a key is set" --> routes
    routes --> db
    jobs --> db
    routes -- "one provider" --> alpaca
    routes -.-> synthetic
    jobs --> alpaca
    jobs -.-> synthetic
    prom -- "GET /metrics" --> api
```

The API reads Alpaca when both Alpaca keys are set and the deterministic synthetic market otherwise (dashed
above). No route, job or provider method places an order (D-8). Without `DATABASE_URL` the API serves only
`/health`, `/metrics` and `GET /api/scanner/filter-schema`; every other route needs the database.

## Repository layout

```text
wheel-strategy-dashboard-node/
├── README.md                      what it is and how to run it
├── ARCHITECTURE.md                this file
├── REQUIREMENTS.md                users, permissions, use cases and requirements
├── DEPLOYMENT.md                  configuration, images, releases and the hosting hook
├── INTERFACES.md                  every external interface: Alpaca, Postgres and the HTTP API
├── CONVENTIONS.md                 the stack and the coding, configuration, logging and testing conventions
├── OBSERVABILITY.md               metrics, health, logs and alerts
├── LICENSE
├── images/                        the README's diagrams
├── package.json                   the pnpm workspace root: format, lint, build and test scripts, the pinned pnpm
├── pnpm-workspace.yaml            the workspace's packages
├── pnpm-lock.yaml                 every dependency pinned, for the whole workspace
├── tsconfig.json                  project references: `tsc -b` builds every package
├── vitest.config.ts               the test tiers: unit and integration
├── eslint.config.js               lint rules, warnings fail
├── VERSION                        the repository's SemVer version
├── Dockerfile                     the API image: build, test and runtime stages
├── compose.yaml                   local development: every service, published on 127.0.0.1
├── .env.example                   the variables the API reads; copy to .env
├── scripts/
│   ├── deploy.sh                  the hosting hook: DEPLOY_PROVIDER selects the adapter; unset, it warns
│   ├── smoke-check.sh             STAGING_URL / PRODUCTION_URL must answer 2xx
│   └── tests/                     the scripts' own tests (*.test.sh)
└── src/
    ├── options-wheel-dashboard-api/   the Fastify API, its migrations, jobs and unit tests
    ├── web/                       the dashboard: React + TypeScript (Vite), served by nginx
    └── tests/
        └── integration-tests/     the integration tier, against Postgres 17
```

## Projects

| Project | Path | Type | Responsibility |
|---|---|---|---|
| **options-wheel-dashboard-api** | `src/options-wheel-dashboard-api/` | Fastify web API | `/health`, `/metrics`, the key and host rules, the Kysely migrations, and the Positions, Scanner, History and Backtest routes, with four background jobs beside them: the scheduled scan, the scan-retention purge, the put-path reader and the backtest-cache purge. Its unit tests sit beside the code (`*.test.ts`) |
| **web** | `src/web/` | React + TypeScript (Vite) | The dashboard: the Positions, Scanner, History and Backtest tabs (*Dashboard*, below). It calls the API over HTTP and references no other project. Its component tests sit beside the code |
| **integration-tests** | `src/tests/integration-tests/` | Vitest integration tier | The API against a real Postgres 17 (`*.staging.test.ts`) and the built application with no database (`*.deployment-none.test.ts`) |

## Dependencies between projects

**Dependencies point inward.** The integration tier imports the API; the API imports neither the dashboard nor the
tests; the dashboard reaches the API over HTTP only. Inside the API, the Wheel math, the rule model and the ledger
are pure functions that know nothing of Fastify, the database or a vendor, so they can be tested and reused alone
([`CONVENTIONS.md`](CONVENTIONS.md) §9).

```mermaid
flowchart LR
    tests["integration-tests"] --> api["options-wheel-dashboard-api"]
    web["web"] -. "HTTP only" .-> api
```

## Delivery

The repository has one **SemVer** version, the `VERSION` file, and the images are tagged by it (`:X.Y.Z`), never by a
commit hash; the commit survives only as the image's `org.opencontainers.image.revision` label. Two images are
built:

| Image | Built from | Runtime base | Port |
|---|---|---|---|
| the API | [`Dockerfile`](Dockerfile) | `node:24-alpine` | 8080 |
| the dashboard | [`src/web/Dockerfile`](src/web/Dockerfile) | `nginxinc/nginx-unprivileged:1.29-alpine` | 8080 |

Both carry `org.opencontainers.image.source`, naming this repository. How to build, release and deploy them is
[`DEPLOYMENT.md`](DEPLOYMENT.md) §5 and §9.

## Major components

### Market data

The provider interface (`src/options-wheel-dashboard-api/src/market-data/`) has two implementations:
`AlpacaMarketDataProvider` and `SyntheticMarketDataProvider`. `createMarketDataProvider` (`compose.ts`) picks one
for the whole process: Alpaca when both `Alpaca__KeyId` and `Alpaca__SecretKey` are set, and otherwise the
synthetic market, seeded by `SyntheticMarket__Seed`. A configured data source is the one every part reads; the
synthetic market is only the fallback when none is configured (FR-16, D-2).

- **Only GETs, to two hosts.** Every value comes from seven read-only GETs. Five go to `Alpaca__DataBaseUrl` (stock
  snapshot, stock bars, option chain, option bars, corporate actions). Two, `GET /v2/assets` (the optionable
  universe) and `GET /v2/options/contracts` (contract identity and open interest), go to `Alpaca__TradingBaseUrl`,
  because Alpaca serves them only there; the default is the paper host (T-2). A request is sent only when its method
  is GET, its host is one of those two, and its path is one that host may serve. There is no order method (D-8).
- **Resilience (NFR-3).** Each call has a timeout (`Alpaca__AttemptTimeout`), retries a transient failure with
  jittered backoff (`Alpaca__RetryDelay`), honours `Retry-After` within the call's total budget, and sits behind
  one circuit breaker that every part shares. A rate limit or an authentication failure is a typed error, and a
  value the provider cannot give is null, never zero (FR-17).
- **Provenance (FR-17).** Every value carries its freshness (`LIVE`, `DELAYED`, `SIMULATED`) and its as-of time.
- **Positions' prices.** A Positions view reads up to three prices per open cycle (the underlying, the open option
  and, with no linked scan, the entry close), at most eight cycles at a time, all within one five-second deadline. A
  price not back in time is null and the cycle is still shown.
- **Money and the rule model.** Money is an exact base-10 `Decimal` (`src/options-wheel-dashboard-api/src/rules/`),
  28 significant digits, rounding half to even, never a JavaScript `number` (NFR-4). The rule set, the Wheel math
  and the cycle ledger are pure functions in the same package (D-11).

### Scanner

`src/options-wheel-dashboard-api/src/scanner/` (UC-1, FR-1 to FR-7, D-4 to D-7).

```mermaid
flowchart LR
    caller["Dashboard or caller"] -- "POST /api/scanner/runs<br/>GET runs/latest, runs/{id}, schedule" --> routes["scanner routes"]
    routes --> coordinator["ScanCoordinator<br/>one scan at a time"]
    job["ScanJob<br/>every 15 min, market hours"] --> coordinator
    coordinator --> service["ScanService"]
    service -- "universe, quotes, chains" --> market["market data provider"]
    service -- "completed sessions" --> cache["backtest data cache"]
    cache -- "only the dates it lacks" --> market
    service --> db[("Postgres<br/>scan runs, candidates")]
    retention["ScanRetentionJob<br/>start-up, then every 24 h"] --> db
```

- **A run.** `POST /api/scanner/runs` takes one `ScanFilter` document (D-7), at most 16 KiB. The run is stored
  `running` and answered 202 with its `Location`; it scans in the background, and a second start while one runs is
  409. The scan reads every optionable ticker A to Z (FR-1), keeps each one's best put under the entry rules whose
  collateral fits the cash (FR-2, FR-3, D-4), and stores each candidate with 90 daily closes and its liquidity by
  day (FR-5, FR-7).
- **Closes and volumes through the cache (FR-13, D-21).** The closes and the put's daily volumes are read through the
  backtest's data cache (*Backtest*, below): a completed session comes from the provider once and is kept; today's is
  read live and not stored.
- **Partial runs (FR-4, D-5).** A rate limit is waited out a bounded number of times and then stops the run, stored
  `partial` with its reason. The next run with the same filter begins where the last stopped, and
  `GET /api/scanner/runs/latest` merges the runs one pass was split over.
- **The jobs.** `ScanJob` closes the runs a stopped process left `running`, then repeats the newest run's filter on
  each `Scanner__IntervalMinutes` slot from the 09:30 New York open to the 16:00 close. `ScanRetentionJob` deletes the
  candidates older than `ScanRetention__CandidateDays` that no Wheel cycle links (FR-10, D-6). On `SIGTERM` the jobs
  stop and a running scan is stored `cancelled`.

### Backtest

`src/options-wheel-dashboard-api/src/backtest/` (UC-4, FR-13 to FR-15, D-10, D-12, D-21). The contract is
[`INTERFACES.md`](INTERFACES.md) D.1.

```mermaid
flowchart LR
    caller["Dashboard or caller"] -- "POST /api/backtest/runs, runs/{id}/cancel<br/>GET runs, runs/{id}" --> routes["backtest routes"]
    routes --> coordinator["BacktestCoordinator<br/>one run at a time"]
    coordinator --> service["BacktestService"]
    service --> loader["BacktestDataLoader<br/>cache by feed, gap fills"]
    loader -- "GETs only" --> market["market data provider"]
    loader --> cache[("Postgres<br/>backtest cache")]
    service --> engine["BacktestEngine<br/>pure replay"]
    service --> db[("Postgres<br/>runs, cycles")]
    purge["BacktestCachePurgeJob<br/>start-up, then every 24 h"] --> cache
```

- **A run.** `POST /api/backtest/runs` takes one request of at most 16 KiB. A field it breaks is refused by name; the
  run is stored `running` with every input and assumption and answered 202 with its `Location`. It loads each
  ticker's daily bars through the cache, reporting `loading` progress, replays them with the engine (`simulating`),
  and stores the result: statistics, cycles with their legs, and the equity curve. A second start while one runs is
  409.
- **The event loop stays free.** Both the load and the simulation run in slices of about 10 ms and give the event
  loop back between them, so `/health`, a progress poll and a cancel are answered while a run works. The sliced
  simulation gives the same result as an uninterrupted one (NFR-5).
- **The cache (FR-13, D-21).** A load asks the provider only for the dates its feed and rate do not already cover,
  and writes once per contract, session and feed. Loads of one ticker run one at a time across processes, under a
  Postgres advisory lock; a load of another ticker does not wait. A gap the provider answers with no bars is not
  recorded as covered when it holds a weekday, so the next read asks again; the cost is one extra call on a weekday
  market holiday.
- **Cancel, failure and restart.** `POST /api/backtest/runs/{runId}/cancel` stops the run at its next check; it is
  stored `cancelled`, and a provider failure is stored `failed` with its reason, both with no partial result. Once a
  run starts storing how it ended, a cancel is a 409 and the run ends as stored. At start-up, runs a stopped process
  left `running` are closed `cancelled`; on `SIGTERM` a running run is stopped and stored `cancelled`.
- **Fills and cash (D-12).** The spread fraction (default 0.25) and commission per contract (default $0) are run
  settings; cash never goes negative. With no historical quotes a bar's close is taken as mid and
  `Backtest__SpreadPercent` applied, and the run states that assumption.
- **The cache purge.** `BacktestCachePurgeJob` deletes cached rows dated before today's New York date minus
  `Backtest__RetentionYears`, at start-up and every `Backtest__PurgeIntervalHours`.

### History

`src/options-wheel-dashboard-api/src/history/` (UC-3, FR-10, FR-12, FR-20).

```mermaid
flowchart LR
    caller["Dashboard or caller"] -- "GET /api/history<br/>?ticker, from, to" --> route["history route"]
    route --> service["HistoryService<br/>follow-up and measures"]
    service --> db[("Postgres<br/>candidates, cycles, put paths")]
    job["PutPathJob<br/>every 60 min"] --> reader["PutPathReader"]
    reader --> loader["backtest data cache"]
    loader -- "GETs only, once per bar" --> market["market data provider"]
    reader --> db
```

- **The route.** `GET /api/history` takes an optional `ticker` and New York dates `from` and `to` (`yyyy-MM-dd`, both
  inclusive). A bad or repeated value, or `to` before `from`, is a 400 naming the field. It reads the store and
  nothing else; the market is read by the job (T-10).
- **Follow-up.** Each put a scan showed is counted once, as the first scan showed it, and its stored path is walked to
  expiry under the rule set's cutoffs, on daily closes.
- **Measures.** Projected against realized return for linked closed cycles (FR-10), assignment rate by delta bucket,
  how the picks ended, and each cutoff's hit rate with the median change over `History__FollowingDays` trading days
  after it. A sample under 20 is flagged thin (FR-20).
- **The job.** `PutPathJob` reads at most `History__ReadBatch` puts every `History__ReadIntervalMinutes`, earliest
  expiry first, once a put's expiry is 16 days past, through the backtest data cache. A read with no bars is tried
  again a day later, three reads in all.

### Dashboard

`src/web` is a React application built by Vite and served by nginx.

- **Tabs.** `/` and any unknown path open Positions; Scanner, History and Backtest are `/scanner`, `/history` and
  `/backtest`. Each tab reads its data in a route loader and writes through a route action
  ([`CONVENTIONS.md`](CONVENTIONS.md) §3).
- **One key (D-17).** The page tries every call without a key and asks for one only after a 401. The key it is given
  is kept under one `localStorage` entry, `wheel-strategy-dashboard.api-key`, shared by every tab, and sent as
  `X-Api-Key`. A keyless API never shows the form.
- **The API's address.** `VITE_API_BASE_URL`, inlined at build time: empty is the page's own origin, and Compose
  builds the image with `http://localhost:5081`. The API's `CORS_ALLOWED_ORIGINS` must name the page's origin (D-16).
- **Two themes (D-19).** Wireframe and Terminal, Wireframe by default, kept under `wheel-strategy-dashboard.theme`.
- **Charts (D-20).** The price ladder, the sparklines, the equity curve and the History rate charts are drawn with
  `d3-scale` and `d3-shape`, each with an accessible name and a text alternative.

### HTTP edges

`src/options-wheel-dashboard-api/src/http-edges.ts` answers what happens around the routes the same way the .NET
implementation does, so a caller sees the same status, headers and body from either (contract:
[`INTERFACES.md`](INTERFACES.md) D.1):

- **No route.** A path some route serves under another method is a 405 with `Allow`; any other unknown path is an
  empty 404. `HEAD` is not served.
- **Case and trailing slashes.** Paths match whatever their case and with or without a trailing slash; query names
  bind whatever their case.
- **CORS preflight** is answered after the Host check and before the key, so a preflight, which carries no key, is
  answered rather than refused.
- **Problems.** Errors are `application/problem+json` (`type`, `title`, `status`, `detail`, and `errors` for a field
  error). A 401 challenges with `WWW-Authenticate: ApiKey`.
- **Body size.** A Positions body may be up to 30,000,000 bytes; a larger one is an empty 413. The scanner and
  backtest bodies are limited to 16 KiB.
- **Byte order marks (D-25).** Every JSON body is UTF-8, and one leading byte order mark is ignored; a second one, or
  a UTF-16 body, is refused under `body`.
- **OpenAPI document.** In Development only, `GET /openapi/v1.json` serves an OpenAPI 3.1 document of every route but
  `/health` and `/metrics`; outside Development it is an empty 404. A test fails when a route is served and not
  described, or described and not served.
- **Hosts (D-18).** In Development the API answers only loopback names and the Compose names
  (`wheelstrategydashboard.api`, `host.docker.internal`), unless a key is configured and `ALLOWED_HOSTS` replaces
  them. Outside Development an unset `ALLOWED_HOSTS` accepts every host, which a keyless start refuses. A request
  whose `Host` is not allowed is a 400.
- **Differences from the .NET implementation.** A refused `Host` is a problem document here, where .NET writes an HTML
  page; instants and decimals differ as *Instants on the wire* says; `GET /health` is this implementation's own.

### Instants on the wire

Every instant the API writes is ISO 8601 in UTC with milliseconds and a `Z`, `2026-12-04T20:54:33.000Z` (D-22),
through one helper, `utcInstant` (`src/options-wheel-dashboard-api/src/utc-instant.ts`). That holds for every JSON
field that names a moment (`startedAt`, `completedAt`, `quotedAt`, `nextRunAt`, `openedAt`, `closedAt`, `voidedAt`,
`filledAt`, `changedAt`, a price's `asOf`) and for each log line's `time`. An instant sent with an offset is the same
moment and is written back in UTC. A calendar date is not an instant and stays `YYYY-MM-DD`: an option's `expiry`, a
series' `date`, a cutoff's `firesOn`. Decimals are JSON numbers, so `5000.00` reads as `5000`.

### Database connections

The API holds one long-lived `pg.Pool`, shared by every route and job; the migrations run on a pool of their own that
lives only while they run. When the database drops a connection (a restart, a failover, an idle timeout), the pool
logs one `warn` line with the pool's name, whether the connection was idle or in use, and the error's type and code,
never its message, which can carry a host or a user name (NFR-2). The process keeps running: the next query opens a
new connection, and work that was running on the dropped one fails as any database error does. With the database
down, each query fails until it is back; the pool does not retry.

## Decision log

Every design decision has a `D-n`, defined here once and cited everywhere else, so `grep -rn "D-9\b" .` finds every
place it bears on. A reversal is a new row that names the one it supersedes. The numbers are shared with the .NET
implementation, so they are not consecutive.

| ID | Decision | Alternatives rejected, and why | Status |
|---|---|---|---|
| D-2 | **Provider.** Alpaca is the first market-data vendor, reached only behind the market-data provider interface: the scanner, the jobs and the backtest call the interface, never a vendor. Every value carries its source, freshness (`LIVE`, `DELAYED`, `SIMULATED`) and as-of time, a missing one is null, and a deterministic synthetic market implements the same interface and is the default with no Alpaca key (FR-16, FR-17, UC-5) | Calling Alpaca directly: it locks out other brokers. Tradier, Polygon or Schwab/IBKR first: no existing connection, and more authentication work | Accepted |
| D-3 | **Manual first.** Positions are entered by hand: the user records each leg of a trade already made at the broker, and the API checks it against the cycle (FR-8). Broker import comes later, behind the provider interface | Broker sync only: it blocks any use of Positions until sync is built. Both at once: it doubles the first Positions work | Accepted |
| D-4 | **Budget fit.** The user gives the cash available to secure one put (`cash` in the `ScanFilter` document, D-7). A ticker is listed only when at least one of its puts has 100 × strike ≤ cash, so a put whose collateral equals the cash exactly is listed; an optional minimum and maximum share price, both inclusive, narrow the list further. Each listed ticker shows its single best put: the highest projected annualized return (premium at the bid-ask mid ÷ collateral × 365 ÷ days to expiry, before fees) among the puts that meet every entry rule and fit the cash; a tie goes to the larger open interest, then the nearer expiry, then the lower strike, then the symbol, so the same chain always gives the same pick (FR-2, FR-3) | Not recorded | Accepted |
| D-5 | **A 15-minute poll in market hours.** The scan job repeats the newest run's filter every `Scanner__IntervalMinutes` (15 by default, 5 to 60), counted from the 09:30 open until the 16:00 close, New York time; before any scan has run, or with `Scanner__ScheduleEnabled=false`, it does nothing, and a scan on demand works either way. One scan runs at a time, and a second start is 409. Exchange holidays are not known, so a holiday is scanned like any weekday. A rate limit is retried `Scanner__RateLimitRetries` times with waits that start at `Scanner__RateLimitBackoffSeconds`, double, and stop growing at `Scanner__MaxBackoffSeconds`; then the run is stored `partial`, and the next run with the same filter reads from the ticker where it stopped, wrapping round to the top, so no part of the alphabet is starved | Real-time streaming quotes (OPRA): out of scope; the dashboard polls ([`REQUIREMENTS.md`](REQUIREMENTS.md) §5) | Accepted |
| D-6 | **Persist every scan.** Every candidate the scanner shows is stored with the inputs it was shown with, traded or not (FR-5). Candidates are kept for `ScanRetention__CandidateDays` days, 730 by default; a candidate a Wheel cycle is linked to is never purged (FR-10), and neither is a put path that candidate shows. The purge runs at start-up and every `ScanRetention__PurgeIntervalHours` hours (24), each delete limited to `ScanRetention__PurgeBatch` rows (100). A failed pass retries after a minute, doubling up to 15 minutes | Storing traded positions only: biased toward what was picked, and it makes assignment calibration and picks tracked forward impossible | Accepted |
| D-7 | **One filter document.** Everything a scan is asked with is one versioned `ScanFilter` JSON document (version 1): `cash` (required), `minSharePrice`, `maxSharePrice`, `ruleSetId` and `entry` overrides of the rule set's entry rules, each optional. Its JSON Schema is served at `GET /api/scanner/filter-schema`. The API refuses what the schema refuses, with a 400 naming each field, and a body over 16 KiB. The dashboard builds the same document from its form, validates it against the same bounds, and keeps the last one used in the browser so a reload restores it. Every stored run keeps the document it was given. A future natural-language filter (UC-6, not built) would produce this document and nothing else | Not recorded | Accepted |
| D-8 | **No order path.** The product reads market data and the user's own records only: no route, permission, provider method or job places, changes or cancels an order, even though Alpaca's API supports orders ([`REQUIREMENTS.md`](REQUIREMENTS.md) §1, FR-18) | Order entry through Alpaca: an order path would turn a read-only dashboard into a trading system, with the order-handling, credential and error-recovery obligations that brings, for no use case that needs it | Accepted |
| D-9 | **Storage.** Postgres 17 with Kysely; the migrations are in source (`src/options-wheel-dashboard-api/src/db/migrations/`) and applied at start-up in Development only. The connection string is `DATABASE_URL`, read from the environment by `config.ts`; Postgres runs in `compose.yaml` locally | SQLite: one file, and the scan job and the API write at the same time. File stores: History and Backtest need queries | Accepted |
| D-10 | **Backtest data.** The backtest reads the provider's historical daily bars: the underlying's bars and cash dividends, and the bars of each contract listed over the range, expired ones included, whose strike came within a configured band of the underlying's close. It solves each option bar's IV and delta itself, with European Black-Scholes from the bar's close, a configured risk-free rate and the dividends escrowed from the spot; a bar with no trades, or whose IV does not converge, is stored with none, never zero or the last value. With no historical option quotes, the close is mid and a configured spread (default 5%) applies, and the data states that assumption. Today's session is never cached, since its bar is not final. The European model reads an American option's early-exercise premium as volatility; prices are not adjusted for splits | A paid options-history vendor now: cost before the product is proven. The scanner's own snapshots only: empty for months | Superseded by D-21 (cache rule) |
| D-11 | **One rule model.** One `RuleSet` (the entry rules and the four cutoffs, FR-11) is what Positions measures its cutoffs against, what History measures, and what the backtest engine simulates. The Wheel math it rests on is pure functions | A separate backtest rule model: its results would not describe the rules the user actually trades. CSP-only rules: the covered-call leg is half the strategy | Accepted |
| D-12 | **Fill model.** A backtest sells at mid − 25% of the spread and buys back at mid + 25%, with no commission by default; both are run settings (`spreadFraction`, from 0 to 0.5, and `commissionPerContract`), stored with the run, and the spread is the configured percentage of mid, since the history has no quotes (D-10). No option is sold unless its premium is more than its commission, so a fee never takes cash below 0 | Fills at mid: they overstate returns where spreads are wide. The worst side, bid and ask: it understates them | Accepted |
| D-15 | **API keys with per-key permissions.** A caller presents a key in the `X-Api-Key` header; each key holds the [`REQUIREMENTS.md`](REQUIREMENTS.md) §2 permissions it lists, a missing or unknown key is 401 and a key without the permission 403. Keys are compared in constant time and never reach a response, log or metric (NFR-1, NFR-2). This implementation has one configured key, `WHEEL_API_KEY`, holding every permission, so it has no 403 | No auth, bound to localhost: one misconfigured port exposes the user's positions. OAuth or SSO: a single-user application has no identity provider to justify it. A key in the query string: it lands in access logs | Superseded by D-18 |
| D-16 | **The dashboard calls the API directly, with CORS.** The browser sends every request straight to the API's origin (`VITE_API_BASE_URL`, a public build argument). The API answers CORS for the origins in `CORS_ALLOWED_ORIGINS` alone (none by default, never a wildcard), without credentials; a preflight is answered before the key is checked. Locally Compose allows `http://localhost:5174` and `http://127.0.0.1:5174` ([`DEPLOYMENT.md`](DEPLOYMENT.md) §3) | An nginx proxy that forwards `/api`: one more hop to keep in step with every route. A proxy that adds the key from the environment: anyone who reaches the dashboard's port would hold the key. A wildcard origin: any page the user opens could call the API with a key it learns | Superseded by D-17 |
| D-17 | **One key for every tab.** The dashboard stores one key under `wheel-strategy-dashboard.api-key` in `localStorage`, so it lasts across browser sessions, and *Forget key* removes it. The page tries a call with no key and shows the key form only after a 401. The dashboard still calls the API directly, with the CORS policy of D-16 | A separate key kept only in each tab's memory, which D-16 recorded | Accepted |
| D-18 | **If no API key is configured, one is not required.** With `WHEEL_API_KEY` unset or blank the API starts without requiring a key, in any environment, and logs a warning naming the environment; outside Development that line is fatal-level and says the API is OPEN. A configured key is required on every route but `/metrics`. While keyless, the API refuses to start outside Development unless `ALLOWED_HOSTS` is an explicit list with no `*`; in Development it answers loopback and the Compose names only. `ALLOWED_HOSTS` is a defence against DNS rebinding, not access control: anyone who can reach the listening address can send an allowed name. While keyless, a write (`POST`, `PUT`) needs `X-Correlation-Id`, and an `Origin` that is present must be an allowed CORS origin; a key presented to a keyless API is refused with 401. A deployed instance with no key is open | Requiring a key in every environment, which D-15 recorded | Accepted |
| D-19 | **Two themes, Wireframe by default.** The header offers Wireframe and Terminal; the choice is stored under `wheel-strategy-dashboard.theme` in `localStorage`, and a storage event keeps other tabs on the same choice. An inline script sets `data-theme` before the app loads. Both themes are CSS custom properties on the same components, and the `SIMULATED` badge and the placeholders keep a contrast of 4.5:1 or more in both | A copy of each screen per theme. Following the operating system's colour setting | Accepted |
| D-20 | **Charts are drawn with d3.** The price ladder, the sparklines, the equity curve and the History rate charts import `d3-scale` and `d3-shape`, not the `d3` package. Labels are HTML at 12px, so a stretched chart does not scale the type; a positive rate that would round to 0% is written `<1%` | Drawing the charts by hand | Accepted |
| D-21 | **The backtest cache fills only the missing dates, and its key names the provider.** This supersedes D-10's load-whole rule. A request calls the provider only for dates no matching load covers, including a gap between two loads, and a read matches a straight load of that same request, feed and rate. The key is `synthetic` or `alpaca` with its feeds, and a dividend is stored for that feed. Rows older than 3 years, the longest backtest range, are purged daily. History and the scanner read completed sessions through the cache; live quotes are not stored. Their option bars have no rate, so a backtest at any rate solves those bars again | Keeping the load-whole rule | Accepted |
| D-22 | **Every API timestamp is ISO 8601 in UTC, ending in `Z`.** One helper writes every instant a route returns in UTC with milliseconds and `Z` (`2026-12-08T15:15:00.000Z`). A request may still send any offset. Calendar dates stay `yyyy-MM-dd`, and the store is unchanged (NFR-4) | The offset form `+00:00`: valid ISO 8601, but not one form | Accepted |
| D-25 | **JSON bodies are UTF-8, and one leading byte order mark is ignored.** A second mark, a mark that is not first, or a UTF-16 body is refused with a 400 under `body`, and a field name that escapes a lone surrogate is refused as not text, so a body reads the same over HTTP and from its text | Decoding UTF-16 by its byte order mark: one more encoding to test on every route, for no caller that sends one | Accepted |

D-1, D-13, D-14, D-23 and D-24 concern how the product is developed and published, or only the .NET implementation,
and are not listed. A decision whose alternatives were not written down when it was made says so in that column.

## Threat model

The findings published with this copy, with their status. IDs are shared with the .NET implementation and never
reused, so the numbers are not consecutive.

| ID | Finding | Component | Severity | Status |
|---|---|---|---|---|
| T-1 | The API serves every route without authentication | API | Medium | 🟡 Mitigated: with `WHEEL_API_KEY` set, every route but `/metrics` needs it in `X-Api-Key` (NFR-1). With none set the API is open by design (D-18), on 127.0.0.1 only under Compose (NFR-6) |
| T-2 | An Alpaca key is not scoped to market data: whoever holds the key the adapter reads can place orders through Alpaca's Trading API | API; the Alpaca key in its environment | High | 🟡 Mitigated: the adapter sends only seven `GET`s to two configured hosts and has no order method (D-8); use a paper-account key; the key is never logged ([`INTERFACES.md`](INTERFACES.md) A, [`CONVENTIONS.md`](CONVENTIONS.md) §11) |
| T-3 | No secret detection or SAST scan runs automatically, so a committed credential or an injection pattern is caught only by review | Build | Medium | ⬜ Open |
| T-4 | Postgres is published on `127.0.0.1:5433` with a password login, so any process on the machine can try the `wheel` login | `postgres` service ([`compose.yaml`](compose.yaml)) | Low | 🟡 Mitigated: published on 127.0.0.1 only (NFR-6). Residual: the local password is in `compose.yaml`; change it before the database holds anything but synthetic data |
| T-5 | A key does more than the caller should be able to do | API | Medium | 🟡 Mitigated: the one key is compared in constant time and never logged. Residual: it holds every permission (NFR-1 is Partial), it has no expiry or rotation tooling, and on loopback it travels in plain HTTP until TLS comes with a deployed environment ([`CONVENTIONS.md`](CONVENTIONS.md) §12) |
| T-6 | An API key leaks through the API's own output: a log line, a startup error, a response or a metric | API | High | 🟡 Mitigated: no code logs a key; refusals carry a fixed body; metric labels are bounded (NFR-2). Residual: `.env` holds the key in plain text (git-ignored) |
| T-7 | `GET /metrics` answers without a key, so anyone who reaches the port reads request counts and latencies per route | API | Low | 🔀 Accepted: a scraper holds no key here, the labels are bounded (NFR-7), and NFR-6 keeps the port on 127.0.0.1. The .NET implementation requires a key on `/metrics` |
| T-9 | A scan reads the market for every optionable ticker, so whoever can start scans can spend the vendor's rate limit or quota, and the scheduled scan repeats the filter started last | API (`scanner/`) | Low | 🟡 Mitigated: one scan runs at a time and a second start is 409; a rate limit is backed off with bounded waits and then ends the run `partial`; the body is a schema-checked `ScanFilter` of at most 16 KiB. A scan only reads (D-8) |
| T-10 | The put-path job reads the market for every scanned put once it has expired, so a long backlog of stored candidates could spend the vendor's rate limit or quota on its own | API (`history/`) | Low | 🟡 Mitigated: no route starts it, and the History route reads no market data; each put is read once (one with no bars at most twice more, a day apart); one pass every `History__ReadIntervalMinutes` reads at most `History__ReadBatch` puts; a provider error skips that put until the next pass, logged by its kind only (NFR-2). `History__ReadEnabled=false` turns it off. The scan-retention purge drops a path with the last candidate that shows it ([`DEPLOYMENT.md`](DEPLOYMENT.md) §3) |

Status: ⬜ Open · 🟡 Mitigated (named control, not fixed) · ✅ Fixed (the test or change that proves it) ·
🔀 Accepted (the decision that accepts the risk).

## Performance baselines

**No baseline has been run.** The one performance requirement, NFR-8, measures the scan job, which is built but not
yet measured.

| Requirement | Scenario | p50 | p95 | p99 | Date |
|---|---|---|---|---|---|
| NFR-8 | One scheduled scan, synthetic provider | — | — | — | not run |
| NFR-8 | One scheduled scan, Alpaca provider | — | — | — | not run |

**Method, so later runs compare:** the duration is the stored run's finish minus its start, not request latency; one
scheduled scan at a time with no other API load; `compose.yaml` with the release image; the synthetic market with a
fixed, recorded seed (NFR-5), then the Alpaca provider; the first run after start recorded apart from the steady
state.
