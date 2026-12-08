# Requirements

What the Wheel Strategy Dashboard was built to do, and for whom. Use cases are `UC-n`, functional requirements
`FR-n` and non-functional requirements `NFR-n`; the code cites these IDs. Each requirement's status says what the
code does today: **Built**, **Partial** (built and tested, with a part still missing) or **Proposed** (not built
yet). A `D-n` in brackets names the design decision behind a requirement and a `T-n` a threat; both are listed in
[`ARCHITECTURE.md`](ARCHITECTURE.md).

**The system is read-only.** It reads market data and the investor's own records, and it never places, changes or
cancels an order (FR-18, D-8).

**Where it stands today.** Built: the market-data providers (Alpaca and a synthetic market), the data model, the
Wheel math with its shared rule model, API-key access with one configured key, the Positions routes that record
cycles and legs by hand, the Scanner routes that scan on demand and every 15 minutes in market hours, the History
route with its accuracy measures, the Backtest's cached data, its engine and its run routes, and the dashboard's
four tabs (Positions, Scanner, History and Backtest) over them.

## 1. Purpose

A read-only Wheel strategy dashboard: scan optionable stocks within a cash budget, track Wheel cycles and their exit levels, measure accuracy and backtest the rules.

The **Wheel** is an options strategy run on one underlying at a time: sell a **cash-secured put**; if it is
**assigned**, hold the shares and sell **covered calls** against them until the shares are **called away**; then
start again (*Glossary*, below). The dashboard supports the investor who runs it. It finds the optionable US stocks
and ETFs whose put the investor's cash can secure (UC-1), tracks each cycle the investor records with its cost
basis and exit levels (UC-2), measures how accurate the dashboard's own figures have been (UC-3), and replays the
investor's rules over past data (UC-4). Without a vendor key it runs on a deterministic synthetic market (UC-5).

It is a single-user application the investor runs on their own machine: a browser dashboard (`src/web`)
over an HTTP API (`src/options-wheel-dashboard-api`), which reads market data through one provider interface (Alpaca
first) and stores its records in Postgres ([`ARCHITECTURE.md`](ARCHITECTURE.md);
[`CONVENTIONS.md`](CONVENTIONS.md) §4, §12).

**Principles every requirement below relies on.**

1. **No order path** (D-8). The product reads market data and the user's own records only. It never places,
   changes or cancels an order, even though Alpaca supports orders: the user buys the underlying and sells
   premium themselves, at their broker (FR-18).
2. **Every score shows its inputs, and nothing is worded as a recommendation to buy.** A ranking, a "best" put
   or a projected return is shown with the figures it was computed from, and the copy says what a figure *is*,
   never what the user should *do* (FR-19).
3. **Delayed or simulated data is always labelled.** Every market value carries its freshness — `LIVE`,
   `DELAYED` or `SIMULATED` — and its as-of time, and the dashboard shows the label wherever the data is not
   live. Free Alpaca options data is `DELAYED`; the synthetic market is `SIMULATED` (FR-17).
4. **Every statistic shows its sample size, and a sample under 20 is flagged as thin.** No figure is called an
   edge, a grade or a forecast (FR-20).

## 2. Users and permissions

**Users** are people or programs that use the dashboard. Each holds a set of **permissions**, each granted with a
**scope**.

Access is decided by **API key** when one is configured: every request then presents a key, and the key holds a set
of permissions (NFR-1, D-18). **Built today: one configured key, `WHEEL_API_KEY`, which holds every permission
below**; the per-permission keys and the groups are not built yet (NFR-1 is **Partial**). **Nothing is implied by a role name or a group
name**: a key can do exactly what its permissions list, and no permission includes another. The product is
single-user, so every permission's **scope is the whole instance**, the one investor's data; there is no narrower
scope (per ticker, per cycle) and grants are not inherited. **No permission places, changes or cancels an
order** (D-8).

| Permission | Allows |
|---|---|
| `scanner:read` | Read scan runs and their candidates, and query them with a `ScanFilter` (UC-1); read the rule sets a scan used |
| `scanner:run` | Start a scan on demand and pause or resume the scheduled scan job: the scan job's admin surface (UC-1) |
| `positions:read` | Read legs and Wheel cycles with their cost basis, breakeven and cutoff levels, and the rule sets they use (UC-2) |
| `positions:write` | Record, edit and close legs and cycles, and link a position to the scan candidate it came from (UC-2) |
| `rules:write` | Create and change rule sets, the entry rules and cutoffs that Positions, History and Backtest share (UC-2, UC-3, UC-4) |
| `history:read` | Read the accuracy measures, per ticker and overall (UC-3) |
| `backtest:read` | Read past backtest runs and their results (UC-4) |
| `backtest:run` | Start and cancel a backtest run, and load the historical data it needs (UC-4) |

