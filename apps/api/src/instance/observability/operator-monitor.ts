import type { OperatorAnomalyRule } from "../../observability/metrics.js";
import { readExceptionFingerprintSignals } from "./exception-fingerprints";
import {
  type OperatorAnomalyStore,
  secondsBetween,
} from "./operator-monitor.repository";
import {
  readHttpSignals,
  readOutboxDrainSignals,
  readWebSocketUpgradeSignals,
  signalsFromPersistedOutboxDrainRuns,
} from "./signal-windows";

export type {
  CleanupSignals,
  ImmediateDeliverySignals,
  OperatorAnomalyStore,
  StaleImportSignals,
} from "./operator-monitor.repository";

export const OPERATOR_ANOMALY_SAMPLE_MS = 60_000;
export const OPERATOR_ANOMALY_REPEAT_MS = 60 * 60_000;
export const OPERATOR_ANOMALY_EVENT_WINDOW_MS = 10 * 60_000;
export const OPERATOR_ANOMALY_EVENT_WINDOW_CAP = 5;
const GC_SUCCESS_OVERDUE_MS = 25 * 60 * 60_000;
const MONITOR_SAMPLE_OVERDUE_MS = 3 * 60_000;

export type OperatorAnomalyCheckState =
  | "ok"
  | "degraded"
  | "failing"
  | "unknown";

export type OperatorAnomalyCheck = {
  key: OperatorAnomalyRule;
  state: OperatorAnomalyCheckState;
  detail: Record<string, number | boolean | null>;
};

export type OperatorAnomalyEventInput = {
  rule: OperatorAnomalyRule;
  event: "opened" | "escalated" | "resolved";
  count: number | null;
  oldestAgeSeconds: number | null;
};

export type OperatorAnomalyMonitorDependencies = {
  store: OperatorAnomalyStore;
  emit(input: OperatorAnomalyEventInput): void;
  setGauge(
    rule: OperatorAnomalyRule,
    state: {
      open: boolean;
      count: number | null;
      oldestAgeSeconds: number | null;
    },
  ): void;
  onSinkFailure(): void;
  onIncidentOpenTick?(
    rule: OperatorAnomalyRule,
    sample: Pick<Evidence, "availability" | "count" | "oldestAgeSeconds">,
  ): void;
  now?: () => number;
};

type Evidence = {
  availability: "healthy" | "unhealthy" | "unknown";
  triggered: boolean;
  count: number | null;
  oldestAgeSeconds: number | null;
  detail: Record<string, number | boolean | null>;
};

type IncidentState = {
  /** Observed lifecycle: whether the evidence currently represents an incident. */
  observedOpen: boolean;
  /** Emitted lifecycle: whether an opening event has reached the operator sink. */
  open: boolean;
  healthyWindows: number;
  lastEventAt: number | null;
};

type PendingTransition = {
  rule: OperatorAnomalyRule;
  event: "opened" | "escalated" | "resolved";
  count: number | null;
  oldestAgeSeconds: number | null;
  suppressionCounted: boolean;
};

const RULES: OperatorAnomalyRule[] = [
  "immediate_delivery",
  "stale_import",
  "route_attribution",
  "http_ws_burst",
  "exception_fingerprint",
  "monitor_gc",
];

function evidence(
  availability: Evidence["availability"],
  triggered: boolean,
  count: number | null,
  oldestAgeSeconds: number | null,
  detail: Record<string, number | boolean | null>,
): Evidence {
  return { availability, triggered, count, oldestAgeSeconds, detail };
}

function percent(part: number, whole: number): number {
  return whole === 0 ? 0 : (part / whole) * 100;
}

