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
  type RegisteredHttpRoute,
  registeredRouteKey,
  UNMATCHED_ROUTE,
} from "../../observability/metrics.js";
import {
  createMetricsListener,
  METRICS_LISTENER_MANIFEST,
} from "../../observability/metrics-listener.js";
import { serverErrorFrames } from "../../observability/server-error-frames.js";
import { defaultLogLevels } from "../../observability/settings.js";
import { policyRegistry } from "../../policy-registry";
import { createObservabilityConfigRefresher } from "./config-refresh-version";
import { parseLogLevels } from "./settings";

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

export function observeRequest(input: {
  method: string;
  route?: string;
  status: number;
  durationMs: number;
  requestId: string;
  strictPolicyWitness?: TaskDeskLogEvent["strictPolicyWitness"];
}): void {
  metrics.recordHttpRequest({
    method: input.method,
    registeredRoute: input.route,
    statusCode: input.status,
    durationSeconds: input.durationMs / 1000,
  });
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
    statusClass:
      `${Math.floor(input.status / 100)}xx` as TaskDeskLogEvent["statusClass"],
    durationMs: input.durationMs,
    route: input.strictPolicyWitness?.route ?? route,
    traceId: input.requestId,
    ...(input.strictPolicyWitness
      ? { strictPolicyWitness: input.strictPolicyWitness }
      : {}),
  });
}

export function beginObservedRequest(): () => void {
  return metrics.beginHttpRequest();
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
}

export async function stopObservabilityRuntime(): Promise<void> {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = undefined;
  refreshController?.stop();
  refreshController = undefined;
  await listener?.stop();
  listener = undefined;
}
