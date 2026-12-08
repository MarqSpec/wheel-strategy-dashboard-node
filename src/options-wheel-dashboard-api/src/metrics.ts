import type { IncomingMessage, ServerResponse } from "node:http";

import { metrics } from "@opentelemetry/api";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { AggregationType, MeterProvider } from "@opentelemetry/sdk-metrics";

let exporter: PrometheusExporter | undefined;

/** Installs the Prometheus exporter once per process (OBSERVABILITY.md §2). */
export function installMetrics(service: string): PrometheusExporter {
  if (!exporter) {
    exporter = new PrometheusExporter({ preventServerStart: true, withoutScopeInfo: true });
    metrics.setGlobalMeterProvider(
      new MeterProvider({
        resource: resourceFromAttributes({ "service.name": service }),
        readers: [exporter],
        // The JS exporter adds no unit suffix: name the series the alert rules use, with buckets in seconds.
        views: [
          {
            instrumentName: "http.server.request.duration",
            name: "http.server.request.duration_seconds",
            aggregation: {
              type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
              options: { boundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] },
            },
          },
        ],
      }),
    );
  }
  return exporter;
}

/** Writes the Prometheus scrape body. /metrics stays anonymous: Prometheus holds no key. */
export function writeMetrics(exporter: PrometheusExporter, req: IncomingMessage, res: ServerResponse): void {
  exporter.getMetricsRequestHandler(req, res);
}

/** Records http.server.request.duration on the stable HTTP semantic conventions. */
export function recordDuration(method: string, statusCode: number, route: string, seconds: number): void {
  const histogram = metrics.getMeter("http").createHistogram("http.server.request.duration", { unit: "s" });
  histogram.record(seconds, {
    "http.request.method": method,
    "http.response.status_code": statusCode,
    "http.route": route,
  });
}
