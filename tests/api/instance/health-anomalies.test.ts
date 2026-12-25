import { readFileSync } from "node:fs";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jobRuntimeMocks = vi.hoisted(() => ({
  execute: vi.fn(),
  claim: vi.fn(),
  release: vi.fn(),
  renew: vi.fn(),
  identity: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", async () => ({
  default: {
    execute: jobRuntimeMocks.execute,
    transaction: (run: (tx: unknown) => unknown) =>
      run({ execute: jobRuntimeMocks.execute }),
  },
  schema: {
    ...(await import("../../../apps/api/src/database/schema")),
    ...(await import("../../../apps/api/src/database/schema-imports")),
  },
}));

vi.mock("../../../apps/api/src/scheduler/repository", () => ({
  claimJobLease: jobRuntimeMocks.claim,
  releaseJobLease: jobRuntimeMocks.release,
  renewJobLease: jobRuntimeMocks.renew,
}));

vi.mock("../../../apps/api/src/permissions/resolve-identity", async () => {
  const actual = await vi.importActual<
    typeof import("../../../apps/api/src/permissions/resolve-identity")
  >("../../../apps/api/src/permissions/resolve-identity");
  return {
    ...actual,
    resolveIdentity: jobRuntimeMocks.identity,
  };
});

import { classifyDeliveries } from "../../../apps/api/src/instance/health/classify";
import {
  dispatchOneManualRun,
  runScheduledJobWithHistory,
} from "../../../apps/api/src/instance/jobs/runtime";
import {
  EXCEPTION_FINGERPRINT_GROUP_CAP,
  readExceptionFingerprintSignals,
  recordExceptionFingerprint,
  resetExceptionFingerprints,
} from "../../../apps/api/src/instance/observability/exception-fingerprints";
import {
  createOperatorAnomalyMonitor,
  OPERATOR_ANOMALY_EVENT_WINDOW_CAP,
  OPERATOR_ANOMALY_EVENT_WINDOW_MS,
  type OperatorAnomalyEventInput,
  type OperatorAnomalyStore,
} from "../../../apps/api/src/instance/observability/operator-monitor";
import {
  type PersistedOutboxDrainRunSignal,
  readOutboxDrainSignals,
  recordHttpSignal,
  recordOutboxDrainJobSignal,
  recordWebSocketUpgradeSignal,
  resetObservabilitySignalWindows,
  signalsFromPersistedOutboxDrainRuns,
} from "../../../apps/api/src/instance/observability/signal-windows";
import { resolveIdentityFromFacts } from "../../../apps/api/src/permissions/resolve-identity";

type FakeStoreState = {
  immediate: {
    pendingCount: number;
    oldestAgeSeconds: number | null;
    destinationUnresolvedCount: number;
  };
  stale: {
    count: number;
    oldestAgeSeconds: number | null;
    previewCount: number;
    committedCount: number;
    engineCount: number;
  };
  cleanup: {
    latestState: string | null;
    lastSuccessAtMs: number | null;
  };
  outbox?: PersistedOutboxDrainRunSignal[];
  failStale?: boolean;
};

function fakeStore(state: FakeStoreState): OperatorAnomalyStore {
  return {
    readImmediateDeliverySignals: async () => state.immediate,
    readStaleImportSignals: async () => {
      if (state.failStale) throw new Error("sample unavailable");
      return state.stale;
    },
    readCleanupSignals: async () => state.cleanup,
    readOutboxDrainRunSignals: async () => state.outbox ?? [],
  };
}

function healthyState(now: number): FakeStoreState {
  return {
    immediate: {
      pendingCount: 0,
      oldestAgeSeconds: null,
      destinationUnresolvedCount: 0,
    },
    stale: {
      count: 0,
      oldestAgeSeconds: null,
      previewCount: 0,
      committedCount: 0,
      engineCount: 0,
    },
    cleanup: { latestState: "succeeded", lastSuccessAtMs: now },
  };
}

