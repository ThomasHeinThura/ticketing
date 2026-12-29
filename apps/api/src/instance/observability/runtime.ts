import { normaliseRouteKey } from "@taskdesk/permissions";
import { eq } from "drizzle-orm";
import db, { schema } from "../../database";
import {
  createTaskDeskLogger,
  type TaskDeskLogEvent,
} from "../../observability/logger.js";
import {
  type AuditFailureOperation,
  createTaskDeskMetrics,
  type HttpAttributionClass,
  type RegisteredHttpRoute,
  registeredRouteKey,
  UNMATCHED_ROUTE,
  type WsUpgradeReason,
} from "../../observability/metrics.js";
import {
  createMetricsListener,
  METRICS_LISTENER_MANIFEST,
} from "../../observability/metrics-listener.js";
import { serverErrorFrames } from "../../observability/server-error-frames.js";
import { defaultLogLevels } from "../../observability/settings.js";
import { policyRegistry } from "../../policy-registry";
import { createObservabilityConfigRefresher } from "./config-refresh-version";
import { recordExceptionFingerprint } from "./exception-fingerprints";
import {
  clearOperatorAnomaly,
  notifyOperatorAnomaly,
  renewOperatorAnomaly,
} from "./operator-anomaly-notifier";
import {
  createOperatorAnomalyMonitor,
  type OperatorAnomalyCheck,
} from "./operator-monitor";
import { createOperatorAnomalyStore } from "./operator-monitor.repository";
import { parseLogLevels } from "./settings";
import {
  recordHttpSignal,
  recordWebSocketUpgradeSignal,
} from "./signal-windows";

