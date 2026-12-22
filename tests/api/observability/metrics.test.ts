import { describe, expect, it } from "vitest";
import {
  AUDIT_FAILURE_OPERATIONS,
  createTaskDeskMetrics,
  registeredRouteKey,
} from "../../../apps/api/src/observability/metrics.js";

describe("bounded TaskDesk metrics", () => {
  it("uses only registered method-template routes and finite method/status labels", async () => {
    const route = registeredRouteKey("GET", "/api/work-items/:key");
    const metrics = createTaskDeskMetrics([route]);
    metrics.recordHttpRequest({
      registeredRoute: route,
      method: "GET",
      statusCode: 200,
      durationSeconds: 0.042,
    });
    metrics.recordHttpRequest({
      registeredRoute: "/api/work-items/private-customer-key",
      method: "BREW",
      statusCode: 404,
      durationSeconds: 0.004,
      attributionClass: "unknown_api",
    });
    metrics.recordWebSocketUpgradeEvent("rejected", "origin_mismatch");
    metrics.recordOperatorAnomalyEvent("stale_import", "opened");
    metrics.setOperatorAnomalyState("stale_import", {
      open: true,
      count: 2,
      oldestAgeSeconds: 86_400,
    });
    metrics.recordOperatorAnomalySinkFailure();
    metrics.recordAuditWriteFailure("mutation");
    metrics.recordAuditWriteFailure("audit_read");
    metrics.recordAuthReload("ok", 5);
    metrics.recordAuthReload("failed", 5);

    const exposition = await metrics.metrics();
    expect(exposition).toContain(
      'route="GET /api/work-items/:key",method="GET",status="2xx"',
    );
    expect(exposition).toContain(
      'route="unmatched",method="OTHER",status="4xx"',
    );
    expect(exposition).toContain('operation="mutation"');
    expect(exposition).toContain('operation="audit_read"');
    expect(exposition).toContain('outcome="ok"');
    expect(exposition).toContain('outcome="failed"');
    expect(exposition).toContain("taskdesk_auth_config_version 5");
    expect(exposition).toContain("taskdesk_auth_rate_limit_unshared 0");
    expect(exposition).toContain('class="unknown_api",status="4xx"');
    expect(exposition).toContain('stage="rejected",reason="origin_mismatch"');
    expect(exposition).toContain('rule="stale_import",event="opened"');
    expect(exposition).toContain(
      'taskdesk_operator_anomaly_open{rule="stale_import"} 1',
    );
    expect(exposition).toContain(
      'taskdesk_operator_anomaly_count{rule="stale_import"} 2',
    );
    expect(exposition).toContain(
      'taskdesk_operator_anomaly_oldest_age_seconds{rule="stale_import"} 86400',
    );
    expect(exposition).toContain(
      "taskdesk_operator_anomaly_sink_failures_total 1",
    );
    expect(exposition).not.toContain("private-customer-key");
    expect(exposition).not.toContain("nodejs_");
    expect(exposition.match(/^# HELP /gm)).toHaveLength(17);
    expect(AUDIT_FAILURE_OPERATIONS).toEqual([
      "mutation",
      "pending_action_decision",
      "pending_action_self_read",
      "audit_read",
    ]);
  });

  it("exports fixed-label CSP diagnostic counters by outcome, media and size", async () => {
    const metrics = createTaskDeskMetrics([]);
    metrics.recordCspReportOutcome("accepted");
    metrics.recordCspReportOutcome("accepted");
    metrics.recordCspReportOutcome("rate_limited");
    metrics.recordCspReportMedia("csp_report");
    metrics.recordCspReportSize("le_4kib");
    expect(() => metrics.recordCspReportOutcome("raw" as never)).toThrow(
      "Invalid CSP report outcome metric",
    );
    expect(() => metrics.recordCspReportMedia("raw" as never)).toThrow(
      "Invalid CSP report media metric",
    );
    expect(() => metrics.recordCspReportSize("raw" as never)).toThrow(
      "Invalid CSP report size metric",
    );

    const exposition = await metrics.metrics();
    expect(exposition).toContain(
      'taskdesk_csp_report_outcomes_total{outcome="accepted"} 2',
    );
    expect(exposition).toContain(
      'taskdesk_csp_report_outcomes_total{outcome="rate_limited"} 1',
    );
    expect(exposition).toContain(
      'taskdesk_csp_report_media_total{class="csp_report"} 1',
    );
    expect(exposition).toContain(
      'taskdesk_csp_report_size_total{bucket="le_4kib"} 1',
    );
  });

  it("tracks whether auth rate limiting is unshared per replica or backed by Valkey", async () => {
    const metrics = createTaskDeskMetrics([]);
    metrics.setAuthRateLimitUnshared(true);
    expect(await metrics.metrics()).toContain(
      "taskdesk_auth_rate_limit_unshared 1",
    );
    metrics.setAuthRateLimitUnshared(false);
    expect(await metrics.metrics()).toContain(
      "taskdesk_auth_rate_limit_unshared 0",
    );
  });

  it("keeps in-flight scalar balanced when completion is called more than once", async () => {
    const metrics = createTaskDeskMetrics([]);
    const finish = metrics.beginHttpRequest();
    finish();
    finish();
    expect(await metrics.metrics()).toContain("taskdesk_http_in_flight 0");
  });

  it("rejects unbounded route templates, duplicate registrations, and invalid observations", () => {
    expect(() =>
      registeredRouteKey("GET", "/api/work-items/real-id"),
    ).not.toThrow();
    expect(() => registeredRouteKey("GET", "/api/items?raw=1")).toThrow();
    const route = registeredRouteKey("GET", "/api/items/:id");
    expect(() => createTaskDeskMetrics([route, route])).toThrow();
    const metrics = createTaskDeskMetrics([route]);
    expect(() =>
      metrics.recordHttpRequest({
        registeredRoute: route,
        method: "GET",
        statusCode: 600,
        durationSeconds: 0,
      }),
    ).toThrow("Invalid HTTP metric observation");
    expect(() => metrics.recordAuditWriteFailure("raw-id" as never)).toThrow(
      "Invalid audit metric operation",
    );
    expect(() => metrics.setAuthRateLimitUnshared("1" as never)).toThrow(
      "Invalid auth rate limit unshared observation",
    );
  });
});