UC-5 needs no permission of its own: synthetic mode is the server's configuration, not something a caller
switches, and every permission above works the same under it.

**Permission groups.** A group is a convenience for issuing a key, not a role: a key issued from a group holds
that group's permissions and nothing else.

| Group | Permissions |
|---|---|
| **Read-only** | `scanner:read`, `positions:read`, `history:read`, `backtest:read` |
| **Owner** | every permission in the table above |

**Typical users**, described by what they hold, not as roles:

| ID | User | Typically holds |
|---|---|---|
| **U-1** | **Maintainer**: the investor running the Wheel, who buys the underlying and sells the options themselves | **Owner** |

## 3. Use cases

Each use case gets a stable ID (`UC-n`) that issues cite.

| ID | As a… | I want to… | So that… |
|---|---|---|---|
| UC-1 | Maintainer (`scanner:read`, `scanner:run`) | **Scanner:** list the optionable US stocks and ETFs whose cash-secured put my available cash can secure, each with the best put under my entry rules, every input it was chosen on, and its price and liquidity history | I can pick the puts I sell myself from a short list I can afford, seeing why each one is there |
| UC-2 | Maintainer (`positions:read`, `positions:write`, `rules:write`) | **Positions:** record each leg of my Wheel by hand, grouped into cycles, and see each open cycle's premium to date, cost basis, breakeven and where its cutoff levels sit against the current price | I know where every cycle stands and which of my own rules has fired, without the dashboard telling me what to do |
| UC-3 | Maintainer (`history:read`) | **History:** see how accurate the dashboard has been — projected against realized return, assignment rate by delta at entry, every scan candidate followed to expiry, and how often each cutoff fired — per ticker and overall, each with its sample size | I can judge how far to trust the dashboard's figures |
| UC-4 | Maintainer (`backtest:read`, `backtest:run`, `rules:write`) | **Backtest:** replay the whole Wheel under a rule set over chosen tickers and dates within a cash budget, with its fill and data assumptions stated | I can see how my rules would have behaved before I trade them |
| UC-5 | Maintainer (any permission) | **Synthetic mode:** run every tab on a deterministic synthetic market, labelled `SIMULATED`, when no vendor key is configured | the product can be developed, demonstrated and tested without market-data credentials or real data |

- **UC-6 is reserved** for the LLM filter: a model turns the user's words into the scanner's `ScanFilter`
  document and nothing else (D-7). It is later, not planned.

## 4. Requirements

Functional requirements are `FR-n`, non-functional `NFR-n`. Each names the use case it serves and what the code
does today: **Built**, **Partial** (built and tested, with a part still missing) or **Proposed** (not built yet).

