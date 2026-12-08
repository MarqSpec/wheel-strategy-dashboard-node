# Wheel Strategy Dashboard

A read-only dashboard for the Wheel options strategy. It scans optionable stocks that fit a cash budget, tracks
Wheel cycles and their exit levels, measures how accurate its own figures have been, and backtests the rules.

It is a single-user application the investor runs on their own machine: a Node.js API (Fastify) and a React dashboard
under `docker compose`, reading market data from Alpaca or, with no key, a deterministic synthetic market, and
keeping its records in Postgres 17. **Nothing in it can place, change or cancel an order** (D-8), paper included: the
investor trades at their own broker.

It was ported from a .NET version of the same product and is kept in step with it. Code comments call that
version "the wheel" where they say what this one matches or does differently.

> [!NOTE]
> **What is built.** The Positions, Scanner, History and Backtest tabs and the API routes behind them, API-key
> access with one configured key, the Alpaca and synthetic market-data providers, the data model, and the Wheel math
> with its one shared rule model, all tested. Rule sets are kept through the API's `/api/rules` routes; the dashboard
> has no Rules tab yet. What is still partial is in [`REQUIREMENTS.md`](REQUIREMENTS.md) §4.

## At a glance

**How it fits together**: the browser, the dashboard, the API and Postgres on your machine under `docker compose`,
and the market-data provider. The browser loads the dashboard and calls the API directly, with CORS (D-16).

