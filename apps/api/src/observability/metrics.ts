import { Counter, Gauge, Histogram, Registry } from "prom-client";

export const HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "OTHER",
] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export const HTTP_STATUS_CLASSES = ["1xx", "2xx", "3xx", "4xx", "5xx"] as const;
export type HttpStatusClass = (typeof HTTP_STATUS_CLASSES)[number];

export const AUDIT_FAILURE_OPERATIONS = [
  "mutation",
  "pending_action_decision",
  "pending_action_self_read",
  "audit_read",
] as const;
export type AuditFailureOperation = (typeof AUDIT_FAILURE_OPERATIONS)[number];

export const UNMATCHED_ROUTE = "unmatched" as const;

export const HTTP_ATTRIBUTION_CLASSES = [
  "registered",
  "registered_unattributed",
  "unknown_api",
  "static_asset",
  "spa_fallback",
  "cors_preflight",
  "unknown_non_api",
] as const;
export type HttpAttributionClass = (typeof HTTP_ATTRIBUTION_CLASSES)[number];

export const WS_UPGRADE_STAGES = [
  "attempt",
  "accepted",
  "rejected",
  "connection_close",
] as const;
export type WsUpgradeStage = (typeof WS_UPGRADE_STAGES)[number];
export const WS_UPGRADE_REASONS = [
  "none",
  "origin_mismatch",
  "unauthenticated",
  "local_factor_required",
  "forbidden",
  "host_mismatch",
  "not_upgrade",
  "limit",
] as const;
export type WsUpgradeReason = (typeof WS_UPGRADE_REASONS)[number];

export const OPERATOR_ANOMALY_RULES = [
  "immediate_delivery",
  "stale_import",
  "route_attribution",
  "http_ws_burst",
  "exception_fingerprint",
  "monitor_gc",
] as const;
export type OperatorAnomalyRule = (typeof OPERATOR_ANOMALY_RULES)[number];
export const OPERATOR_ANOMALY_EVENTS = [
  "opened",
  "escalated",
  "resolved",
] as const;
export type OperatorAnomalyEvent = (typeof OPERATOR_ANOMALY_EVENTS)[number];
export const HTTP_DURATION_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

/** A trusted method+template key taken from the live route registry. */
export type RegisteredHttpRoute = string & {
  readonly __registeredHttpRoute: unique symbol;
};

export const CSP_REPORT_OUTCOMES = [
  "accepted",
  "invalid",
  "unsupported_media",
  "too_large",
  "rate_limited",
  "limiter_unavailable",
] as const;
export type CspReportOutcomeMetric = (typeof CSP_REPORT_OUTCOMES)[number];
export const CSP_REPORT_MEDIA_CLASSES = [
  "csp_report",
  "reports_json",
  "json",
  "unsupported",
] as const;
export type CspReportMediaClassMetric =
  (typeof CSP_REPORT_MEDIA_CLASSES)[number];
export const CSP_REPORT_SIZE_BUCKETS = [
  "le_1kib",
  "le_4kib",
  "le_16kib",
  "over_16kib",
  "unknown",
] as const;
export type CspReportSizeBucketMetric =
  (typeof CSP_REPORT_SIZE_BUCKETS)[number];

