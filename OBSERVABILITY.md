# Observability

What the API exposes for monitoring: Prometheus metrics, health and logs. Section numbers (`§2`) are cited from the
code. Requirement IDs (`FR-n`, `NFR-n`) are in [`REQUIREMENTS.md`](REQUIREMENTS.md) and decisions (`D-n`) and
threats (`T-n`) in [`ARCHITECTURE.md`](ARCHITECTURE.md).

## 1. Scraping

The API serves **`GET /metrics`** in Prometheus format (NFR-7). Any Prometheus can scrape it; the monitoring stack the
system was developed with (Prometheus and Grafana, scraping every 15 s) is not part of this copy. Under
[`compose.yaml`](compose.yaml) the API is published on `127.0.0.1:5081`, so a local scrape target is
`127.0.0.1:5081/metrics`; check it with `curl -s http://127.0.0.1:5081/metrics`.

`/metrics` answers without a key, even when `WHEEL_API_KEY` is set, so a scraper holds no secret
([`ARCHITECTURE.md`](ARCHITECTURE.md) T-7). The labels are bounded, and NFR-6 keeps the port on 127.0.0.1. It is
still behind the Host check (D-18): in Development the API answers only loopback and the Compose names, so a
Prometheus that reaches it as `api` or another name is refused with a 400 unless that name is in `ALLOWED_HOSTS` with a
key configured. Outside Development, list the scrape host in `ALLOWED_HOSTS`.

```yaml
  - job_name: wheel-strategy-dashboard-api
    metrics_path: /metrics
    static_configs:
      - targets: ["host.docker.internal:5081"]   # a name the API answers in Development
```

Staging and production send their metrics nowhere yet, because they are not running environments.

## 2. What the API exposes

The API is instrumented by `src/options-wheel-dashboard-api/src/metrics.ts`: an `onResponse` hook records
`http.server.request.duration` on the stable OpenTelemetry HTTP conventions, and the OpenTelemetry Prometheus exporter
writes it behind `GET /metrics`. The JavaScript exporter adds no unit suffix, so `metrics.ts` names the series with a
view (`http.server.request.duration_seconds`) and gives it buckets in seconds.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `up` | gauge | `job`, `instance` | Written by Prometheus on each scrape: 1 when the API answered |
| `http_server_request_duration_seconds` | histogram | `http_request_method`, `http_response_status_code`, `http_route` | Every request's duration, by method, status and route template (`/api/positions/cycles/:cycleId`, or `unmatched`), never the raw path |

No label carries a key, an id, a ticker or any user data (NFR-2).

## 3. Health

`GET /health` answers 200 with `{"status":"ok"}` while the process serves. It needs the API key when one is configured;
`/metrics` does not, so a smoke check against a keyed API uses `HEALTH_PATH=/metrics`
([`DEPLOYMENT.md`](DEPLOYMENT.md) §3). Neither checks the database: a data route that cannot reach Postgres fails on
its own, and the pool logs each dropped connection ([`ARCHITECTURE.md`](ARCHITECTURE.md) *Database connections*).

## 4. Logs

The API logs with pino, one JSON object per line on stdout, each with a `time` in ISO 8601 UTC with a `Z` (D-22) and a
numeric `level`. It logs at start-up (a keyless start is a `warn`, and a `fatal`-level line outside Development,
D-18), each background job's failed pass by the error's type, and each dropped database connection by its code. No
line carries an API key, an Alpaca key, a connection string, a header or user data (NFR-2): an error is logged by its
type and code, never its message.

## 5. Alerts

Two alerts cover the API. They are written for a Prometheus that scrapes it as job `wheel-strategy-dashboard-api`.

### TargetDown

```yaml
- alert: TargetDown
  expr: up{job!="prometheus"} == 0
  for: 2m
```

**Fires when** a scrape job has answered no scrape for 2 minutes. **Check:** is the service running
(`docker compose ps`)? Does `curl http://127.0.0.1:5081/metrics` answer? Is the target a host the API answers (§1)?
**Then:** restart or fix the service.

### HighErrorRate

```yaml
- alert: HighErrorRate
  expr: |
    sum by (job) (rate(http_server_request_duration_seconds_count{http_response_status_code=~"5.."}[5m]))
      /
    sum by (job) (rate(http_server_request_duration_seconds_count[5m]))
      > 0.05
  for: 10m
```

**Fires when** more than 5% of a job's requests have answered 5xx for 10 minutes. **Check:** the API's logs for the
failing route, and the last deploy. **Then:** roll back to the previous `:X.Y.Z` if a release caused it
([`DEPLOYMENT.md`](DEPLOYMENT.md) §6), otherwise fix forward.
