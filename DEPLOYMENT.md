# Deployment

How to configure, run, build, deploy and roll back the Wheel Strategy Dashboard. Section numbers (`§3`, `§10`) and
the sections *Versioning* and *Promotion flow* are cited from the code. Metrics and health are in
[`OBSERVABILITY.md`](OBSERVABILITY.md).

## 1. What runs

| Service | Built from | Port | Purpose |
|---|---|---|---|
| API | [`Dockerfile`](Dockerfile) | 8080 | The Fastify API (`src/options-wheel-dashboard-api`) |
| web | [`src/web/Dockerfile`](src/web/Dockerfile) | 8080 | nginx serving the built React dashboard |
| Postgres | `postgres:17`, pulled | 5432 | The database ([`ARCHITECTURE.md`](ARCHITECTURE.md) D-9); the `postgres` service in [`compose.yaml`](compose.yaml) locally |
| `unit-tests` (compose profile `test`) | the `test` stage of [`Dockerfile`](Dockerfile) | — | Runs the unit tests while the stage builds; local only |
| Alpaca market-data API | external | — | Market data, only with both Alpaca keys; outbound HTTPS only ([`INTERFACES.md`](INTERFACES.md) Interface A) |

Locally, Compose publishes the API on `127.0.0.1:5081`, the dashboard on `127.0.0.1:5174` and Postgres on
`127.0.0.1:5433`.

## 2. Invariants

Each must hold in every environment; the failure beside it is what you see when it breaks.

| Invariant | When it breaks |
|---|---|
| **Nothing places an order** (D-8): no component calls an order, position or account endpoint of a broker, paper included | No symptom at run time. The adapter refuses any request outside its list of `GET`s ([`INTERFACES.md`](INTERFACES.md) A.2), and review is the catch |
| **Every published port is bound to `127.0.0.1`** (NFR-6) | The API, the dashboard or Postgres answers from another machine on the network |
| **One image, every environment**: the host runs the `:X.Y.Z` that was built, never a rebuild (§5, §11) | The Railway adapter fails a deployment that runs another digest |
| **Secrets come from the environment**, never from source or the image (`.env` locally) | A committed value is caught only by review ([`ARCHITECTURE.md`](ARCHITECTURE.md) T-3) |
| **With no API key configured the API serves without one** (D-18) | Start-up logs a warning naming the environment; outside Development it is fatal-level and says the API is OPEN, and the API refuses to start unless `ALLOWED_HOSTS` is an explicit list with no `*` |
| **The container listens on 8080**, plain HTTP, as a non-root user; stdout carries diagnostics only | The published port answers nothing, or the host's health check fails |

## 3. Configuration

The API reads its settings from the environment through a zod-parsed `config.ts`
([`CONVENTIONS.md`](CONVENTIONS.md) §6). Locally, [`compose.yaml`](compose.yaml) sets the first four;
[`.env.example`](.env.example) lists every name the API reads. A blank value is the same as unset and keeps the
default; a value out of range stops the start.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `NODE_ENV` | no | `production` | `development` serves the OpenAPI document, applies the migrations at start-up and restricts hosts to the local names (D-18) |
| `HOST` / `PORT` | no | `127.0.0.1` / `8080` (the image sets `0.0.0.0`) | Where the API listens |
| `DATABASE_URL` | for every data route | unset | The Postgres connection string. Unset, only `/health`, `/metrics` and the filter schema are served |
| `WHEEL_API_KEY` | no | unset | The one API key. Set, every route but `/metrics` needs it in `X-Api-Key`; unset, the API is keyless (D-18) |
| `ALLOWED_HOSTS` | when keyless outside Development | unset | `;`-separated host names the API answers; no `*` while keyless (D-18) |
| `CORS_ALLOWED_ORIGINS` | for the dashboard | none | `,`-separated exact origins the browser may call from (D-16) |
| `Alpaca__KeyId` / `Alpaca__SecretKey` | no | unset | A paper-account Alpaca key. Both set: Alpaca; neither: the synthetic market (T-2) |
| `Alpaca__DataBaseUrl` / `Alpaca__TradingBaseUrl` | no | Alpaca's data and paper hosts | [`INTERFACES.md`](INTERFACES.md) A.1 |
| `Alpaca__StockFeed` / `Alpaca__OptionFeed` | no | `iex` / `indicative` | The feeds read, and so the freshness label ([`INTERFACES.md`](INTERFACES.md) A.5) |
| `Alpaca__AttemptTimeout` / `Alpaca__RetryDelay` | no | `00:00:10` / `00:00:02` | Per-attempt timeout and retry base, as `hh:mm:ss` |
| `SyntheticMarket__Seed` | no | `20261129` | The synthetic market's seed (NFR-5) |
| `Scanner__ScheduleEnabled`, `__IntervalMinutes`, `__RateLimitRetries`, `__RateLimitBackoffSeconds`, `__MaxBackoffSeconds` | no | `true`, 15, 2, 5, 60 | The scheduled scan and its rate-limit waits (D-5) |
| `ScanRetention__CandidateDays`, `__PurgeEnabled`, `__PurgeIntervalHours`, `__PurgeBatch` | no | 730, `true`, 24, 100 | The scan-candidate purge (D-6) |
| `Backtest__RiskFreeRate`, `__SpreadPercent`, `__StrikeBandPercent` | no | 0.04, 5, 30 | How the backtest's bars are solved and priced (D-10, D-12) |
| `Backtest__RetentionYears`, `__PurgeEnabled`, `__PurgeIntervalHours` | no | 3, `true`, 24 | The backtest-cache purge (D-21) |
| `History__FollowingDays`, `__ReadEnabled`, `__ReadIntervalMinutes`, `__ReadBatch` | no | 10, `true`, 60, 100 | The History measures and the put-path job (T-10) |

