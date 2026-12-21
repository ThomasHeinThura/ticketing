import { describe, expect, it } from "vitest";
import { createApp } from "../../../apps/api/src/index";
import { renderObservabilityMetrics } from "../../../apps/api/src/instance/observability/runtime";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function metricValue(
  exposition: string,
  name: string,
  labels: Record<string, string>,
): number {
  const labelText = Object.entries(labels)
    .map(([key, value]) => `${key}="${value}"`)
    .join(",");
  const match = new RegExp(
    `^${escapeRegExp(name)}\\{${escapeRegExp(labelText)}\\} (\\d+(?:\\.\\d+)?)$`,
    "mu",
  ).exec(exposition);
  return match?.[1] ? Number(match[1]) : 0;
}

async function requestMetricSnapshot(
  route: string,
  method: string,
  status: string,
) {
  const exposition = await renderObservabilityMetrics();
  const labels = { route, method };
  return {
    requests: metricValue(exposition, "taskdesk_http_requests_total", {
      ...labels,
      status,
    }),
    durations: metricValue(
      exposition,
      "taskdesk_http_request_duration_seconds_count",
      labels,
    ),
  };
}

describe("HTTP request metrics route attribution", () => {
  it("attributes a public registered route to its method and template", async () => {
    const route = "GET /api/public/health/live";
    const before = await requestMetricSnapshot(route, "GET", "2xx");
    const { app } = createApp();

    const response = await app.request("/api/public/health/live", {
      headers: { host: "localhost:5173" },
    });

    expect(response.status).toBe(200);
    const after = await requestMetricSnapshot(route, "GET", "2xx");
    expect(after.requests - before.requests).toBe(1);
    expect(after.durations - before.durations).toBe(1);
  });

  it("attributes a literal route before its parameter sibling", async () => {
    const route = "GET /api/invitation/pending";
    const before = await requestMetricSnapshot(route, "GET", "4xx");
    const parameterBefore = await requestMetricSnapshot(
      "GET /api/invitation/{id}",
      "GET",
      "4xx",
    );
    const { app } = createApp();

    const response = await app.request("/api/invitation/pending", {
      headers: { host: "localhost:5173" },
    });

    expect([401, 403]).toContain(response.status);
    const after = await requestMetricSnapshot(route, "GET", "4xx");
    const parameterAfter = await requestMetricSnapshot(
      "GET /api/invitation/{id}",
      "GET",
      "4xx",
    );
    expect(after.requests - before.requests).toBe(1);
    expect(after.durations - before.durations).toBe(1);
    expect(parameterAfter.requests - parameterBefore.requests).toBe(0);
    expect(parameterAfter.durations - parameterBefore.durations).toBe(0);
  });

  it("keeps an unknown path in the bounded unmatched bucket", async () => {
    const before = await requestMetricSnapshot("unmatched", "GET", "4xx");
    const { app } = createApp();

    const response = await app.request("/api/nonexistent-metrics-route-probe", {
      headers: { host: "unknown.example.test" },
    });

    expect(response.status).toBe(404);
    const after = await requestMetricSnapshot("unmatched", "GET", "4xx");
    expect(after.requests - before.requests).toBe(1);
    expect(after.durations - before.durations).toBe(1);
  });
});