it("renews an open incident on each sample without renewing after resolution", async () => {
  const state = healthyState(Date.now());
  state.immediate.pendingCount = 1;
  const renew = vi.fn();
  const events: OperatorAnomalyEventInput[] = [];
  const monitor = createOperatorAnomalyMonitor({
    store: fakeStore(state),
    emit: (event) => events.push(event),
    setGauge: () => {},
    onSinkFailure: () => {},
    onIncidentOpenTick: renew,
  });
  await monitor.sample();
  await monitor.sample();
  expect(events).toContainEqual(
    expect.objectContaining({ rule: "immediate_delivery", event: "opened" }),
  );
  expect(renew).toHaveBeenCalledWith(
    "immediate_delivery",
    expect.objectContaining({ availability: "unhealthy", count: 1 }),
  );
  state.immediate.pendingCount = 0;
  await monitor.sample();
  await monitor.sample();
  const count = renew.mock.calls.filter(
    ([rule]) => rule === "immediate_delivery",
  ).length;
  await monitor.sample();
  expect(
    renew.mock.calls.filter(([rule]) => rule === "immediate_delivery"),
  ).toHaveLength(count);
});

function monitorFixture(state: FakeStoreState) {
  const events: OperatorAnomalyEventInput[] = [];
  const gauges: Array<{
    rule: string;
    open: boolean;
    count: number | null;
    oldestAgeSeconds: number | null;
  }> = [];
  let sinkFailures = 0;
  const monitor = createOperatorAnomalyMonitor({
    store: fakeStore(state),
    emit: (input) => events.push(input),
    setGauge: (rule, gauge) => gauges.push({ rule, ...gauge }),
    onSinkFailure: () => {
      sinkFailures += 1;
    },
  });

  return {
    monitor,
    events,
    gauges,
    sinkFailures: () => sinkFailures,
  };
}

async function advanceAndSample(
  monitor: { sample(): Promise<void> },
  ms: number,
) {
  await vi.advanceTimersByTimeAsync(ms);
  await monitor.sample();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-22T12:00:00.000Z"));
  resetExceptionFingerprints();
  resetObservabilitySignalWindows();
  vi.clearAllMocks();
  jobRuntimeMocks.execute.mockResolvedValue({ rowCount: 1, rows: [] });
  jobRuntimeMocks.claim.mockResolvedValue(true);
  jobRuntimeMocks.release.mockResolvedValue(undefined);
  jobRuntimeMocks.renew.mockResolvedValue(true);
  jobRuntimeMocks.identity.mockImplementation(async () =>
    resolveIdentityFromFacts({
      userId: "admin-user",
      person: {
        personId: "admin-person",
        organisationId: "internal-org",
        side: "staff",
        active: true,
        organisationActive: true,
        organisationPortalAccess: false,
        organisationDeleted: false,
      },
      banned: false,
      isInstanceAdmin: true,
      workspaceMemberships: [],
      teamMemberships: [],
      credential: "session",
    }),
  );
});

afterEach(() => {
  resetExceptionFingerprints();
  resetObservabilitySignalWindows();
  vi.useRealTimers();
});