| ID | Requirement | Serves | Status |
|---|---|---|---|
| FR-1 | **Universe.** The scanner considers the US stocks and ETFs the provider marks optionable; no index options | UC-1 | Built |
| FR-2 | **Budget fit (D-4).** The user enters available cash; a ticker is listed only when at least one put strike satisfies 100 × strike ≤ cash, with an optional minimum and maximum share price on top | UC-1 | Built |
| FR-3 | **Best put per ticker.** For each listed ticker the best cash-secured put under the rule set's entry rules is chosen (defaults: 30–45 DTE, put delta 0.20–0.30, open interest ≥ 100, spread ≤ 10% of mid, all configurable) and returned with every input it was chosen on | UC-1 | Built |
| FR-4 | **Refresh (D-5).** A background job scans every 15 minutes during market hours; no streaming. A rate limit backs off without dropping the run silently, and a run that could not finish is stored and shown as partial | UC-1 | Built |
| FR-5 | **Every scan is kept (D-6).** Every scan run and every candidate it showed is stored with the inputs it was shown with, traded or not | UC-1, UC-3 | Built |
| FR-6 | **One filter document (D-7).** Scanner filters are one versioned, schema-validated `ScanFilter` document the API accepts; the dashboard builds the same document and restores the last one used on reload | UC-1 | Built |
| FR-7 | **Scanner tab.** Each row shows ticker, price, strike, expiry, DTE, delta, premium, collateral, annualized return, open interest, spread %, a sparkline of 90 daily closes and a liquidity sparkline (option volume, open interest, spread %); rows sort, and the empty and error states are shown | UC-1 | Built |
| FR-8 | **Legs entered by hand (D-3).** The user records sell CSP, buy to close, roll, expire, assignment, sell covered call, called away and shares sold. A cycle opens with its first cash-secured put and closes when the shares are called away or sold; an illegal transition (a covered call with no shares) is refused with a typed error. Every trade stays on record: a mistaken leg or cycle is marked void, never deleted, and can be restored, an edit keeps the leg's earlier terms, and each void and restore of a cycle is kept as its history | UC-2 | Built |
| FR-9 | **Cycle levels.** Each open cycle shows its entry price, premium to date, cost basis, breakeven, current price and the four cutoff levels of its rule set, with which have been hit and the rule that fired; nothing tells the user what to do. Closed cycles show their realized return | UC-2 | Built |
| FR-10 | **Linked to its scan.** A position can be linked to the scan candidate it was opened from, so projected and realized results can be compared | UC-2, UC-3 | Built |
| FR-11 | **One rule model (D-11).** A `RuleSet` holds the entry rules (DTE range, delta range, minimum open interest, maximum spread %) and four cutoffs: profit-take at X% of max profit (default 50%), roll at N DTE (default 21), roll when the strike is tested, and stop where the loss exceeds M × premium collected (default 2×). Positions, History and Backtest read the same `RuleSet` | UC-2, UC-3, UC-4 | Built |
| FR-12 | **Accuracy measures.** Per ticker and overall: projected against realized annualized return for each closed linked cycle; assignment calibration, the actual assignment rate per delta-at-entry bucket (for example 0.15–0.20, 0.20–0.25, 0.25–0.30); picks tracked forward, every stored candidate followed to expiry (expired worthless, assigned, or would have hit a cutoff); and each cutoff's hit rate with what the price did over the following N days. The History tab filters by ticker and date range | UC-3 | Built |
| FR-13 | **Backtest data (D-10, D-21).** Option and underlying daily bars are loaded from the provider once and cached. The cache key names the provider that served the bars and the dividends (`synthetic`, or `alpaca` and its feeds). Rows older than a configured window, 3 years by default (the longest range one backtest covers), measured from today's New York date, are purged and the coverage is trimmed with them. History and the scanner read completed sessions through this cache; a live quote or today's session is not cached. A later request calls the provider only for the dates that key does not already cover, including a gap between two loads. A read of a request matches loading that same request on its own, for that feed and rate, even while a load of the same ticker at another rate runs beside it. IV is solved with Black-Scholes from the bar close, with a configured risk-free rate and the dividends from corporate actions, and delta follows from it; a bar whose IV does not converge, or with no trades, is stored as unknown, never as zero or the last value. Without historical quotes the bar close is taken as mid and a configured spread (default 5%) applied, and the run is labelled with that assumption | UC-4 | Built |
| FR-14 | **Backtest engine (D-12).** Simulates CSP entry, profit-take, roll, stop, expiry, assignment, covered calls and called away under a `RuleSet` within a cash budget. Assignment happens at expiry only, when the option is in the money (early assignment is not modelled, and the run says so); dividends are credited while shares are held; fills sell at mid − a fraction of the spread and buy at mid + the same fraction, plus a configured commission per contract; the fraction is a run setting, 25% by default. The same inputs give the same result, and the run stores its inputs, its data range and every assumption applied | UC-4 | Built |
| FR-15 | **Backtest tab.** A form sets tickers, date range, cash, rule set and fill-model settings; a run shows progress and can be cancelled. Results show the per-cycle list, equity curve, total and annualized return, max drawdown and assignment count, with sample sizes and every assumption; past runs are listed and reopen | UC-4 | Built |
| FR-16 | **Synthetic provider.** A synthetic market, deterministic from a seed, implements the same provider interface as Alpaca and is the default when no Alpaca key is configured; everything it returns is `SIMULATED` | UC-5 | Built |
| FR-17 | **Provenance on every value.** Every market value carries its freshness (`LIVE`, `DELAYED`, `SIMULATED`) and as-of time, and a missing value is null, never zero. The dashboard shows a `DELAYED` or `SIMULATED` badge wherever the data is not live | UC-1, UC-2, UC-4, UC-5 | Built |
| FR-18 | **No order path (D-8).** No route, permission, provider method or job places, changes or cancels an order | UC-1, UC-2, UC-3, UC-4, UC-5 | Built |
| FR-19 | **Scores show their inputs.** Every score, rank or projection the dashboard shows comes with the inputs it was computed from (on hover in a table), and no copy is worded as a recommendation to buy, sell or act | UC-1, UC-2, UC-3, UC-4 | Built |
| FR-20 | **Sample sizes.** Every statistic shows its sample size; a sample under 20 is visibly flagged as thin; no figure is called an edge, a grade or a forecast | UC-3, UC-4 | Built |
| NFR-1 | **API keys (D-15, D-18).** When a key is configured, every route requires one holding the route's permission (§2): a missing or unknown key is 401, a key without the permission is 403, and neither response says which keys exist. With no key configured the API serves without one, in every environment, and logs a warning naming the environment. Keys come from the environment through the zod-parsed `config.ts`, are compared in constant time, and are stored hashed if persisted. In Development the key is read from `.env` like every other secret (`.env.example` lists it empty); the API never prints or logs a key. The synthetic provider (UC-5) still runs without an Alpaca key ([`CONVENTIONS.md`](CONVENTIONS.md) §6, §12) | UC-1, UC-2, UC-3, UC-4, UC-5 | Partial |
| NFR-2 | **No secret or personal data in output.** No API key, vendor key or secret, header or token appears in logs, traces, metrics, errors or results; diagnostic output holds no user data; development and tests use synthetic data only ([`CONVENTIONS.md`](CONVENTIONS.md) §7, §11) | UC-1, UC-2, UC-3, UC-4, UC-5 | Built |
| NFR-3 | **Resilient provider calls.** Every call to a market-data vendor has a timeout, retries transient failures with jittered backoff and sits behind a circuit breaker; a rate-limit or authentication failure maps to a typed error, and on exhaustion the work degrades deterministically (a partial scan, an unknown value), never to a fabricated value ([`CONVENTIONS.md`](CONVENTIONS.md) §5) | UC-1, UC-2, UC-4 | Built |
| NFR-4 | **Exact money, unambiguous time.** Money is an exact base-10 `Decimal`, never floating point; times are UTC instants (`Date`, stored as `timestamptz`); every option leg stores underlying, strike, expiry, right, contracts, premium per share, fees and fill time | UC-1, UC-2, UC-3, UC-4 | Built |
| NFR-5 | **Deterministic.** The same backtest inputs give the same result, and the synthetic provider gives the same market for the same seed | UC-4, UC-5 | Built |
| NFR-6 | **Runs on the investor's machine.** Every service runs under `compose.yaml` with its ports published on 127.0.0.1 only; nothing is reachable from the network ([`CONVENTIONS.md`](CONVENTIONS.md) §12) | UC-1, UC-2, UC-3, UC-4, UC-5 | Built |
| NFR-7 | **Observable.** The API exposes Prometheus metrics at `GET /metrics`, with bounded labels only ([`CONVENTIONS.md`](CONVENTIONS.md) §7; [`OBSERVABILITY.md`](OBSERVABILITY.md)) | UC-1, UC-2, UC-3, UC-4, UC-5 | Built |
| NFR-8 | **A scan fits its interval.** A scheduled scan finishes before the next one is due, and a run still going when the next is due is not overlapped by it. The time budget is TBD — the first measured scan run on the synthetic and Alpaca providers decides it | UC-1 | Proposed |