const routeSourceEntries = policyRegistry.entries.flatMap(
  ({ routeKey, source }): Array<readonly [RegisteredHttpRoute, string]> => {
    const match = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (\/[^?#]*)$/u.exec(
      routeKey,
    );
    if (!match) return [];
    const method = match[1];
    const pathname = match[2];
    return method && pathname
      ? [[registeredRouteKey(method, pathname), source]]
      : [];
  },
);
const routeKeys = routeSourceEntries.map(([route]) => route);
const trustedRoutes = new Set(routeKeys);
const trustedPolicySourceByRoute = new Map(routeSourceEntries);
const metrics = createTaskDeskMetrics(routeKeys);
const logger = createTaskDeskLogger(
  defaultLogLevels(),
  trustedRoutes,
  process.stdout,
  trustedPolicySourceByRoute,
);
let listener: ReturnType<typeof createMetricsListener> | undefined;
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let refreshController:
  | ReturnType<typeof createObservabilityConfigRefresher>
  | undefined;

const operatorAnomalyEventMessages = {
  opened: "operator.anomaly.opened",
  escalated: "operator.anomaly.escalated",
  resolved: "operator.anomaly.resolved",
} as const;
const operatorAnomalyMonitor = createOperatorAnomalyMonitor({
  store: createOperatorAnomalyStore(),
  emit(input) {
    if (input.event === "opened") void notifyOperatorAnomaly(input);
    if (input.event === "resolved") void clearOperatorAnomaly(input.rule);
    metrics.recordOperatorAnomalyEvent(input.rule, input.event);
    logger.log({
      module: "jobs",
      message: operatorAnomalyEventMessages[input.event],
      level: input.event === "resolved" ? "info" : "error",
      result:
        input.event === "resolved"
          ? "ok"
          : input.event === "opened"
            ? "failed"
            : "degraded",
      operatorRule: input.rule,
      operatorEvent: input.event,
      ...(input.count !== null ? { anomalyCount: input.count } : {}),
      ...(input.oldestAgeSeconds !== null
        ? { oldestAgeSeconds: input.oldestAgeSeconds }
        : {}),
    });
  },
  setGauge(rule, state) {
    metrics.setOperatorAnomalyState(rule, state);
  },
  onSinkFailure() {
    metrics.recordOperatorAnomalySinkFailure();
  },
  onIncidentOpenTick: (rule, sample) => {
    void renewOperatorAnomaly(rule, sample);
  },
});

export function logTaskDesk(event: TaskDeskLogEvent): void {
  logger.log(event);
}

export function logServerError(input: {
  requestId: string;
  method: string;
  route?: string;
  status: number;
  errorClass: TaskDeskLogEvent["errorClass"];
  stack?: string;
}): void {
  let route: RegisteredHttpRoute | typeof UNMATCHED_ROUTE = UNMATCHED_ROUTE;
  try {
    const key = normaliseRouteKey(
      `${input.method} ${input.route ?? ""}`,
    ) as RegisteredHttpRoute;
    if (trustedRoutes.has(key)) route = key;
  } catch {
    /* An unregistered route is never emitted. */
  }
  recordExceptionFingerprint({
    at: Date.now(),
    errorClass: input.errorClass ?? "Other",
    route,
    ...(input.stack !== undefined ? { stack: input.stack } : {}),
  });
  logger.log({
    module: "http",
    message: "http.server_error",
    level: "error",
    result: "failed",
    traceId: input.requestId,
    route,
    status: input.status,
    method: ([
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ].includes(input.method)
      ? input.method
      : "OTHER") as TaskDeskLogEvent["method"],
    errorClass: input.errorClass,
    frames: serverErrorFrames(input.stack),
  });
}

export function applyRuntimeLogLevels(value: unknown): void {
  logger.setLogLevels(value);
}

export function isTrustedHttpRoute(route: string): boolean {
  return trustedRoutes.has(route as RegisteredHttpRoute);
}

function isApiRequestPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

function looksLikeStaticAssetPath(path: string): boolean {
  const lastSegment = path.slice(path.lastIndexOf("/") + 1);
  return (
    path.startsWith("/assets/") || /\.[A-Za-z0-9]{1,12}$/u.test(lastSegment)
  );
}

/**
 * Separates reviewed non-API serving infrastructure from route registration. This
 * value is a closed serving class only; it is never derived from a raw URL and never
 * used to decide which route policy applies.
 */
export function classifyHttpAttribution(input: {
  method: string;
  path: string;
  status: number;
  route?: string;
  corsPreflight?: boolean;
  matchedRouteCount: number;
  appOrigin?: "agent" | "portal" | "unknown";
}): HttpAttributionClass {
  if (input.corsPreflight === true) return "cors_preflight";
  if (
    input.route &&
    trustedRoutes.has(input.route as (typeof routeKeys)[number])
  ) {
    return "registered";
  }
  if (input.matchedRouteCount > 0) return "registered_unattributed";
  if (isApiRequestPath(input.path)) return "unknown_api";
  if (
    (input.method === "GET" || input.method === "HEAD") &&
    (input.appOrigin === "agent" || input.appOrigin === "portal")
  ) {
    if (looksLikeStaticAssetPath(input.path)) {
      return input.status < 400 ? "static_asset" : "unknown_non_api";
    }
    return "spa_fallback";
  }
  return "unknown_non_api";
}

export function observeRequest(input: {
  method: string;
  path: string;
  route?: string;
  status: number;
  durationMs: number;
  requestId: string;
  corsPreflight?: boolean;
  matchedRouteCount: number;
  appOrigin?: "agent" | "portal" | "unknown";
  /** Explicit marker set at the exact serving branch; wins over path/status inference. */
  attributionClass?: HttpAttributionClass;
  strictPolicyWitness?: TaskDeskLogEvent["strictPolicyWitness"];
  wsUpgradeRejectionReason?: TaskDeskLogEvent["wsUpgradeRejectionReason"];
}): void {
  const attributionClass =
    input.attributionClass ?? classifyHttpAttribution(input);
  metrics.recordHttpRequest({
    method: input.method,
    registeredRoute: input.route,
    statusCode: input.status,
    durationSeconds: input.durationMs / 1000,
    attributionClass,
  });
  recordHttpSignal({ at: Date.now(), status: input.status, attributionClass });
  const level =
    input.status >= 500 ? "error" : input.status >= 400 ? "warn" : "info";
  const route =
    input.route && trustedRoutes.has(input.route as (typeof routeKeys)[number])
      ? (input.route as (typeof routeKeys)[number])
      : UNMATCHED_ROUTE;
  logger.log({
    module: "http",
    message: "http.request",
    level,
    status: input.status,
    statusClass:
      `${Math.floor(input.status / 100)}xx` as TaskDeskLogEvent["statusClass"],
    durationMs: input.durationMs,
    route: input.strictPolicyWitness?.route ?? route,
    attributionClass,
    traceId: input.requestId,
    ...(input.wsUpgradeRejectionReason
      ? { wsUpgradeRejectionReason: input.wsUpgradeRejectionReason }
      : {}),
    ...(input.strictPolicyWitness
      ? { strictPolicyWitness: input.strictPolicyWitness }
      : {}),
  });
}

export function beginObservedRequest(): () => void {
  return metrics.beginHttpRequest();
}

/**
 * Forward one anonymous CSP report endpoint outcome/media/size observation into the
 * fixed-label metric families. The caller's process-local diagnostic counters stay
 * the bounded retention surface; these counters carry the same closed labels and no
 * report payload, caller identity or header value.
 */
export function recordCspReportOutcomeMetric(
  outcome: Parameters<typeof metrics.recordCspReportOutcome>[0],
): void {
  metrics.recordCspReportOutcome(outcome);
}

export function recordCspReportMediaMetric(
  mediaClass: Parameters<typeof metrics.recordCspReportMedia>[0],
): void {
  metrics.recordCspReportMedia(mediaClass);
}

export function recordCspReportSizeMetric(
  bucket: Parameters<typeof metrics.recordCspReportSize>[0],
): void {
  metrics.recordCspReportSize(bucket);
}

export function recordWebSocketUpgradeAttempt(): void {
  metrics.recordWebSocketUpgradeEvent("attempt", "none");
  recordWebSocketUpgradeSignal({
    at: Date.now(),
    failed: false,
    attempted: true,
  });
}

export function recordWebSocketUpgradeAccepted(): void {
  metrics.recordWebSocketUpgradeEvent("accepted", "none");
}

export function recordWebSocketUpgradeRejection(reason: WsUpgradeReason): void {
  if (reason === "none" || reason === "limit") {
    throw new TypeError("Invalid WebSocket upgrade rejection reason");
  }
  metrics.recordWebSocketUpgradeEvent("rejected", reason);
  if (reason !== "not_upgrade") {
    recordWebSocketUpgradeSignal({
      at: Date.now(),
      failed: true,
      attempted: false,
    });
  }
}

export function recordWebSocketConnectionLimitClose(): void {
  metrics.recordWebSocketUpgradeEvent("connection_close", "limit");
  recordWebSocketUpgradeSignal({
    at: Date.now(),
    failed: true,
    attempted: false,
  });
}

export function readOperatorAnomalyChecks(): OperatorAnomalyCheck[] {
  return operatorAnomalyMonitor.checks();
}

export function recordAuthReload(
  outcome: "ok" | "failed",
  configVersion: number,
): void {
  metrics.recordAuthReload(outcome, configVersion);
}

export function setAuthRateLimitUnshared(unshared: boolean): void {
  metrics.setAuthRateLimitUnshared(unshared);
}

export function renderObservabilityMetrics(): Promise<string> {
  return metrics.metrics();
}

export function recordAuditWriteFailure(
  operation: AuditFailureOperation,
  options: { readonly log?: boolean } = {},
): void {
  metrics.recordAuditWriteFailure(operation);
  if (options.log !== false) {
    logger.log({
      module: "audit",
      message: "audit.write_failure",
      level: "error",
      result: "failed",
      auditOperation: operation,
    });
  }
}

export async function startObservabilityRuntime(
  options: { hostname?: string; metricsListener?: boolean } = {},
): Promise<void> {
  const [row] = await db
    .select({
      version: schema.instanceSettingTable.observabilityConfigVersion,
      levels: schema.instanceSettingTable.observabilityLogLevels,
    })
    .from(schema.instanceSettingTable)
    .where(eq(schema.instanceSettingTable.id, "singleton"))
    .limit(1);
  if (!row) throw new Error("Observability settings unavailable");
  logger.setLogLevels(parseLogLevels(row.levels));

  if (options.metricsListener !== false) {
    listener = createMetricsListener({
      readCurrentTokenDigest: async () => {
        const [current] = await db
          .select({ digest: schema.instanceSettingTable.metricsTokenHash })
          .from(schema.instanceSettingTable)
          .where(eq(schema.instanceSettingTable.id, "singleton"))
          .limit(1);
        return current?.digest ?? null;
      },
      renderMetrics: () => metrics.metrics(),
      ...(options.hostname ? { hostname: options.hostname } : {}),
    });
    try {
      await listener.start();
    } catch {
      logger.log({
        module: "http",
        message: "observability.listener_bind_failure",
        level: "error",
        result: "failed",
      });
      throw new Error(
        `Metrics listener failed to bind on ${METRICS_LISTENER_MANIFEST.port}`,
      );
    }
  }

  refreshController = createObservabilityConfigRefresher({
    read: async () => {
      const [current] = await db
        .select({
          version: schema.instanceSettingTable.observabilityConfigVersion,
          levels: schema.instanceSettingTable.observabilityLogLevels,
        })
        .from(schema.instanceSettingTable)
        .where(eq(schema.instanceSettingTable.id, "singleton"))
        .limit(1);
      return current;
    },
    validate: parseLogLevels,
    apply: applyRuntimeLogLevels,
    onFailure: () =>
      logger.log({
        module: "http",
        message: "observability.config_refresh_failure",
        level: "warn",
        result: "degraded",
      }),
    initialVersion: row.version,
  });
  refreshTimer = setInterval(() => {
    void refreshController?.refresh();
  }, 5_000);
  refreshTimer.unref();
  operatorAnomalyMonitor.start();
}

export async function stopObservabilityRuntime(): Promise<void> {
  operatorAnomalyMonitor.stop();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = undefined;
  refreshController?.stop();
  refreshController = undefined;
  await listener?.stop();
  listener = undefined;
}