describe("operator anomaly monitor", () => {
  it("requires two aged immediate-delivery samples and two healthy windows to resolve", async () => {
    const state = healthyState(Date.now());
    state.immediate = {
      pendingCount: 1,
      oldestAgeSeconds: 16 * 60,
      destinationUnresolvedCount: 1,
    };
    const { monitor, events } = monitorFixture(state);

    await monitor.sample();
    expect(events).toEqual([]);
    expect(
      monitor.checks().find((check) => check.key === "immediate_delivery")
        ?.state,
    ).toBe("degraded");

    await advanceAndSample(monitor, 60_000);
    expect(events).toEqual([
      {
        rule: "immediate_delivery",
        event: "opened",
        count: 1,
        oldestAgeSeconds: 16 * 60,
      },
    ]);

    state.immediate.pendingCount = 0;
    state.immediate.oldestAgeSeconds = null;
    state.immediate.destinationUnresolvedCount = 0;
    await advanceAndSample(monitor, 60_000);
    expect(events).toHaveLength(1);
    await advanceAndSample(monitor, 60_000);
    expect(events.at(-1)).toEqual({
      rule: "immediate_delivery",
      event: "resolved",
      count: 0,
      oldestAgeSeconds: null,
    });
  });

  it("repeats an unresolved incident at most once per hour", async () => {
    const state = healthyState(Date.now());
    state.stale = {
      count: 1,
      oldestAgeSeconds: 24 * 60 * 60,
      previewCount: 0,
      committedCount: 1,
      engineCount: 0,
    };
    const { monitor, events } = monitorFixture(state);

    await monitor.sample();
    expect(events).toEqual([]);
    await advanceAndSample(monitor, 60_000);
    expect(
      events
        .filter((event) => event.rule === "stale_import")
        .map((event) => event.event),
    ).toEqual(["opened"]);
    await advanceAndSample(monitor, 29 * 60_000);
    expect(
      events
        .filter((event) => event.rule === "stale_import")
        .map((event) => event.event),
    ).toEqual(["opened"]);

    await advanceAndSample(monitor, 31 * 60_000);
    expect(
      events
        .filter((event) => event.rule === "stale_import")
        .map((event) => event.event),
    ).toEqual(["opened", "escalated"]);
  });

  it("coalesces capped hourly escalations into one pending transition per rule", async () => {
    const state = healthyState(Date.now());
    state.cleanup = {
      latestState: "failed",
      lastSuccessAtMs: Date.now(),
    };
    const { monitor, events } = monitorFixture(state);

    await monitor.sample();
    expect(events).toEqual([
      {
        rule: "monitor_gc",
        event: "opened",
        count: 1,
        oldestAgeSeconds: null,
      },
    ]);

    state.stale = {
      count: 1,
      oldestAgeSeconds: 24 * 60 * 60,
      previewCount: 0,
      committedCount: 1,
      engineCount: 0,
    };
    const primedAt = Date.now() + 59 * 60_000;
    for (let index = 0; index < 5; index++) {
      recordHttpSignal({
        at: primedAt,
        status: 500,
        attributionClass: "registered",
      });
    }
    for (let index = 0; index < 20; index++) {
      recordWebSocketUpgradeSignal({ at: primedAt, failed: true });
    }
    await advanceAndSample(monitor, 59 * 60_000);
    expect(events).toHaveLength(1);

    const triggeredAt = Date.now() + 60_000;
    for (let index = 0; index < 3; index++) {
      recordOutboxDrainJobSignal({
        at: triggeredAt - (2 - index) * 30_000,
        result: "degraded",
      });
      recordExceptionFingerprint({
        at: triggeredAt,
        errorClass: "TypeError",
        route: "GET /api/public/health/live",
        stack:
          "TypeError: redacted\n    at handler (/repo/apps/api/src/same.ts:10:2)",
      });
    }
    for (let index = 0; index < 2; index++) {
      recordHttpSignal({
        at: triggeredAt,
        status: 200,
        attributionClass: "registered_unattributed",
      });
    }
    await advanceAndSample(monitor, 60_000);
    expect(events).toHaveLength(1 + OPERATOR_ANOMALY_EVENT_WINDOW_CAP);
    expect(
      events.some(
        (event) => event.rule === "monitor_gc" && event.event === "escalated",
      ),
    ).toBe(false);

    await advanceAndSample(monitor, 60_000);
    await advanceAndSample(monitor, 60_000);
    expect(
      events.some(
        (event) => event.rule === "monitor_gc" && event.event === "escalated",
      ),
    ).toBe(false);

    await advanceAndSample(monitor, 8 * 60_000);
    const escalations = events.filter(
      (event) => event.rule === "monitor_gc" && event.event === "escalated",
    );
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ count: 1 });
  });

  it("counts one sink failure without repeating the same lifecycle transition", async () => {
    const state = healthyState(Date.now());
    state.stale = {
      count: 1,
      oldestAgeSeconds: 24 * 60 * 60,
      previewCount: 0,
      committedCount: 1,
      engineCount: 0,
    };
    const events: OperatorAnomalyEventInput[] = [];
    let sinkFailures = 0;
    let throwOnce = true;
    const monitor = createOperatorAnomalyMonitor({
      store: fakeStore(state),
      emit: (input) => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error("sink unavailable");
        }
        events.push(input);
      },
      setGauge: () => {},
      onSinkFailure: () => {
        sinkFailures += 1;
      },
    });

    await monitor.sample();
    await advanceAndSample(monitor, 60_000);
    expect(events).toEqual([]);
    expect(sinkFailures).toBe(1);

    await advanceAndSample(monitor, 60_000);
    expect(events).toEqual([]);
    expect(sinkFailures).toBe(1);

    for (let index = 0; index < 59; index++) {
      await advanceAndSample(monitor, 60_000);
    }
    expect(events.filter((event) => event.rule === "stale_import")).toEqual([
      {
        rule: "stale_import",
        event: "escalated",
        count: 1,
        oldestAgeSeconds: 24 * 60 * 60,
      },
    ]);
    expect(sinkFailures).toBe(1);
  });

  it("never clears an open incident on unknown missing samples", async () => {
    const state = healthyState(Date.now());
    state.stale = {
      count: 1,
      oldestAgeSeconds: 24 * 60 * 60,
      previewCount: 1,
      committedCount: 0,
      engineCount: 0,
    };
    const { monitor, events } = monitorFixture(state);

    await monitor.sample();
    expect(events).toHaveLength(0);
    await advanceAndSample(monitor, 60_000);
    expect(events).toHaveLength(1);

    state.failStale = true;
    await advanceAndSample(monitor, 60_000);
    await advanceAndSample(monitor, 60_000);
    expect(events).toHaveLength(1);
    expect(
      monitor.checks().find((check) => check.key === "stale_import")?.detail
        .incidentOpen,
    ).toBe(true);

    state.failStale = false;
    state.stale.count = 0;
    state.stale.oldestAgeSeconds = null;
    await advanceAndSample(monitor, 60_000);
    expect(events).toHaveLength(1);
    await advanceAndSample(monitor, 60_000);
    expect(events.at(-1)?.event).toBe("resolved");
  });

  it("rates unknown API successes against API successes rather than static traffic", async () => {
    const state = healthyState(Date.now());
    const at = Date.now();
    for (let index = 0; index < 10; index++) {
      recordHttpSignal({ at, status: 200, attributionClass: "unknown_api" });
    }
    recordHttpSignal({ at, status: 200, attributionClass: "registered" });
    for (let index = 0; index < 989; index++) {
      recordHttpSignal({ at, status: 200, attributionClass: "static_asset" });
    }
    const { monitor } = monitorFixture(state);

    await monitor.sample();

    expect(
      monitor.checks().find((check) => check.key === "route_attribution"),
    ).toMatchObject({
      state: "failing",
      detail: {
        unknownApiSuccesses: 10,
        unknownApiSuccessRatePercent: 90.91,
      },
    });
  });

  it("caps sanitized exception fingerprint groups and summarizes overflow", async () => {
    const at = Date.now();
    for (let index = 0; index < EXCEPTION_FINGERPRINT_GROUP_CAP + 1; index++) {
      recordExceptionFingerprint({
        at,
        errorClass: "Error",
        route: "GET /api/public/health/live",
        stack: `Error: redacted\n    at handler (/repo/apps/api/src/fixture-${index}.ts:10:2)`,
      });
    }

    for (let index = 0; index < 2; index++) {
      recordExceptionFingerprint({
        at,
        errorClass: "Error",
        route: "GET /api/public/health/live",
        stack: `Error: redacted
    at handler (/repo/apps/api/src/fixture-overflow.ts:10:2)`,
      });
    }

    const signals = readExceptionFingerprintSignals(at);
    expect(signals.activeGroups).toBe(EXCEPTION_FINGERPRINT_GROUP_CAP);
    expect(signals.overflowCount).toBe(3);

    const { monitor } = monitorFixture(healthyState(at));
    await monitor.sample();
    expect(
      monitor.checks().find((check) => check.key === "exception_fingerprint"),
    ).toMatchObject({
      state: "failing",
      detail: { overflowFingerprintCount: 3 },
    });
  });

  it("replays persisted outbox outcomes on a web replica that records no local job signals", async () => {
    const at = Date.now();
    const state = healthyState(at);
    state.outbox = [
      { state: "failed", finishedAtMs: at, requestedAtMs: at - 100 },
      {
        state: "failed",
        finishedAtMs: at - 30_000,
        requestedAtMs: at - 30_100,
      },
      {
        state: "failed",
        finishedAtMs: at - 60_000,
        requestedAtMs: at - 60_100,
      },
    ];
    const { monitor } = monitorFixture(state);

    await monitor.sample();

    expect(
      monitor.checks().find((check) => check.key === "immediate_delivery"),
    ).toMatchObject({
      state: "failing",
      detail: { consecutiveDegradedDrainRuns: 3 },
    });
  });

  it("clears a persisted degraded streak when the newest stored outbox run is healthy", async () => {
    const at = Date.now();
    const state = healthyState(at);
    state.outbox = [
      { state: "succeeded", finishedAtMs: at, requestedAtMs: at - 100 },
      {
        state: "failed",
        finishedAtMs: at - 30_000,
        requestedAtMs: at - 30_100,
      },
      {
        state: "failed",
        finishedAtMs: at - 60_000,
        requestedAtMs: at - 60_100,
      },
    ];
    const { monitor } = monitorFixture(state);

    await monitor.sample();

    expect(
      monitor.checks().find((check) => check.key === "immediate_delivery")
        ?.detail.consecutiveDegradedDrainRuns,
    ).toBe(0);
  });

  it("keeps operator alerting loop-free with no notification or outbox writes", () => {
    const source = [
      readFileSync(
        new URL(
          "../../../apps/api/src/instance/observability/operator-monitor.ts",
          import.meta.url,
        ),
        "utf8",
      ),
      readFileSync(
        new URL(
          "../../../apps/api/src/instance/observability/operator-monitor.repository.ts",
          import.meta.url,
        ),
        "utf8",
      ),
    ].join("\n");

    expect(source).not.toMatch(
      /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:notification(?:_[a-z]+)?|outbox(?:_[a-z]+)?)\b/iu,
    );
    expect(source).not.toContain("enqueueOutboxEvent");
  });

  it("enforces the global event budget while keeping counters local", async () => {
    const state = healthyState(Date.now());
    state.stale = {
      count: 1,
      oldestAgeSeconds: 24 * 60 * 60,
      previewCount: 0,
      committedCount: 0,
      engineCount: 1,
    };
    const at = Date.now();
    for (let index = 0; index < 5; index++) {
      recordHttpSignal({ at, status: 500, attributionClass: "registered" });
    }
    for (let index = 0; index < 20; index++) {
      recordWebSocketUpgradeSignal({ at, failed: true });
    }
    const { monitor, events, sinkFailures } = monitorFixture(state);

    await monitor.sample();
    expect(events).toEqual([]);
    for (let index = 0; index < 2; index++) {
      recordHttpSignal({
        at,
        status: 200,
        attributionClass: "registered_unattributed",
      });
    }
    for (let index = 0; index < 3; index++) {
      recordExceptionFingerprint({
        at,
        errorClass: "TypeError",
        route: "GET /api/public/health/live",
        stack:
          "TypeError: redacted\n    at handler (/repo/apps/api/src/same.ts:10:2)",
      });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    const drainAt = Date.now();
    for (let index = 0; index < 3; index++) {
      recordOutboxDrainJobSignal({
        at: drainAt - (2 - index) * 30_000,
        result: "degraded",
      });
    }
    state.immediate = {
      pendingCount: 1,
      oldestAgeSeconds: 16 * 60,
      destinationUnresolvedCount: 1,
    };
    state.cleanup = { latestState: "failed", lastSuccessAtMs: Date.now() };
    await monitor.sample();

    expect(events).toHaveLength(OPERATOR_ANOMALY_EVENT_WINDOW_CAP);
    expect(events.every((event) => event.event === "opened")).toBe(true);
    expect(sinkFailures()).toBe(0);
    expect(
      monitor
        .checks()
        .every((check) => Number.isInteger(check.detail.suppressedEvents)),
    ).toBe(true);
    expect(
      monitor.checks().some((check) => check.detail.suppressedEvents === 1),
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(OPERATOR_ANOMALY_EVENT_WINDOW_MS);
    await monitor.sample();
    expect(events).toHaveLength(OPERATOR_ANOMALY_EVENT_WINDOW_CAP + 1);
    expect(events.at(-1)).toMatchObject({
      rule: "monitor_gc",
      event: "opened",
    });
  });

  it("emits a capped resolution in FIFO order once the global window slides", async () => {
    const state = healthyState(Date.now());
    state.stale = {
      count: 1,
      oldestAgeSeconds: 24 * 60 * 60,
      previewCount: 0,
      committedCount: 0,
      engineCount: 1,
    };
    const at = Date.now();
    for (let index = 0; index < 5; index++) {
      recordHttpSignal({ at, status: 500, attributionClass: "registered" });
    }
    for (let index = 0; index < 20; index++) {
      recordWebSocketUpgradeSignal({ at, failed: true });
    }
    const { monitor, events } = monitorFixture(state);

    await monitor.sample();
    for (let index = 0; index < 2; index++) {
      recordHttpSignal({
        at,
        status: 200,
        attributionClass: "registered_unattributed",
      });
    }
    for (let index = 0; index < 3; index++) {
      recordExceptionFingerprint({
        at,
        errorClass: "TypeError",
        route: "GET /api/public/health/live",
        stack:
          "TypeError: redacted\n    at handler (/repo/apps/api/src/same.ts:10:2)",
      });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    const drainAt = Date.now();
    for (let index = 0; index < 3; index++) {
      recordOutboxDrainJobSignal({
        at: drainAt - (2 - index) * 30_000,
        result: "degraded",
      });
    }
    state.immediate = {
      pendingCount: 1,
      oldestAgeSeconds: 16 * 60,
      destinationUnresolvedCount: 1,
    };
    state.cleanup = { latestState: "failed", lastSuccessAtMs: Date.now() };
    await monitor.sample();
    expect(events).toHaveLength(OPERATOR_ANOMALY_EVENT_WINDOW_CAP);

    state.immediate = {
      pendingCount: 0,
      oldestAgeSeconds: null,
      destinationUnresolvedCount: 0,
    };
    await advanceAndSample(monitor, 60_000);
    expect(events).toHaveLength(OPERATOR_ANOMALY_EVENT_WINDOW_CAP);
    await advanceAndSample(monitor, 60_000);
    expect(events).toHaveLength(OPERATOR_ANOMALY_EVENT_WINDOW_CAP);

    await advanceAndSample(monitor, 8 * 60_000);
    expect(events).toHaveLength(OPERATOR_ANOMALY_EVENT_WINDOW_CAP + 2);
    expect(events.at(-2)).toMatchObject({
      rule: "monitor_gc",
      event: "opened",
    });
    expect(events.at(-1)).toMatchObject({
      rule: "immediate_delivery",
      event: "resolved",
      count: 0,
      oldestAgeSeconds: null,
    });
    expect(
      monitor.checks().find((check) => check.key === "immediate_delivery")
        ?.detail.incidentOpen,
    ).toBe(false);
  });
});

describe("outbox drain signal windows", () => {
  it("breaks a degraded streak when a healthy drain outcome is observed", () => {
    const at = Date.now();
    recordOutboxDrainJobSignal({ at, result: "degraded" });
    recordOutboxDrainJobSignal({ at: at + 1_000, result: "degraded" });
    recordOutboxDrainJobSignal({ at: at + 2_000, result: "ok" });
    recordOutboxDrainJobSignal({ at: at + 3_000, result: "degraded" });

    expect(readOutboxDrainSignals(at + 3_000).consecutiveDegraded).toBe(1);
  });

  it("keeps the streak active through a failed drain rather than treating it as healthy", () => {
    const at = Date.now();
    recordOutboxDrainJobSignal({ at, result: "degraded" });
    recordOutboxDrainJobSignal({ at: at + 1_000, result: "failed" });

    expect(readOutboxDrainSignals(at + 1_000).consecutiveDegraded).toBe(2);
  });

  it("replays consecutive unhealthy terminal rows until a healthy row breaks the streak", () => {
    const at = Date.now();
    const rows: PersistedOutboxDrainRunSignal[] = [
      { state: "failed", finishedAtMs: at, requestedAtMs: at - 100 },
      {
        state: "failed",
        finishedAtMs: at - 30_000,
        requestedAtMs: at - 30_100,
      },
      {
        state: "succeeded",
        finishedAtMs: at - 60_000,
        requestedAtMs: at - 60_100,
      },
      {
        state: "failed",
        finishedAtMs: at - 90_000,
        requestedAtMs: at - 90_100,
      },
    ];

    expect(signalsFromPersistedOutboxDrainRuns(rows, at)).toMatchObject({
      consecutiveDegraded: 2,
      lastDegradedAt: at,
    });
    expect(
      signalsFromPersistedOutboxDrainRuns(rows.slice(2), at)
        .consecutiveDegraded,
    ).toBe(0);
  });
});

describe("outbox drain run history outcomes", () => {
  function sqlQueries() {
    return jobRuntimeMocks.execute.mock.calls.map(([statement]) =>
      new PgDialect().sqlToQuery(statement),
    );
  }

  it("persists overlapping degraded and healthy runs against their own row ids", async () => {
    let finishFirst: ((result: { degraded: boolean }) => void) | undefined;
    let finishSecond: ((result: { degraded: boolean }) => void) | undefined;
    const first = runScheduledJobWithHistory(
      "outbox-drain",
      () =>
        new Promise<{ degraded: boolean }>((resolve) => {
          finishFirst = resolve;
        }),
    );
    const second = runScheduledJobWithHistory(
      "outbox-drain",
      () =>
        new Promise<{ degraded: boolean }>((resolve) => {
          finishSecond = resolve;
        }),
    );
    await vi.waitFor(() => {
      expect(finishFirst).toBeDefined();
      expect(finishSecond).toBeDefined();
    });

    finishSecond?.({ degraded: false });
    await second;
    finishFirst?.({ degraded: true });
    await first;

    const queries = sqlQueries();
    const insertedIds = queries
      .filter((query) => query.sql.includes("INSERT INTO instance_job_run"))
      .map((query) => query.params[0]);
    expect(insertedIds).toHaveLength(2);
    const [firstRunId, secondRunId] = insertedIds;
    const completions = queries.filter(
      (query) =>
        query.sql.includes("UPDATE instance_job_run") &&
        query.sql.includes("duration_ms") &&
        query.sql.includes("error_code"),
    );
    const healthyCompletion = completions.find((query) =>
      query.params.includes("succeeded"),
    );
    const degradedCompletion = completions.find(
      (query) =>
        query.params.includes("failed") &&
        query.params.includes("handler_failed"),
    );

    expect(healthyCompletion?.params).toContain(secondRunId);
    expect(healthyCompletion?.params).not.toContain(firstRunId);
    expect(degradedCompletion?.params).toContain(firstRunId);
    expect(degradedCompletion?.params).not.toContain(secondRunId);
  });

  function mockManualOutboxRunExecutionQueries() {
    jobRuntimeMocks.execute.mockImplementation(async (statement) => {
      const sqlText = new PgDialect().sqlToQuery(statement).sql;
      if (sqlText.includes("WHERE trigger = 'manual' AND state = 'queued'")) {
        return {
          rowCount: 1,
          rows: [
            {
              id: "manual-1",
              name: "outbox-drain",
              actorPersonId: "admin-person",
            },
          ],
        };
      }
      if (sqlText.includes("FROM instance_job_configuration")) {
        return { rowCount: 1, rows: [{ enabled: true }] };
      }
      if (sqlText.includes('SELECT u.id AS "userId"')) {
        return { rowCount: 1, rows: [{ userId: "admin-user" }] };
      }
      return { rowCount: 1, rows: [{ id: "manual-1" }] };
    });
  }

  it("persists a degraded manual drain as failed against its claimed manual row", async () => {
    mockManualOutboxRunExecutionQueries();

    await dispatchOneManualRun((name) =>
      name === "outbox-drain" ? async () => ({ degraded: true }) : undefined,
    );

    const completions = sqlQueries().filter(
      (query) =>
        query.sql.includes("UPDATE instance_job_run") &&
        query.sql.includes("duration_ms") &&
        query.sql.includes("error_code"),
    );
    const degradedCompletion = completions.find(
      (query) =>
        query.params.includes("failed") &&
        query.params.includes("handler_failed"),
    );
    expect(degradedCompletion?.params).toContain("manual-1");
    expect(
      completions.some((query) => query.params.includes("succeeded")),
    ).toBe(false);
  });

  it("does not relabel any previous row when the history insert fails", async () => {
    jobRuntimeMocks.execute.mockRejectedValueOnce(
      new Error("history insert unavailable"),
    );

    await expect(
      runScheduledJobWithHistory("outbox-drain", async () => ({
        degraded: true,
      })),
    ).resolves.toEqual({ degraded: true });

    expect(jobRuntimeMocks.execute).toHaveBeenCalledTimes(1);
    expect(
      sqlQueries().some((query) =>
        query.sql.includes("UPDATE instance_job_run"),
      ),
    ).toBe(false);
  });
});

describe("delivery health classification", () => {
  it("surfaces aged unresolved deliveries and degraded drain streaks without hiding dead letters", () => {
    const base = {
      outboxDead: 0,
      outboxPending: 2,
      deliveriesDead: 0,
      deliveriesPending: 4,
      agedDeliveriesPending: 0,
      oldestPendingAgeSeconds: null,
      destinationUnresolvedCount: 0,
      consecutiveDegradedDrainRuns: 0,
    };
    expect(classifyDeliveries(base).state).toBe("ok");
    expect(
      classifyDeliveries({
        ...base,
        agedDeliveriesPending: 1,
        oldestPendingAgeSeconds: 960,
      }),
    ).toMatchObject({
      state: "degraded",
      detail: { agedDeliveriesPending: 1, oldestPendingAgeSeconds: 960 },
    });
    expect(
      classifyDeliveries({ ...base, destinationUnresolvedCount: 2 }).state,
    ).toBe("degraded");
    expect(
      classifyDeliveries({ ...base, consecutiveDegradedDrainRuns: 1 }).state,
    ).toBe("degraded");
    expect(
      classifyDeliveries({
        ...base,
        deliveriesDead: 1,
        destinationUnresolvedCount: 2,
      }).state,
    ).toBe("failing");
  });
});