const methodSet = new Set<string>(
  HTTP_METHODS.filter((method) => method !== "OTHER"),
);
const auditOperationSet = new Set<string>(AUDIT_FAILURE_OPERATIONS);
const attributionClassSet = new Set<string>(HTTP_ATTRIBUTION_CLASSES);
const wsUpgradeStageSet = new Set<string>(WS_UPGRADE_STAGES);
const wsUpgradeReasonSet = new Set<string>(WS_UPGRADE_REASONS);
const cspReportOutcomeSet = new Set<string>(CSP_REPORT_OUTCOMES);
const cspReportMediaClassSet = new Set<string>(CSP_REPORT_MEDIA_CLASSES);
const cspReportSizeBucketSet = new Set<string>(CSP_REPORT_SIZE_BUCKETS);
const operatorAnomalyRuleSet = new Set<string>(OPERATOR_ANOMALY_RULES);
const operatorAnomalyEventSet = new Set<string>(OPERATOR_ANOMALY_EVENTS);
const registeredRoutePattern =
  /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) \/[^?#]*$/;

export function registeredRouteKey(
  method: string,
  template: string,
): RegisteredHttpRoute {
  const key = `${method} ${template}`;
  if (!registeredRoutePattern.test(key)) {
    throw new TypeError("Invalid registered HTTP route");
  }
  return key as RegisteredHttpRoute;
}

export interface HttpRequestMetric {
  /** Exact method+template key resolved from the actual app route registry. */
  registeredRoute?: string;
  method: string;
  statusCode: number;
  durationSeconds: number;
  attributionClass?: HttpAttributionClass;
}

export interface TaskDeskMetrics {
  registry: Registry;
  beginHttpRequest(): () => void;
  recordHttpRequest(request: HttpRequestMetric): void;
  recordWebSocketUpgradeEvent(
    stage: WsUpgradeStage,
    reason: WsUpgradeReason,
  ): void;
  recordOperatorAnomalyEvent(
    rule: OperatorAnomalyRule,
    event: OperatorAnomalyEvent,
  ): void;
  setOperatorAnomalyState(
    rule: OperatorAnomalyRule,
    state: {
      open: boolean;
      count: number | null;
      oldestAgeSeconds: number | null;
    },
  ): void;
  recordOperatorAnomalySinkFailure(): void;
  recordCspReportOutcome(outcome: CspReportOutcomeMetric): void;
  recordCspReportMedia(mediaClass: CspReportMediaClassMetric): void;
  recordCspReportSize(bucket: CspReportSizeBucketMetric): void;
  recordAuditWriteFailure(operation: AuditFailureOperation): void;
  recordAuthReload(outcome: "ok" | "failed", configVersion: number): void;
  setAuthRateLimitUnshared(unshared: boolean): void;
  metrics(): Promise<string>;
  contentType: string;
}

export function createTaskDeskMetrics(
  registeredRoutes: readonly RegisteredHttpRoute[],
): TaskDeskMetrics {
  const routeSet = new Set<string>();
  for (const route of registeredRoutes) {
    if (typeof route !== "string" || !registeredRoutePattern.test(route)) {
      throw new TypeError("Invalid registered HTTP route");
    }
    if (routeSet.has(route))
      throw new TypeError("Duplicate registered HTTP route");
    routeSet.add(route);
  }

  // An isolated registry prevents default process, runtime, and business collectors
  // from silently expanding this finite P0 catalogue.
  const registry = new Registry();
  const requests = new Counter({
    name: "taskdesk_http_requests_total",
    help: "HTTP requests served by the TaskDesk API.",
    labelNames: ["route", "method", "status"] as const,
    registers: [registry],
  });
  const duration = new Histogram({
    name: "taskdesk_http_request_duration_seconds",
    help: "HTTP request duration in seconds.",
    labelNames: ["route", "method"] as const,
    buckets: [...HTTP_DURATION_BUCKETS_SECONDS],
    registers: [registry],
  });
  const inFlight = new Gauge({
    name: "taskdesk_http_in_flight",
    help: "HTTP requests currently being served.",
    registers: [registry],
  });
  const auditFailures = new Counter({
    name: "taskdesk_audit_write_failures_total",
    help: "Audit writes that failed after preserving the caller contract.",
    labelNames: ["operation"] as const,
    registers: [registry],
  });
  const authReloads = new Counter({
    name: "taskdesk_auth_reload_total",
    help: "Auth configuration reloads by outcome.",
    labelNames: ["outcome"] as const,
    registers: [registry],
  });
  const authConfigVersion = new Gauge({
    name: "taskdesk_auth_config_version",
    help: "Auth configuration version currently served by this replica.",
    registers: [registry],
  });
  const authRateLimitUnshared = new Gauge({
    name: "taskdesk_auth_rate_limit_unshared",
    help: "Whether auth rate limiting is per replica without shared Valkey storage (1 unshared, 0 shared).",
    registers: [registry],
  });
  const httpAttribution = new Counter({
    name: "taskdesk_http_attribution_total",
    help: "HTTP requests by closed serving/attribution class and status class.",
    labelNames: ["class", "status"] as const,
    registers: [registry],
  });
  const wsUpgradeEvents = new Counter({
    name: "taskdesk_ws_upgrade_events_total",
    help: "WebSocket upgrade attempts, outcomes and deliberate connection-limit closes by finite reason.",
    labelNames: ["stage", "reason"] as const,
    registers: [registry],
  });
  const operatorAnomalyOpen = new Gauge({
    name: "taskdesk_operator_anomaly_open",
    help: "Whether a process-local operator anomaly incident is open (1 open, 0 closed or unknown).",
    labelNames: ["rule"] as const,
    registers: [registry],
  });
  const operatorAnomalyCount = new Gauge({
    name: "taskdesk_operator_anomaly_count",
    help: "Current bounded count associated with an operator anomaly rule.",
    labelNames: ["rule"] as const,
    registers: [registry],
  });
  const operatorAnomalyOldestAge = new Gauge({
    name: "taskdesk_operator_anomaly_oldest_age_seconds",
    help: "Oldest bounded age in seconds associated with an operator anomaly rule.",
    labelNames: ["rule"] as const,
    registers: [registry],
  });
  const operatorAnomalyEvents = new Counter({
    name: "taskdesk_operator_anomaly_events_total",
    help: "Structured operator anomaly lifecycle events by fixed rule and event.",
    labelNames: ["rule", "event"] as const,
    registers: [registry],
  });
  const operatorAnomalySinkFailures = new Counter({
    name: "taskdesk_operator_anomaly_sink_failures_total",
    help: "Local operator event sink failures. This counter is the only sink-failure side effect.",
    registers: [registry],
  });
  const cspReportOutcomes = new Counter({
    name: "taskdesk_csp_report_outcomes_total",
    help: "Anonymous CSP report endpoint outcomes by finite reason. Report payloads are never retained.",
    labelNames: ["outcome"] as const,
    registers: [registry],
  });
  const cspReportMedia = new Counter({
    name: "taskdesk_csp_report_media_total",
    help: "Anonymous CSP report requests by fixed content-media class.",
    labelNames: ["class"] as const,
    registers: [registry],
  });
  const cspReportSizes = new Counter({
    name: "taskdesk_csp_report_size_total",
    help: "Anonymous CSP report requests by fixed content-length bucket.",
    labelNames: ["bucket"] as const,
    registers: [registry],
  });

  return {
    registry,
    beginHttpRequest() {
      inFlight.inc();
      let finished = false;
      return () => {
        if (finished) return;
        finished = true;
        inFlight.dec();
      };
    },
    recordHttpRequest(request) {
      if (
        !Number.isInteger(request.statusCode) ||
        request.statusCode < 100 ||
        request.statusCode > 599 ||
        !Number.isFinite(request.durationSeconds) ||
        request.durationSeconds < 0
      ) {
        throw new TypeError("Invalid HTTP metric observation");
      }
      const method = methodSet.has(request.method)
        ? (request.method as HttpMethod)
        : "OTHER";
      const route =
        request.registeredRoute && routeSet.has(request.registeredRoute)
          ? request.registeredRoute
          : UNMATCHED_ROUTE;
      const status =
        `${Math.floor(request.statusCode / 100)}xx` as HttpStatusClass;
      requests.inc({ route, method, status });
      duration.observe({ route, method }, request.durationSeconds);
      if (request.attributionClass !== undefined) {
        if (!attributionClassSet.has(request.attributionClass)) {
          throw new TypeError("Invalid HTTP attribution class");
        }
        httpAttribution.inc({ class: request.attributionClass, status });
      }
    },
    recordWebSocketUpgradeEvent(stage, reason) {
      if (!wsUpgradeStageSet.has(stage) || !wsUpgradeReasonSet.has(reason)) {
        throw new TypeError("Invalid WebSocket upgrade metric event");
      }
      wsUpgradeEvents.inc({ stage, reason });
    },
    recordOperatorAnomalyEvent(rule, event) {
      if (
        !operatorAnomalyRuleSet.has(rule) ||
        !operatorAnomalyEventSet.has(event)
      ) {
        throw new TypeError("Invalid operator anomaly metric event");
      }
      operatorAnomalyEvents.inc({ rule, event });
    },
    setOperatorAnomalyState(rule, state) {
      if (!operatorAnomalyRuleSet.has(rule)) {
        throw new TypeError("Invalid operator anomaly rule");
      }
      for (const value of [state.count, state.oldestAgeSeconds]) {
        if (value !== null && (!Number.isFinite(value) || value < 0)) {
          throw new TypeError("Invalid operator anomaly state");
        }
      }
      operatorAnomalyOpen.set({ rule }, state.open ? 1 : 0);
      operatorAnomalyCount.set({ rule }, state.count ?? 0);
      operatorAnomalyOldestAge.set({ rule }, state.oldestAgeSeconds ?? 0);
    },
    recordOperatorAnomalySinkFailure() {
      operatorAnomalySinkFailures.inc();
    },
    recordCspReportOutcome(outcome) {
      if (!cspReportOutcomeSet.has(outcome)) {
        throw new TypeError("Invalid CSP report outcome metric");
      }
      cspReportOutcomes.inc({ outcome });
    },
    recordCspReportMedia(mediaClass) {
      if (!cspReportMediaClassSet.has(mediaClass)) {
        throw new TypeError("Invalid CSP report media metric");
      }
      cspReportMedia.inc({ class: mediaClass });
    },
    recordCspReportSize(bucket) {
      if (!cspReportSizeBucketSet.has(bucket)) {
        throw new TypeError("Invalid CSP report size metric");
      }
      cspReportSizes.inc({ bucket });
    },
    recordAuditWriteFailure(operation) {
      if (!auditOperationSet.has(operation)) {
        throw new TypeError("Invalid audit metric operation");
      }
      auditFailures.inc({ operation });
    },
    recordAuthReload(outcome, configVersion) {
      if (outcome !== "ok" && outcome !== "failed") {
        throw new TypeError("Invalid auth reload outcome");
      }
      if (!Number.isInteger(configVersion) || configVersion < 0) {
        throw new TypeError("Invalid auth configuration version");
      }
      authReloads.inc({ outcome });
      if (outcome === "ok") authConfigVersion.set(configVersion);
    },
    setAuthRateLimitUnshared(unshared) {
      if (typeof unshared !== "boolean") {
        throw new TypeError("Invalid auth rate limit unshared observation");
      }
      authRateLimitUnshared.set(unshared ? 1 : 0);
    },
    metrics: () => registry.metrics(),
    contentType: registry.contentType,
  };
}
