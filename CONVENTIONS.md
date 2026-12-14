# Conventions

The stack and the rules the code follows. Section numbers (`§3`, `§5`, `§8.1`, `§12`) are cited from the code, so
they are kept stable.

The primary interface is an HTTP/JSON API built with Fastify and hosted by `options-wheel-dashboard-api`; the React
dashboard (`src/web`) is its one caller. §3 and §5 govern the services behind it: the Wheel ledger, the scanner, the
backtest and the market-data providers.

## 1. Runtime and language

**Node.js and the API**

- Node.js 24 (LTS) everywhere: locally and in the image (`node:24-alpine`), declared in the root `package.json`
  `"engines"`.
- pnpm is the only package manager. The root `package.json` pins it in `"packageManager"` (pnpm 12.8.1), and
  Corepack runs exactly that version (`corepack enable`). No `npm install`, no second lock file.
- TypeScript `strict`, plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`,
  `noFallthroughCasesInSwitch` and `verbatimModuleSyntax`, declared once in
  [`tsconfig.base.json`](tsconfig.base.json). ES modules (`"type": "module"`, `module: "nodenext"`); the root
  `tsconfig.json` references every package and `tsc -b` builds them in dependency order.
- ESLint with `typescript-eslint`'s `strictTypeChecked` rules and Prettier for formatting, both configured once at
  the root, with `--max-warnings 0`. A disabled rule says why on the same line.

**TypeScript and React**

- Node.js 24 builds the dashboard, locally and in its image.
- TypeScript `strict` plus `noUncheckedIndexedAccess`, `noImplicitOverride` and `noFallthroughCasesInSwitch`;
  `tsc -b` is part of `build`, so a type error fails the build.
- React 19, function components and hooks only, built by Vite.
- oxlint (`src/web/.oxlintrc.json`) with the `react`, `typescript` and `jsx-a11y` plugins, the rules of hooks as
  errors, and `--max-warnings 0`. A disabled rule says why on the same line.

## 2. Dependencies

Every dependency has a stated purpose and a known licence, and every version is pinned once for the whole
repository.

- **The workspace is the solution, and `pnpm-lock.yaml` is the one version file.** `pnpm-workspace.yaml` lists the
  packages (the API and `src/web`); each package's `package.json` names only what it imports, and shared development
  tools live once in the root [`package.json`](package.json). The committed lock pins every package, direct and
  transitive. Install with `pnpm install --frozen-lockfile`, which fails when a manifest changed without re-locking;
  add or bump with `pnpm add <pkg> --filter <package>` (or `-w -D` for a root tool), never by editing the lock.
  pnpm's strict `node_modules` means a package can import only what it declares.
- Runtime packages are `dependencies`; everything used only to build or test is `devDependencies`.
- **Audit:** `pnpm audit --prod --audit-level low` over everything that ships. An advisory is fixed by a bumped
  version, or a `pnpm.overrides` entry in the root `package.json` naming the advisory it resolves, **never** an
  ignore list.
- **Licences:** `pnpm licenses list --prod`.

Main API packages: Fastify with `@fastify/cors` and `@fastify/helmet`; zod for parsing at the boundary; Kysely with
`pg` for Postgres and its migrations; undici for the outbound calls (§5); pino for logging (§7); OpenTelemetry's
metrics SDK with the Prometheus exporter for `/metrics`. Tests use Vitest with `@vitest/coverage-v8`.

On the frontend: react, react-dom, react-router (data mode; never `react-router-dom`), zod (response validation),
d3-scale and d3-shape for the charts, vite with `@vitejs/plugin-react`, typescript and oxlint, and for tests vitest,
jsdom, Testing Library and msw.

## 3. Coding standards

- **The interface is thin.** A route validates and maps its arguments, calls one service and maps the result (§4).
  Business rules and persistence live in modules that never import Fastify.
- **Parse, don't validate:** raw arguments become domain primitives (typed values) at the boundary, through a zod
  schema; types are inferred from the schemas (`z.infer`), so the check and the type cannot disagree.
- **Errors:** catch the narrowest error you can act on, never swallow one, and let it propagate when the caller
  cannot recover. At the boundary a failure becomes a categorized result (§4.3); a caller never sees a raw error, a
  stack trace, a secret or sensitive data.
- **No secrets in source or config files** (§6), and no sensitive data in logs, errors or telemetry (§7).
- **Concurrency-safe:** routes and shared services are stateless where possible, with no shared mutable state
  without synchronization.
- **Additive extension:** a new capability is a new service function plus a new route, not a rewrite.
- **Fluent interfaces are preferred** where a library offers them (Kysely's query builder, zod's schema chains), and
  our own builders return the object they configure. This is a preference for how code is written, never for which
  package to pick.
- **Wrap a third-party package behind our own module** where it is used in more than one place. The wrapper has its
  own unit tests against the real package, pinning the behaviour the code relies on (a default, a format, an error
  type), so an upgrade that changes it fails the unit tier (§8.1).

**Node.js and the API**

- No `any`: `unknown` and narrowing at a boundary; every request body, query, header and external payload is parsed
  before a handler uses it.
- **Dependencies are passed in.** `createApp(deps)` takes the services, the logger and the clock, and handlers close
  over them. No module-level singletons for services, no I/O at import, no global mutable state; tests call
  `createApp()` with fakes.
- `async` all the way and nothing unhandled: no floating promises (`@typescript-eslint/no-floating-promises`), no
  callback API where a promise one exists, and every outbound call carries an `AbortSignal`.
- Discriminated unions with exhaustive `switch`es (a `never` default); `as const` objects or string-literal unions
  instead of `enum`. `readonly` properties and `ReadonlyArray` by default.
- Graceful shutdown: `main.ts` closes the server on `SIGTERM`, so a container stop drains in-flight requests.
- Package wrappers are modules of plain functions; never patch a library's prototype or augment its module
  declarations.

**TypeScript and React**

- No `any`: `unknown` and narrowing at a boundary; no `!` assertion or `as` cast a type guard could replace. Every
  response is parsed with zod before the app uses it.
- Immutability by default; state is replaced, never mutated. Discriminated unions for state, with an exhaustive
  `switch`. `useEffect` only synchronizes with something outside React, with its cleanup and an `AbortController`.
- Routing is React Router in data mode: one `createBrowserRouter` in `router.tsx`, every route inside `RootLayout`
  and under `RootErrorBoundary` (§7). Route data comes from loaders; mutations go through route actions.
- Semantic elements before ARIA; every control has an accessible name. No `dangerouslySetInnerHTML` unless
  sanitized by a named library on the line above; user text is rendered as text.
- One component per file, `PascalCase.tsx`, its test beside it as `PascalCase.test.tsx`; hooks are `useThing.ts`.

## 4. The HTTP interface

### 4.1 Transport and host

- HTTP/JSON on Fastify in the API image (port 8080 in the container; Compose publishes it on `127.0.0.1:5081`).
  Standard output carries diagnostics only (§7).
- Startup fails fast: configuration is read once and checked before the server listens, so a key without its
  secret, a non-https Alpaca URL, an unknown feed, or a keyless start outside Development with no explicit
  `ALLOWED_HOSTS` stops the API before it serves, with the reason on its output and a non-zero exit.
- Two artifacts ship, the API image (from the root [`Dockerfile`](Dockerfile), non-root) and the dashboard image
  (from `src/web/Dockerfile`, unprivileged nginx). Both carry the one repository version (§14) and are released
  together.

### 4.2 Interface design

- Routes are grouped per use case (`/api/scanner`, `/api/positions` and `/api/rules`, `/api/history`,
  `/api/backtest`). Path segments are lower-case kebab-case nouns; JSON properties are camelCase. The full route
  table is [`INTERFACES.md`](INTERFACES.md) D.1.
- **The HTTP method states the side effect truthfully.** `GET` never writes; `POST`, `PUT` and `DELETE` change only
  the user's own records (legs, cycles, rule sets, runs). **No route places, changes or cancels an order** (D-8,
  FR-18).
- Arguments are untrusted (§11). Anything that must be trusted comes from the host or the dependencies passed to
  `createApp()`, never from an argument.
- Results are typed; every list is bounded by a `limit` with a documented default and a hard maximum.
- A JSON request body is UTF-8, and one leading byte-order mark is ignored (D-25), by the document's own parse rather
  than the body reader, so a document reads the same over HTTP and from its text. A second mark, or one anywhere
  else, is not JSON.

### 4.3 Errors

- A categorized failure is an RFC 9457 problem response (`application/problem+json`): `Validation` → 400 (an
  illegal Wheel transition is one), `NotFound` → 404, `Conflict` → 409 (a scan or a run already in progress). Domain
  errors map to it in one place (`positions/problems.ts`). The message states the category and what to do, and carries no secret,
  sensitive data or stack trace.
- A missing or wrong API key is 401, and says nothing about which key is configured (NFR-1).
- Any other error escaping a route is a bug: it is logged with its type, and the fix is to categorize it.

### 4.4 Cancellation and time

Every route derives an `AbortSignal` from its request and passes it to every awaited call. Outbound calls carry
timeouts (§5); an operation that cannot finish in its budget ends as a categorized failure rather than holding the call open.

### 4.5 Registration

The surface is registered explicitly in `createApp()` (`app.ts`), one router per concept, never by scanning a
folder.

### 4.6 Sample and template code

Template code the solution started from is not part of the product. It is removed once the first real capability
replaces it; none is left.

## 5. Outbound calls and resilience

- **HTTPS only**; a non-https base address is rejected. Server certificate validation stays on (§11).
- Every outbound call goes through one named resilience policy per external system: a timeout per attempt; retry
  only on transient faults (5xx, 408, timeouts, network) with exponential backoff and jitter, never on
  authentication failures; 429 retried with backoff, honouring `Retry-After`; and a circuit breaker.
- On exhaustion, degrade deterministically: return what is known, marked partial, or a categorized failure. Never
  fabricate, never fail silently.
- **The API:** one client module per external system. For Alpaca that is
  `src/market-data/alpaca/alpaca-http.ts`, the only HTTP exit: it refuses any method but `GET` and any host or path
  outside its allowlist before a socket exists, attaches the credential and refuses to send without one, and holds
  the retry, the `Retry-After` handling and the circuit breaker ([`ARCHITECTURE.md`](ARCHITECTURE.md) *Market
  data*). Call sites never build a URL or call `fetch` directly.
- **The frontend's calls.** The dashboard calls only its own backend. One API module, `src/web/src/api/client.ts`,
  wraps `fetch` (base URL, the API key, `AbortSignal.timeout(…)`, the zod parse, the §4.3 categories); components
  never call `fetch`. A mutation is never retried automatically.

## 6. Configuration

- **Environment variables are the primary channel** for settings and secrets. Locally, [`compose.yaml`](compose.yaml)
  sets the API's environment itself; to run the API from the shell, export the names
  [`.env.example`](.env.example) lists (a git-ignored `.env` copied from it, loaded with `set -a; . ./.env; set +a`). Every setting
  is listed in [`DEPLOYMENT.md`](DEPLOYMENT.md) §3.
- Credentials and endpoints never live in source or shipped configuration. A secret is never logged, echoed in an
  error or returned in a result (§11).
- **The API:** `config.ts` and each feature's options module read `process.env` once, at startup, into typed,
  checked objects passed to `createApp()`, so misconfiguration fails before the server listens. A blank value counts
  as unset. Defaults live in code; `.env` files are for local development only, never baked into the image.
- **Frontend:** everything a frontend is built with is public. Vite inlines `VITE_*` into the bundle, so those hold
  only public values (the API base URL), **never a secret, a key or a token**. They are parsed once in `config.ts`.

## 7. Logging and observability

- pino everywhere, JSON to standard output: one logger created in `main.ts` and passed to `createApp()`, child
  loggers for context. Library modules take a logger argument and never create one. Each line's `time` is ISO 8601
  UTC with a `Z`, the form of every instant the API writes ([`ARCHITECTURE.md`](ARCHITECTURE.md) *Instants on the
  wire*).
- **Structured logging only:** an object of named fields, then a constant message, never a template string. Log
  `error.name`, never `error.message`, because a message can echo the data it failed on.
- **Never log a credential, an API key, a bearer token or an `Authorization` header**, at any level. Argument values
  and result content are user data and are not logged.
- Metric labels and span tags are bounded, enum-like values (an operation name, an outcome category), never a user,
  a record id or free text ([`OBSERVABILITY.md`](OBSERVABILITY.md)).
- If a use case requires recording which record was accessed, that goes to a dedicated audit logger
  (`logger.child({ stream: "access-audit" })`), the one place an identifier is expected.
- **Frontend:** no `console.*` in shipped code. Each route's error boundary shows a categorized message (§4.3), never
  a stack trace (`src/web/src/routes/RootErrorBoundary.tsx`).

## 8. Testing

Two tiers: unit (§8.1) and integration (§8.2). In every tier: Arrange-Act-Assert, one behaviour per test,
**synthetic data only**, and each test guards a named failure mode (a boundary, an invariant or a regression).
A test's source holds nothing card-, phone- or secret-shaped: synthetic credentials come from the package's
`src/test/credentials.ts` (`src/web/src/test/credentials.ts` for the dashboard), long numbers are numeric literals
with `_` separators (`String(3_000_000_000)`), and long digit strings are written in groups of three and joined by
`ungroupDigits`. The golden fixtures write every run of ten or more digits that way, and the tests read them
through `readGolden` (`src/options-wheel-dashboard-api/src/test/golden.ts`), which joins the groups before
`JSON.parse`.

**The API.** Vitest's `expect`; `describe("<function or route>")` with `it("should <result> when <condition>")`.
[`vitest.config.ts`](vitest.config.ts) defines the `unit`, `integration` and `integration-none` projects.

**Frontend.** Vitest with Testing Library and `user-event`, MSW at the network boundary; `describe("<Component>")`
with `it("should <result> when <condition>")`; queries by role, label or text, never a CSS class.

### 8.0 Test-first

Unit tests are written before the implementation (red, green, refactor), and a bug fix starts with a failing test
that reproduces it. The critical paths carry high-rigour suites, with every branch and failure mode tested: API-key
authentication on every route (NFR-1); the absence of any order path (D-8, FR-18); the Wheel money math, meaning
collateral and the budget fit, premium net of fees, cost basis, breakeven and annualized return (FR-2, FR-11); the
cutoff evaluation that says a rule has fired (FR-9); the backtest fill model and its determinism (FR-14, NFR-5); and
the freshness label on every market value, since delayed data shown as live misleads the user (FR-17).

### 8.1 Unit tests

`*.test.ts` beside the module each covers: every external dependency faked, **no network, database or file I/O**,
deterministic and fast. Routes are tested through the real application built in process by `createApp()` and driven
with Fastify's `inject`. Booting the real host is allowed **only** when the property it guards exists only in the
composition: where logs go, the registration list, or startup validation. Every public function and route is
covered, including invalid arguments, not-found, timeouts, empty results, cancellation and degraded paths. Line
coverage is collected here (`pnpm run test:coverage`) and is informational only. The tests that measure how long
the API holds the event loop run on their own, after the tier and without coverage, so nothing else in the run
stretches what they measure: `vitest.config.ts` lists them in the `timing` and `integration-timing` projects
(`pnpm run test:timing`, `pnpm run test:integration:timing`); `pnpm test` runs the unit timing project too. The `test` stage of the
`Dockerfile` runs this tier: `docker build --target test .`.

### 8.2 Integration tests

`src/tests/integration-tests/`: the real application against real dependencies, with nothing under test faked. A
file's name says what it needs:

- `*.deployment-none.test.ts` needs nothing but a child process or a loopback peer:
  `pnpm run test:integration:none`.
- `*.staging.test.ts` needs a Postgres reached through `DATABASE_URL` (`docker compose up postgres` locally); it
  creates throwaway databases and drops them, and warns when a database's connections were slow to leave (a pool a
  test never ended). `pnpm run test:integration` runs both kinds, with `--silent=false` so a passing run shows that
  warning.

A file without one of those two suffixes never runs. Tests that start the application go through
`support/app-server.ts`, which reads `APP_SERVER_COMMAND`, the full command that starts it, and defaults to building
from source (`node src/options-wheel-dashboard-api/dist/main.js`); set it to a `docker run` of an image to test the
exact image that would ship. Each file gets its own free port as `PORT` (`APP_PORT` pins one). Tests are idempotent.

## 9. Repository layout

The workspace root holds `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json`,
`tsconfig.json`, `eslint.config.js`, `vitest.config.ts`, `.prettierrc.json` and `VERSION`. Each backend package is
`src/options-wheel-dashboard-<name>/` with its own `package.json`, `tsconfig.json` (the editor's and the linter's
view, tests included) and `tsconfig.build.json` (what `tsc -b` emits to `dist/`, tests and the test-only helpers in
`src/test/` excluded). The dashboard is
`src/web/`, with `src/api/` (the one module that calls the backend), `src/components/`, `router.tsx`, `routes/` and
`config.ts`. The integration tier is `src/tests/integration-tests/`.

**Dependencies point inward:** the host references the modules behind it; business logic never imports the web
framework. The projects and how they depend on one another are in [`ARCHITECTURE.md`](ARCHITECTURE.md).

## 10. Quality checks

These are the checks a build server should gate on, each a script in the root `package.json`:

- `pnpm install --frozen-lockfile` (the lock matches every manifest).
- `pnpm run format` (`prettier --check .`) and `pnpm run lint` (ESLint over the API, oxlint over the dashboard, both
  `--max-warnings 0`).
- `pnpm run build` (`tsc -b`, then the dashboard's `vite build`).
- `pnpm test` (the unit tier, its timing tests and the dashboard's tests), `pnpm run test:coverage`,
  `pnpm run test:timing` and `pnpm run test:integration:none` (§8.2).
- `pnpm audit --prod --audit-level low` and the licence check (§2).
- **Security:** secret detection over the whole tree and SAST over `src/`, blocking on any finding.
- **One version:** [`scripts/check-versions.sh`](scripts/check-versions.sh) (§14).

## 11. Security

- **Least reach.** No route exposes a general file, shell, SQL or HTTP capability. The API runs as the image's
  non-root user with only what Compose gives it: its Postgres login and, when configured, the Alpaca key and secret.
- **An Alpaca key is not scoped to market data**: the same key can place orders through Alpaca's trading API, so the
  only thing keeping the product read-only is D-8 in code. The adapter calls only the `GET` endpoints listed in
  [`INTERFACES.md`](INTERFACES.md) A.2, and refuses any other verb, host or path before a socket exists. **Use a
  paper-account key**: market data is the same for paper and live keys, and a leaked paper key cannot move money.
- **Arguments are untrusted:** validate, parse into domain primitives, never build a query, path or command by
  concatenation. Kysely binds every value as a parameter.
- **Stored content is data, never instructions**; the application never acts on the content it stores or returns.
- **Making a route less safe** (a read-only one that starts writing) is a breaking change (§14).
- **Secrets never appear** in logs, errors, results, telemetry or error messages; redact at the boundary.
- **Outbound traffic is HTTPS** with certificate validation on (§5).
- **Synthetic or demo data only** in development and test; never real personal or account data anywhere.

## 12. Transport, authentication and environments

- **Nothing is public:** `compose.yaml` publishes every port on `127.0.0.1` only (NFR-6). Traffic stays on loopback
  as plain HTTP; TLS is required the moment anything is served beyond localhost. The dashboard reaches the API
  cross-origin, with CORS for the origins in `CORS_ALLOWED_ORIGINS` only (D-16). The API answers only the host names
  `ALLOWED_HOSTS` lists.
- **One API key**, `WHEEL_API_KEY`, holds every permission (NFR-1). Every request presents it in the `X-Api-Key`
  header; the API holds it only as a SHA-256 hash and compares in constant time. `/metrics` is anonymous. With no key
  configured the API serves without one (D-18), and then refuses a write that lacks `X-Correlation-Id` or comes from
  an origin outside `CORS_ALLOWED_ORIGINS`, and refuses a key it was not given. There is no sign-in, OAuth, SSO or
  MFA, and no identity provider.
- **Environments:** locally, Compose runs the same images that ship. With no Alpaca key the API runs the synthetic
  provider (FR-16). Staging and production are not running yet; when they are, they run the same image by version,
  and only staging is seeded, with synthetic data ([`DEPLOYMENT.md`](DEPLOYMENT.md) §8).

## 13. Interface documentation

- The OpenAPI document is built from the application's own route definitions (`src/openapi/`), never written by
  hand, and served in Development at `/openapi/v1.json` ([`INTERFACES.md`](INTERFACES.md) D.1).
- Description text is for the caller: what the route does, its limits and its side effects. Anything true only of
  the code goes in a `//` comment. [`INTERFACES.md`](INTERFACES.md) describes the interfaces the code implements.

## 14. Versioning (SemVer)

- **One version for the repository**, in the root `VERSION` file, starting at `0.1.0`. Every workspace package's
  `package.json` `"version"` equals it, changed in the same commit.
  [`scripts/check-versions.sh`](scripts/check-versions.sh) enforces that, and that the committed version is a
  plain `X.Y.Z` with no pre-release suffix.
- **Commits follow Conventional Commits**, and the type is the bump signal: `fix:` → patch, `feat:` → minor, `!` or
  `BREAKING CHANGE:` → major.
- **The interface decides the bump.** Removing or renaming a route or parameter, adding a required parameter,
  narrowing an accepted value, changing a result's shape, or making a route less safe is breaking, and a major bump.
  Adding a route, an optional parameter or a result field is minor. While the version is `0.x`, a breaking change
  may ride a minor bump.
- **Images are tagged by version**, `:X.Y.Z`, with the same value in their `org.opencontainers.image.version` label;
  a commit hash is only the `org.opencontainers.image.revision` label. A released version (git tag `vX.Y.Z`) is never
  rebuilt: bump first. Rolling back is deploying an earlier `:X.Y.Z`
  ([`DEPLOYMENT.md`](DEPLOYMENT.md) §9).