The ranges are in [`.env.example`](.env.example). The dashboard has one build-time setting, `VITE_API_BASE_URL`,
the API's origin, inlined into the bundle (empty is the page's own origin).

The release steps (§9, §10) read these, wherever you run them:

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DEPLOY_PROVIDER` | no | unset | `railway`, `azure` or `kubectl`. Unset: `scripts/deploy.sh` warns that nothing was deployed and succeeds |
| `IMAGES` | for `railway` | `ghcr.io/<GITHUB_REPOSITORY>`, lower case | The images to deploy, space-separated, without a tag |
| `RAILWAY_TOKEN` | when the provider is `railway` | — | A Railway project token scoped to the environment. `scripts/deploy.sh` sends it in a request header and never prints it |
| `RAILWAY_ENVIRONMENT_ID` | no | unset | The Railway environment the token must be scoped to; unset, it must be named after the environment deployed to |
| `DEPLOY_POLL_SECONDS` / `DEPLOY_POLL_ATTEMPTS` | no | `10` / `60` | How the Railway adapter waits for each deployment |
| `AZURE_CONTAINER_APP` | when the provider is `azure` | — | Container App base name; the adapter appends `-<environment>` |
| `KUBE_DEPLOYMENT` | when the provider is `kubectl` | — | Deployment to restart; the namespace is the environment |
| `STAGING_URL` / `PRODUCTION_URL` | when a provider is set | unset | Base URL of the smoke check. Missing once a provider is set: `scripts/smoke-check.sh` fails |
| `HEALTH_PATH` | no | `/` | Path appended to the smoke URL. `/metrics` answers without a key, so it suits a keyed API |

## 4. First run

**Locally, with no credentials (synthetic market).** Only Docker is needed; Node.js 24 and pnpm are needed only to
build and test outside a container.

1. `cp .env.example .env` if you want to set anything; Compose needs nothing from it to start.
2. `docker compose up --build` builds the API and the dashboard from source and starts them with Postgres. The API
   waits for Postgres's health check and starts keyless, in Development.
3. Check it: `curl http://127.0.0.1:5081/health` and `curl http://127.0.0.1:5081/api/scanner/filter-schema` answer
   200, and the dashboard is at `http://127.0.0.1:5174`.
4. The schema: nothing to run. Compose starts the API in Development, which applies the Kysely migrations at start-up
   (D-9).

**With a key.** Set `WHEEL_API_KEY` for the `api` service (`openssl rand -hex 32`) and restart; the dashboard asks for
it after the first 401 and keeps it in the browser (D-17).

**Against Alpaca.** Set `Alpaca__KeyId` and `Alpaca__SecretKey` for the `api` service to a paper-account key and
restart.