export function createOperatorAnomalyMonitor(
  dependencies: OperatorAnomalyMonitorDependencies,
) {
  const now = dependencies.now ?? Date.now;
  const incidents = new Map<OperatorAnomalyRule, IncidentState>(
    RULES.map((rule) => [
      rule,
      {
        observedOpen: false,
        open: false,
        healthyWindows: 0,
        lastEventAt: null,
      },
    ]),
  );
  const latest = new Map<OperatorAnomalyRule, OperatorAnomalyCheck>();
  const eventTimes: number[] = [];
  const pendingTransitions: PendingTransition[] = [];
  let immediatePendingSamples = 0;
  const consecutiveUnhealthyWindows = new Map<OperatorAnomalyRule, number>();
  let lastMonitorSampleAt: number | null = null;
  let suppressedEvents = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let sampling: Promise<void> | undefined;

  function pruneEvents(at: number): void {
    while (eventTimes.length > 0) {
      const first = eventTimes[0];
      if (
        first === undefined ||
        at - first < OPERATOR_ANOMALY_EVENT_WINDOW_MS
      ) {
        break;
      }
      eventTimes.shift();
    }
  }

  function applyEmittedTransition(
    transition: PendingTransition,
    emittedAt: number,
  ): void {
    const incident = incidents.get(transition.rule);
    if (!incident) return;
    if (transition.event === "opened") incident.open = true;
    if (transition.event === "resolved") incident.open = false;
    incident.lastEventAt = emittedAt;
  }

  function flushPendingTransitions(at: number): void {
    pruneEvents(at);
    while (pendingTransitions.length > 0) {
      const transition = pendingTransitions[0];
      if (!transition) break;
      if (eventTimes.length >= OPERATOR_ANOMALY_EVENT_WINDOW_CAP) {
        if (!transition.suppressionCounted) {
          transition.suppressionCounted = true;
          suppressedEvents += 1;
        }
        break;
      }
      // An attempt consumes budget even when the sink throws, so a broken sink cannot
      // amplify operator events beyond the fixed global budget.
      eventTimes.push(at);
      pendingTransitions.shift();
      try {
        dependencies.emit({
          rule: transition.rule,
          event: transition.event,
          count: transition.count,
          oldestAgeSeconds: transition.oldestAgeSeconds,
        });
      } catch {
        dependencies.onSinkFailure();
      }
      if (transition.event === "escalated") {
        for (let index = pendingTransitions.length - 1; index >= 0; index--) {
          const pending = pendingTransitions[index];
          if (
            pending?.rule === transition.rule &&
            pending.event === "escalated"
          )
            pendingTransitions.splice(index, 1);
        }
      }
      // A sink failure is terminal for that event, preserving the pre-existing
      // one-failure/no-replay contract. Only capacity rejection leaves it pending.
      applyEmittedTransition(transition, at);
    }
  }

  function emitLifecycle(
    rule: OperatorAnomalyRule,
    event: "opened" | "escalated" | "resolved",
    input: Evidence,
    at: number,
  ): void {
    if (event === "escalated") {
      const pending = pendingTransitions.find(
        (transition) => transition.rule === rule && transition.event === event,
      );
      if (pending) {
        pending.count = input.count;
        pending.oldestAgeSeconds = input.oldestAgeSeconds;
        flushPendingTransitions(at);
        return;
      }
    }
    pendingTransitions.push({
      rule,
      event,
      count: input.count,
      oldestAgeSeconds: input.oldestAgeSeconds,
      suppressionCounted: false,
    });
    flushPendingTransitions(at);
  }

  async function storeEvidence<T>(read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch {
      return null;
    }
  }

  async function evaluateImmediateDelivery(at: number): Promise<Evidence> {
    const [stored, persistedRuns] = await Promise.all([
      storeEvidence(() =>
        dependencies.store.readImmediateDeliverySignals(new Date(at)),
      ),
      storeEvidence(() => dependencies.store.readOutboxDrainRunSignals()),
    ]);
    const localDrain = readOutboxDrainSignals(at);
    const drain =
      persistedRuns !== null && persistedRuns.length > 0
        ? signalsFromPersistedOutboxDrainRuns(persistedRuns, at)
        : localDrain;
    if (stored === null) {
      immediatePendingSamples = 0;
      return evidence("unknown", false, null, null, {
        consecutiveDegradedDrainRuns: drain.consecutiveDegraded,
      });
    }
    const drainTriggered = drain.consecutiveDegraded >= 3;
    if (stored.pendingCount > 0) immediatePendingSamples += 1;
    else immediatePendingSamples = 0;
    const pendingTriggered = immediatePendingSamples >= 2;
    const unhealthy = stored.pendingCount > 0 || drain.consecutiveDegraded > 0;
    return evidence(
      unhealthy ? "unhealthy" : "healthy",
      drainTriggered || pendingTriggered,
      stored.pendingCount,
      stored.oldestAgeSeconds,
      {
        pendingCount: stored.pendingCount,
        destinationUnresolvedCount: stored.destinationUnresolvedCount,
        consecutiveSamples: immediatePendingSamples,
        consecutiveDegradedDrainRuns: drain.consecutiveDegraded,
      },
    );
  }

  async function evaluateStaleImport(at: number): Promise<Evidence> {
    const stored = await storeEvidence(() =>
      dependencies.store.readStaleImportSignals(new Date(at)),
    );
    if (stored === null) {
      consecutiveUnhealthyWindows.set("stale_import", 0);
      return evidence("unknown", false, null, null, {});
    }
    const result = evidence(
      stored.count > 0 ? "unhealthy" : "healthy",
      false,
      stored.count,
      stored.oldestAgeSeconds,
      {
        staleCount: stored.count,
        previewCount: stored.previewCount,
        committedCount: stored.committedCount,
        engineCount: stored.engineCount,
      },
    );
    result.triggered = sustainedUnhealthy("stale_import", result);
    return result;
  }

  function sustainedUnhealthy(
    rule: OperatorAnomalyRule,
    input: Evidence,
  ): boolean {
    if (input.availability !== "unhealthy") {
      consecutiveUnhealthyWindows.set(rule, 0);
      return false;
    }
    const windows = (consecutiveUnhealthyWindows.get(rule) ?? 0) + 1;
    consecutiveUnhealthyWindows.set(rule, windows);
    return windows >= 2;
  }

  function evaluateRouteAttribution(at: number): Evidence {
    const http = readHttpSignals(at);
    const successful = http.successfulAttributionClasses;
    const apiSuccesses =
      (successful.registered ?? 0) +
      (successful.registered_unattributed ?? 0) +
      (successful.unknown_api ?? 0);
    const unknownRate = percent(http.unknownApiSuccesses, apiSuccesses);
    const unattributed = http.registeredUnattributedSuccesses >= 2;
    const unknown = http.unknownApiSuccesses >= 10 && unknownRate > 1;
    return evidence(
      unattributed || unknown ? "unhealthy" : "healthy",
      unattributed || unknown,
      http.unknownApiSuccesses + http.registeredUnattributedSuccesses,
      null,
      {
        unknownApiSuccesses: http.unknownApiSuccesses,
        unknownApiSuccessRatePercent: Number(unknownRate.toFixed(2)),
        registeredUnattributedSuccesses: http.registeredUnattributedSuccesses,
      },
    );
  }

  function evaluateHttpWsBurst(at: number): Evidence {
    const http = readHttpSignals(at);
    const ws = readWebSocketUpgradeSignals(at);
    const httpRate = percent(http.serverErrors, http.total);
    const wsRate = percent(ws.failures, ws.attempts);
    const httpBurst = http.serverErrors >= 5 && httpRate >= 2;
    const wsBurst = ws.failures >= 20 && wsRate >= 20;
    const result = evidence(
      httpBurst || wsBurst ? "unhealthy" : "healthy",
      false,
      http.serverErrors + ws.failures,
      null,
      {
        serverErrors: http.serverErrors,
        serverErrorRatePercent: Number(httpRate.toFixed(2)),
        failedWebSocketUpgrades: ws.failures,
        webSocketFailureRatePercent: Number(wsRate.toFixed(2)),
        webSocketUpgradeAttempts: ws.attempts,
      },
    );
    result.triggered = sustainedUnhealthy("http_ws_burst", result);
    return result;
  }

  function evaluateExceptionFingerprint(at: number): Evidence {
    const fingerprints = readExceptionFingerprintSignals(at);
    const unhealthy =
      fingerprints.maxGroupCount >= 3 || fingerprints.overflowCount >= 3;
    return evidence(
      unhealthy ? "unhealthy" : "healthy",
      unhealthy,
      fingerprints.maxGroupCount,
      null,
      {
        maxFingerprintCount: fingerprints.maxGroupCount,
        activeFingerprintGroups: fingerprints.activeGroups,
        overflowFingerprintCount: fingerprints.overflowCount,
      },
    );
  }

  async function evaluateMonitorGc(at: number): Promise<Evidence> {
    const stored = await storeEvidence(() =>
      dependencies.store.readCleanupSignals(),
    );
    const monitorAgeSeconds = secondsBetween(at, lastMonitorSampleAt);
    const monitorUnknown = lastMonitorSampleAt === null;
    const monitorOverdue =
      !monitorUnknown &&
      monitorAgeSeconds !== null &&
      monitorAgeSeconds * 1000 > MONITOR_SAMPLE_OVERDUE_MS;
    if (stored === null) {
      return evidence("unknown", false, null, monitorAgeSeconds, {
        monitorSampleAgeSeconds: monitorAgeSeconds,
      });
    }
    const cleanupFailed =
      stored.latestState === "failed" || stored.latestState === "lease_lost";
    const cleanupUnknown = stored.lastSuccessAtMs === null;
    const lastSuccessAtMs = stored.lastSuccessAtMs;
    const cleanupOverdue =
      lastSuccessAtMs !== null && at - lastSuccessAtMs > GC_SUCCESS_OVERDUE_MS;
    const unknown = monitorUnknown || cleanupUnknown;
    const unhealthy = monitorOverdue || cleanupFailed || cleanupOverdue;
    return evidence(
      unhealthy ? "unhealthy" : unknown ? "unknown" : "healthy",
      unhealthy,
      cleanupOverdue || cleanupFailed ? 1 : 0,
      monitorAgeSeconds,
      {
        monitorSampleAgeSeconds: monitorAgeSeconds,
        cleanupFailed,
        cleanupOverdue,
        cleanupSuccessAgeSeconds: secondsBetween(at, lastSuccessAtMs),
      },
    );
  }

  async function evaluate(
    rule: OperatorAnomalyRule,
    at: number,
  ): Promise<Evidence> {
    switch (rule) {
      case "immediate_delivery":
        return evaluateImmediateDelivery(at);
      case "stale_import":
        return evaluateStaleImport(at);
      case "route_attribution":
        return evaluateRouteAttribution(at);
      case "http_ws_burst":
        return evaluateHttpWsBurst(at);
      case "exception_fingerprint":
        return evaluateExceptionFingerprint(at);
      case "monitor_gc":
        return evaluateMonitorGc(at);
    }
  }

  function checkState(
    incident: IncidentState,
    input: Evidence,
  ): OperatorAnomalyCheckState {
    if (incident.open) return "failing";
    if (input.availability === "unhealthy") return "degraded";
    if (input.availability === "healthy") return "ok";
    return "unknown";
  }

  async function sample(): Promise<void> {
    if (sampling) return sampling;
    sampling = (async () => {
      const at = now();
      flushPendingTransitions(at);
      for (const rule of RULES) {
        const input = await evaluate(rule, at);
        const incident = incidents.get(rule);
        if (!incident) continue;
        if (input.triggered && !incident.observedOpen) {
          incident.observedOpen = true;
          incident.healthyWindows = 0;
          emitLifecycle(rule, "opened", input, at);
        } else if (input.availability === "healthy") {
          incident.healthyWindows += 1;
          if (incident.observedOpen && incident.healthyWindows >= 2) {
            incident.observedOpen = false;
            emitLifecycle(rule, "resolved", input, at);
          }
        } else {
          incident.healthyWindows = 0;
          if (
            incident.open &&
            input.availability === "unhealthy" &&
            (incident.lastEventAt === null ||
              at - incident.lastEventAt >= OPERATOR_ANOMALY_REPEAT_MS)
          ) {
            emitLifecycle(rule, "escalated", input, at);
          }
        }
        if (incident.open) dependencies.onIncidentOpenTick?.(rule, input);
        const detail = {
          ...input.detail,
          ...(input.oldestAgeSeconds !== null
            ? { oldestAgeSeconds: input.oldestAgeSeconds }
            : {}),
          incidentOpen: incident.open,
          suppressedEvents,
        };
        latest.set(rule, {
          key: rule,
          state: checkState(incident, input),
          detail,
        });
        dependencies.setGauge(rule, {
          open: incident.open,
          count: input.count,
          oldestAgeSeconds: input.oldestAgeSeconds,
        });
      }
      lastMonitorSampleAt = at;
    })().finally(() => {
      sampling = undefined;
    });
    return sampling;
  }

  return {
    sample,
    start() {
      if (timer) return;
      void sample();
      timer = setInterval(() => {
        void sample();
      }, OPERATOR_ANOMALY_SAMPLE_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    checks(): OperatorAnomalyCheck[] {
      return RULES.map(
        (rule) =>
          latest.get(rule) ?? {
            key: rule,
            state: "unknown",
            detail: { incidentOpen: incidents.get(rule)?.open ?? false },
          },
      );
    },
    resetForTest() {
      for (const incident of incidents.values()) {
        incident.observedOpen = false;
        incident.open = false;
        incident.healthyWindows = 0;
        incident.lastEventAt = null;
      }
      latest.clear();
      eventTimes.length = 0;
      pendingTransitions.length = 0;
      immediatePendingSamples = 0;
      consecutiveUnhealthyWindows.clear();
      lastMonitorSampleAt = null;
      suppressedEvents = 0;
    },
  };
}