## 5. Out of scope

- **Placing, changing or cancelling orders**, through Alpaca or any broker (FR-18, D-8).
- **Investment advice.** No figure is worded as a recommendation, an edge, a grade or a forecast (FR-19, FR-20).
- **Broker position sync**: positions are entered by hand first, and import comes later, behind the provider
  interface (FR-8, D-3); later, not planned.
- **Other brokers and data vendors**, for now: Alpaca is the first vendor (FR-16; D-2).
- **The LLM filter**, beyond reserving UC-6 (§3).
- **A buy-and-hold benchmark** for the backtest (FR-15); later, not planned.
- **Index options** (FR-1).
- **Real-time streaming quotes** (OPRA): the scan polls every 15 minutes (FR-4, D-5).
- **Early assignment** in the backtest (FR-14).
- **User accounts, sign-in, SSO and multi-user data separation**: one investor, API keys only (NFR-1, §2).

## Glossary

Figures are per share unless they say otherwise; one option contract covers **100 shares**, and `contracts` is the
number of contracts in a leg.

| Term | Means | Formula |
|---|---|---|
| **Wheel** | The strategy this product supports: sell a cash-secured put; if assigned, hold the shares and sell covered calls until they are called away; start again | — |
| **Wheel cycle** | One pass of the Wheel on one underlying, from its first cash-secured put until the shares are called away or sold, or the last put expires unassigned | — |
| **Leg** | One recorded option or share event in a cycle: sell CSP, buy to close, roll, expire, assignment, sell covered call, called away, shares sold | — |
| **CSP** (cash-secured put) | Selling a put while holding enough cash to buy the shares at the strike if assigned | collateral = 100 × strike × contracts |
| **Covered call** | Selling a call against shares already held, 100 shares per contract | — |
| **Assignment** | The put buyer exercises: the seller buys 100 × contracts shares at the put's strike. The backtest assigns only at expiry, when the put is in the money (FR-14) | shares bought = 100 × contracts |
| **Called away** | The call buyer exercises: the shares are sold at the call's strike, which closes the cycle | proceeds = 100 × call strike × contracts |
| **Roll** | Buying back an open option and selling another on the same underlying, usually later and often at another strike, recorded as one leg | net credit = premium sold − premium paid − fees |
| **Premium** | An option's price per share: received when selling, paid when buying back | credit = premium × 100 × contracts − fees |
| **DTE** (days to expiry) | Calendar days from the as-of date to the option's expiry | DTE = expiry date − as-of date |
| **Delta** | How much the option's price moves for a $1 move in the underlying, from the vendor or computed with Black-Scholes. A put's delta is negative; ranges here are absolute values (0.20–0.30). It is often read as a rough chance of expiring in the money; the dashboard never presents it as a forecast | Black-Scholes put delta = e^(−qT) × (N(d₁) − 1), with dividend yield q and T in years |
| **IV** (implied volatility) | The volatility at which the Black-Scholes price equals the option's observed price: mid, or the bar close in the backtest (FR-13) | solve BS(σ) = observed price for σ |
| **IV rank** | Where today's IV sits within its range over a lookback window L. L is TBD — no requirement uses IV rank yet, so the first issue that shows it decides L (252 trading days is the usual convention) | IV rank = (IV − min IV over L) ÷ (max IV over L − min IV over L) × 100 |
| **Open interest** | The number of contracts of an option series still open at the end of the previous session | — |
| **Mid** | The midpoint of the bid and the ask | mid = (bid + ask) ÷ 2 |
| **Spread %** | The bid-ask spread as a share of mid | spread % = (ask − bid) ÷ mid × 100 |
| **Max profit** | For a sold option, the premium received; the profit-take cutoff fires at X% of it | profit-take when buy-back price ≤ premium × (1 − X%) |
| **Cost basis** (per share) | What the shares cost net of every premium the cycle has collected — puts, calls and rolls, net of fees and buy-backs | cost basis = assignment strike − (net premium collected in the cycle, in dollars) ÷ (100 × contracts) |
| **Breakeven** (per share) | The underlying price at which the cycle neither gains nor loses | before assignment: strike − net premium per share; after assignment: the cost basis |
| **Annualized return on capital** | A sold put's premium as a yearly rate on the collateral it ties up, premium and collateral in dollars. For a covered call the capital is **proposed**, not yet decided: the collateral the shares tied up at assignment, 100 × assignment strike × contracts, so a cycle's put and calls are measured on one capital. Premium is the credit net of fees | annualized return = premium ÷ collateral × 365 ÷ DTE |
| **Cutoff** | One of a rule set's four exit levels: profit-take, roll at N DTE, roll when the strike is tested, stop at M × premium collected (FR-11) | stop when loss > M × premium collected |
| **`LIVE` · `DELAYED` · `SIMULATED`** | A value's freshness: current vendor data, vendor data published late (free Alpaca options data), or the synthetic market (FR-17) | — |
| **Thin sample** | A statistic computed from fewer than 20 observations, flagged as such (FR-20) | n < 20 |