**A hosted environment.** None is set up yet. When you create one: one service per image (§10); on the API service
only, `WHEEL_API_KEY`, `DATABASE_URL` and, optionally, the Alpaca key, all as secrets, `ALLOWED_HOSTS` set to the
API's host name and `CORS_ALLOWED_ORIGINS` to the dashboard's exact origin; the dashboard image built with
`VITE_API_BASE_URL` set to the API's public URL (D-16); a Postgres 17 beside it with the migrations applied (outside
Development the API does not apply them, §7); TLS in front of anything served beyond localhost
([`CONVENTIONS.md`](CONVENTIONS.md) §12). Then set the smoke check's variables: `STAGING_URL` or `PRODUCTION_URL`, the
environment's base URL, and `HEALTH_PATH`.

## 5. Images

Each release builds every image **once**, tagged with the version `X.Y.Z` (*Versioning*, below), and deploys that
exact image. The host never builds from source: it pulls the tag `scripts/deploy.sh` names and runs it.

```bash
VERSION=$(bash scripts/check-versions.sh --print)
REVISION=$(git rev-parse HEAD)
REGISTRY=ghcr.io/<owner>      # your own registry
docker build -f Dockerfile --target runtime \
  --build-arg VERSION=$VERSION --build-arg REVISION=$REVISION \
  -t $REGISTRY/wheel-strategy-dashboard-node:$VERSION .
docker build -f src/web/Dockerfile --target runtime \
  --build-arg VERSION=$VERSION --build-arg REVISION=$REVISION \
  --build-arg VITE_API_BASE_URL=https://<the API's host> \
  -t $REGISTRY/wheel-strategy-dashboard-node-web:$VERSION .
docker push $REGISTRY/wheel-strategy-dashboard-node:$VERSION
docker push $REGISTRY/wheel-strategy-dashboard-node-web:$VERSION
```

`docker build --target test -f Dockerfile .` runs the unit tests inside the build ([`CONVENTIONS.md`](CONVENTIONS.md)
§8.1), and `docker build --target test -f src/web/Dockerfile .` lints and tests the dashboard. Both images run as a
non-root user on port 8080 and carry the version and revision as OCI labels.

## 6. Rolling forward and back

```bash
# point the environment's tag at a known-good X.Y.Z and redeploy (§9, §10)
for img in $IMAGES; do docker buildx imagetools create --prefer-index=false --tag "$img:staging" "$img:1.3.0"; done
bash scripts/deploy.sh staging 1.3.0     # production: the same with "production"
```

Locally there is nothing to roll: check out the commit and run `docker compose up --build` again. The local
Postgres keeps no volume, so `docker compose down` removes its records.

## 7. Known quirks

| Symptom | Cause | Fix |
|---|---|---|
| Outside Development the data routes fail with missing tables | The API applies the migrations at start-up only in Development (D-9), and nothing else in this repository applies them | Apply them before the first start: run the API once against that database with `NODE_ENV=development` and `DATABASE_URL` set, then stop it |
| Outside Development a keyless API exits at start-up | `ALLOWED_HOSTS` is unset or holds `*` (D-18) | Set `ALLOWED_HOSTS` to the API's host names, or set `WHEEL_API_KEY` |
| Every route but `/metrics` answers 401 | A key is configured and the request has none or the wrong one; or no key is configured and the request sends one | Send the configured key, or none to a keyless API |
| A keyless `POST` or `PUT` answers 403 | A keyless write needs `X-Correlation-Id`, and its `Origin`, when present, must be in `CORS_ALLOWED_ORIGINS` (D-18) | Send the header; the dashboard does |
| A request answers 400 `This host is not in ALLOWED_HOSTS.` | In Development only loopback and the Compose names are answered; elsewhere the list in `ALLOWED_HOSTS` | Call a listed name, or list the host. A Prometheus scrape target named `api` is not on the Development list ([`OBSERVABILITY.md`](OBSERVABILITY.md) §1) |
| The scanner, positions and backtest routes are 404 | `DATABASE_URL` is unset, so they are not mounted | Set `DATABASE_URL` (§3) |

## 8. Production

There is no production environment yet. What is fixed:

- **Pinned:** production runs `:production`, which points at the very digest `:staging` ran (§11); a rollback goes to
  `:production-previous`. Node.js (`engines` and the base images), pnpm (`packageManager`) and every dependency
  (`pnpm-lock.yaml`) are pinned too.
- **What differs from local:** `NODE_ENV` is not `development`, so `/openapi/v1.json` is not served, the API does not
  apply migrations at start-up, and a keyless start needs an explicit `ALLOWED_HOSTS`.