![Diagram: a browser loads the dashboard; the API, its domain modules, its market-data module and Postgres 17 run on the investor's machine under docker compose with every port on 127.0.0.1; the market-data module reads Alpaca market data over HTTPS, or a synthetic market with no key; the browser calls the API directly with the API key, through CORS; nothing places, changes or cancels an order](images/architecture.svg)

**One Wheel cycle**: the steps the dashboard is built around, from a cash-secured put to the shares being called away.

![Diagram: from cash, sell a cash-secured put; if it expires or is bought back, start again; if it is assigned, hold 100 shares per contract and sell covered calls, each expiring or bought back until one is called away, which sells the shares at the call's strike and closes the cycle](images/wheel-cycle.svg)

Screenshots of the four tabs are to come.

## Documents

| Document | What it covers |
|---|---|
| [`REQUIREMENTS.md`](REQUIREMENTS.md) | Users and permissions, use cases (`UC-n`), requirements (`FR-n`, `NFR-n`), what is out of scope, the glossary |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | The system, the packages and how they depend on one another, the major components, the decision log (`D-n`), the threat model (`T-n`) and performance baselines |
| [`INTERFACES.md`](INTERFACES.md) | The Alpaca market-data interface, Postgres, and the HTTP surface the API exposes |
| [`DEPLOYMENT.md`](DEPLOYMENT.md) | Configuration, first run, images, deploying, rolling back and versioning |
| [`OBSERVABILITY.md`](OBSERVABILITY.md) | What each service exposes: metrics, health and logs |
| [`CONVENTIONS.md`](CONVENTIONS.md) | The stack, coding and testing standards, configuration, security and versioning rules the code follows |

The code cites these by section (`DEPLOYMENT.md §3`, `CONVENTIONS.md §8.1`) and by ID (`FR-5`, `D-15`).

## Repository layout

| Path | What's there |
|---|---|
| `src/options-wheel-dashboard-api/` | The HTTP API: the routes, API-key access, configuration, the composition root (`app.ts`, `main.ts`), the Wheel ledger and rules, the scanner, history and backtest, the market-data providers (`market-data/`) and the Kysely migrations (`db/`) |
| `src/web/` | The React + TypeScript (Vite) dashboard, served by nginx |
| `src/tests/integration-tests/` | The integration tier (Vitest): the application against a real Postgres |
| `scripts/` | `check-versions.sh` (one version everywhere), `deploy.sh` (the hosting hook), `smoke-check.sh`, and their tests in `scripts/tests/` |
| [`Dockerfile`](Dockerfile) · [`compose.yaml`](compose.yaml) | The API image, and the local stack with Postgres, published on 127.0.0.1 only |
| `images/` | The diagrams in this README |
| [`.env.example`](.env.example) | The names of the variables the API reads; copy it to `.env` to run the API from the shell |

## Prerequisites

- **Docker** with Compose, for the local stack. Nothing else is needed to run it.
- To build outside a container: **Node.js 24** with Corepack, which runs the pnpm version pinned in `package.json`
  (pnpm 12.8.1).

## Build, run and test

In short: install with `pnpm install --frozen-lockfile`, build with `pnpm run build`, test with `pnpm test` (and the
integration tests with Postgres running), and check formatting and lint with `pnpm run format` and `pnpm run lint`.
The details follow.

**With Docker**, the same images that ship:

```bash
docker compose up --build                       # the API, the dashboard and Postgres 17, on 127.0.0.1
docker compose --profile test build unit-tests  # the unit tests, inside the image build
```

The API is on `http://localhost:5081` and the dashboard on `http://localhost:5174`. Positions is the first tab and
the default view. Compose needs no `.env`: it runs the API without a key (D-18) on the synthetic market, so nothing
leaves the machine.

**With Node.js**, from the repository root:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm run build
pnpm test                          # the unit tier, the event-loop timing tests on their own, then the dashboard's tests
pnpm run test:integration:none     # the integration tests that need no database
docker compose up -d postgres
DATABASE_URL=postgres://wheel:wheel@127.0.0.1:5433/wheel pnpm run test:integration   # the whole integration tier
DATABASE_URL=postgres://wheel:wheel@127.0.0.1:5433/wheel pnpm run test:integration:timing   # its timing test, on its own
```

To run the API on its own, in Development (where it applies its migrations at start-up), on port 5081:

```bash
export NODE_ENV=development PORT=5081
export DATABASE_URL=postgres://wheel:wheel@127.0.0.1:5433/wheel
export CORS_ALLOWED_ORIGINS=http://localhost:5174
export WHEEL_API_KEY="$(openssl rand -hex 32)"   # optional: unset, the API serves without a key (D-18)
node src/options-wheel-dashboard-api/dist/main.js
curl -H "X-Api-Key: $WHEEL_API_KEY" http://localhost:5081/api/scanner/filter-schema
```

**The dashboard**, against that API:

```bash
VITE_API_BASE_URL=http://localhost:5081 pnpm --filter web run dev   # http://localhost:5174
```

**Checks:**

```bash
pnpm run format                   # prettier --check
pnpm run lint                     # ESLint over the API and oxlint over the dashboard, warnings are errors
pnpm run build                    # type-check and production build
pnpm run test:coverage            # the unit tier with line coverage
pnpm run test:timing              # the event-loop timing tests, on their own
bash scripts/check-versions.sh    # every package carries the one version
```

## API keys

With `WHEEL_API_KEY` set, every route but `/metrics` needs that key in the `X-Api-Key` header: no key or a wrong
one is 401 (D-15, NFR-1). The key holds every permission ([`REQUIREMENTS.md`](REQUIREMENTS.md) §2). It comes from the
environment ([`DEPLOYMENT.md`](DEPLOYMENT.md) §3), is held in memory only as a hash, and is never printed or logged.
With no key the API serves without one (D-18); the dashboard asks for the key after a 401.

## Market data

With no Alpaca key the API uses a seeded synthetic market (`SyntheticMarket__Seed`): the same seed gives the same
market, and every value is labelled simulated. With `Alpaca__KeyId` and `Alpaca__SecretKey` set (both or neither),
it reads Alpaca's market-data API; free Alpaca options data is labelled delayed. Use a **paper-account** key: an
Alpaca key is not scoped to market data ([`ARCHITECTURE.md`](ARCHITECTURE.md) T-2), though this code declares no
order call. The interface is in [`INTERFACES.md`](INTERFACES.md) Interface A.

## Releases

Every package carries one SemVer version, the `VERSION` file, held together by `scripts/check-versions.sh`. Images
are tagged by that version only. How to build, deploy, smoke-check and roll back a release is
[`DEPLOYMENT.md`](DEPLOYMENT.md) §5–§13.

## Licence

Copyright 2026 Adam Marquette. All rights reserved: see [`LICENSE`](LICENSE).