- **Market data:** a paper-account Alpaca key, or none for the synthetic market (T-2).

## 9. Deploying and rolling back

A release to an environment is, in order:

1. Copy what runs now to `:<environment>-previous`, when `:<environment>` already exists. The first deploy of an
   environment has none.
2. Point `:<environment>` at the digest you built (§11).
3. Run `bash scripts/deploy.sh <environment> <version>` and then `bash scripts/smoke-check.sh <environment>`, which
   needs `STAGING_URL` or `PRODUCTION_URL` to answer 2xx on `HEALTH_PATH`.
4. If either fails, point `:<environment>` back at `:<environment>-previous`, deploy that version, and stop. On the
   first deploy there is no previous image: `:<environment>` stays on the new digest, and the rollback is yours.

In the original release pipeline these steps run in a `promote.sh` step that is not part of this repository; the
references to it in `scripts/deploy.sh` mean this sequence. Nothing else in this repository moves a tag. Until
`DEPLOY_PROVIDER` names an adapter, `deploy.sh` deploys nothing and says so; once it does, a missing input or smoke
URL fails the release.

## 10. Host adapter

`scripts/deploy.sh` is the only file that runs a host command. `DEPLOY_PROVIDER` selects the function: `railway`,
`azure` or `kubectl`. Swapping hosts is a change to that function and the names it reads.

**Railway.** Each image in `IMAGES` runs on one Railway service whose source is the moving tag: `<image>:staging` in
the staging environment, `<image>:production` in production. The adapter starts a new deployment of each service,
which pulls the tag again; it never builds from a repository. Before deploying anything it refuses a token scoped to
another environment, a service in that environment that builds from a repository or runs no image, an image no
service (or more than one) runs, and a tag the registry holds no digest for. It then deploys each service in
`IMAGES` order and polls it until `SUCCESS` (or `SLEEPING`), failing on `FAILED`, `CRASHED`, `REMOVED`, `REMOVING`,
`SKIPPED`, an approval it cannot give, or no success within the polls. A deployment that runs a different digest from
the one the registry holds for the tag also fails. The service must be able to pull from your registry (a credential
stored on the Railway service, if the registry is private). A keyless API there must set `ALLOWED_HOSTS` to an explicit
list; that list stops DNS rebinding only, and a keyless API reachable on a public domain is open to anyone (D-18).

**Another host.** Set `DEPLOY_PROVIDER` to `azure` or `kubectl`, or add a function beside `deploy_railway` and a
matching `case` arm. Keep the tag promotion, the smoke URLs and `HEALTH_PATH` as they are.

To roll back by hand, deploy an earlier `:X.Y.Z`: the tags are the history, every image together (§6).
`--prefer-index=false` copies the image's own manifest; without it, `imagetools create` wraps a single-platform image
in a new index with a new digest, so the tag would name something no release built (§11).

## 11. The digest chain

A tag can move between the build and the deploy (a second build of the same version replaces `:X.Y.Z`), so a deploy
should promote the **digest** the build pushed, not whatever the tag names later:

1. When you push each image, record `<image>@sha256:…` from the push output.
2. Point `:<environment>` at `<image>@<digest>`, and check that the tag names that digest before deploying.
3. Promote to production the digest `:staging` names, never a rebuild, then freeze `:X.Y.Z` on it.
4. Copy every tag with `--prefer-index=false`: the promotion, `:<environment>-previous`, the rollback and the freeze.

A rollback re-points `:<environment>` at `:<environment>-previous`; it is not checked against a record.

## 12. Versioning

The repository carries one **SemVer** version, the `VERSION` file. Every package's `package.json` `"version"` equals
it, and `bash scripts/check-versions.sh` fails when any package disagrees or the version is not a plain `X.Y.Z`
(`--print` prints it). Images are tagged only by version (`:X.Y.Z`, and the moving `:staging`, `:production` and their
`-previous`), never by a commit hash; the commit survives as the OCI `revision` label. A released version is frozen:
bump the version before building the next release. The rules for bumping are in [`CONVENTIONS.md`](CONVENTIONS.md)
§14.

## 13. Promotion flow

Build every image once as `:X.Y.Z` (§5), deploy that digest to staging (§9), smoke-check it, then promote the same
digest to production: production never rebuilds. Tag the released commit `vX.Y.Z` once production is up. Rolling
back is deploying an earlier `:X.Y.Z` (§6).
