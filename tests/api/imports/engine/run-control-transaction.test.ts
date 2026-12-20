import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_STORED_BODY_BYTES } from "../../../../apps/api/src/middleware/idempotency";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  tx: {} as {
    update: unknown;
  },
  requireAdmin: vi.fn(),
  requireProjectCapability: vi.fn(),
  authorizedRun: vi.fn(),
  loadMapping: vi.fn(),
  loadEngineRun: vi.fn(),
  activeStaffPerson: vi.fn(),
  audit: vi.fn(),
  invalidateOutstandingApproval: vi.fn(),
  reportImportAuditWriteFailure: vi.fn(),
  completeIdempotentWrite: vi.fn(),
  lockInstanceAdminSerialization: vi.fn(),
  kickImportRun: vi.fn(),
  actor: {
    userId: "user-1",
    actorType: "api_key" as const,
    apiKeyId: "key-1",
    impersonatedBy: null,
  },
}));

vi.mock("../../../../apps/api/src/database", async (original) => {
  const actual =
    await original<typeof import("../../../../apps/api/src/database")>();
  return {
    ...actual,
    default: {
      transaction: async (
        callback: (tx: typeof mocks.tx) => Promise<unknown>,
      ) => {
        mocks.events.push("begin");
        try {
          const result = await callback(mocks.tx);
          mocks.events.push("commit");
          return result;
        } catch (error) {
          mocks.events.push("rollback");
          throw error;
        }
      },
    },
  };
});
vi.mock("../../../../apps/api/src/imports/access", () => ({
  importActor: () => mocks.actor,
  importOrigin: vi.fn(),
  requireImportInstanceAdmin: mocks.requireAdmin,
  requireImportProjectCapability: mocks.requireProjectCapability,
  requireImportWorkspaceRead: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/service", () => ({
  appendImportAudit: vi.fn(),
  reportImportAuditWriteFailure: mocks.reportImportAuditWriteFailure,
}));
vi.mock("../../../../apps/api/src/imports/engine/adapter", async (original) => {
  const actual =
    await original<
      typeof import("../../../../apps/api/src/imports/engine/adapter")
    >();
  return { ...actual, getImportAdapter: vi.fn() };
});
vi.mock("../../../../apps/api/src/imports/engine/runner", () => ({
  kickImportRun: mocks.kickImportRun,
}));
vi.mock("../../../../apps/api/src/imports/engine/setup-job", () => ({
  cancelledJob: vi.fn(),
  kickImportSetupJob: vi.fn(),
  withJob: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/run-ops", () => ({
  audit: mocks.audit,
  authorizedRun: mocks.authorizedRun,
  conflict: (message: string) => new HTTPException(409, { message }),
  INVALIDATE: {},
  invalidateOutstandingApproval: mocks.invalidateOutstandingApproval,
}));
vi.mock("../../../../apps/api/src/imports/engine/store", async (original) => {
  const actual =
    await original<
      typeof import("../../../../apps/api/src/imports/engine/store")
    >();
  return {
    ...actual,
    activeStaffPerson: mocks.activeStaffPerson,
    loadEngineRun: mocks.loadEngineRun,
    loadMapping: mocks.loadMapping,
  };
});
vi.mock("../../../../apps/api/src/instance/users/repository", () => ({
  lockInstanceAdminSerialization: mocks.lockInstanceAdminSerialization,
}));
vi.mock(
  "../../../../apps/api/src/pending-action/lifecycle-invalidation",
  () => ({ lockPendingActionLifecycle: vi.fn() }),
);
vi.mock("../../../../apps/api/src/api-key/enforce", () => ({
  clientIpForContext: () => null,
}));
vi.mock("../../../../apps/api/src/audit/controllers/audit-read-common", () => ({
  requestAuditActor: () => ({
    actorIp: null,
    userAgent: null,
    traceId: null,
  }),
}));
vi.mock("../../../../apps/api/src/notification-preferences/secrets", () => ({
  encryptSecret: vi.fn(),
  decryptSecret: vi.fn((value: string) => value),
}));
vi.mock("../../../../apps/api/src/middleware/idempotency.repository", () => ({
  completeIdempotentWrite: mocks.completeIdempotentWrite,
}));

import {
  pauseRun,
  resumeRun,
} from "../../../../apps/api/src/imports/engine/service";

const at = "2026-12-19T08:30:00.000Z";
const digest = "a".repeat(64);

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp" as const,
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
    state: "running" as const,
    enginePhase: "executing" as const,
    pausedReason: null,
    version: 7,
    stats: { created: 1, processed: 2 },
    sourceCursor: { cursor: "10", exhausted: false },
    engineDiscovery: null,
    engineDryRunDigest: digest,
    engineDryRunMappingVersion: 3,
    engineDryRunReport: {
      counts: { created: 1, updated: 0, rejected: 0, skipped: 1, processed: 2 },
    },
    engineDryRunAt: new Date(at),
    approvedDigest: digest,
    approvedCount: 2,
    approvedMappingVersion: 3,
    approvalPendingActionId: null,
    createdAt: new Date(at),
    updatedAt: new Date(at),
    ...overrides,
  };
}

function pausedRun(version = 7) {
  return run({
    state: "paused",
    pausedReason: "operator",
    version,
  });
}

function installTx() {
  mocks.tx = {
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(async () => {
          mocks.events.push("update-run");
        }),
      })),
    })),
  };
}

function contextWithReservation(key = "run-control-retry") {
  const reservation = {
    actorType: "api_key" as const,
    actorId: "key-1",
    key,
    token: "reservation-1",
    ttlMs: 60_000,
    completedInTransaction: false,
  };
  const c = {
    get: (name: string) =>
      name === "idempotentWriteReservation" ? reservation : undefined,
  } as unknown as Context;
  return { c, reservation };
}

function expectCompletionOrder(finalCommitBoundary = true) {
  const completion = mocks.events.indexOf("complete-receipt");
  expect(completion).toBeGreaterThan(-1);
  const finalCommit = mocks.events.lastIndexOf("commit");
  expect(completion).toBeLessThan(finalCommit);
  if (finalCommitBoundary)
    expect(mocks.events.indexOf("report-audit")).toBeGreaterThan(finalCommit);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  installTx();
  mocks.authorizedRun.mockImplementation(async () => {
    mocks.events.push("authorize");
    return run();
  });
  mocks.loadMapping.mockImplementation(async () => {
    mocks.events.push("load-mapping");
    return { profileId: "profile-1", version: 3, entries: [] };
  });
  mocks.loadEngineRun.mockImplementation(async () => {
    mocks.events.push("reload-run");
    return run({ version: 8, updatedAt: new Date("2026-12-19T08:31:00.000Z") });
  });
  mocks.activeStaffPerson.mockResolvedValue({ id: "person-new" });
  mocks.audit.mockImplementation(async () => {
    mocks.events.push("audit");
    return false;
  });
  mocks.invalidateOutstandingApproval.mockResolvedValue(undefined);
  mocks.reportImportAuditWriteFailure.mockImplementation(async () => {
    mocks.events.push("report-audit");
  });
  mocks.completeIdempotentWrite.mockImplementation(
    async (_tx: unknown, reservation: { completedInTransaction: boolean }) => {
      mocks.events.push("complete-receipt");
      reservation.completedInTransaction = true;
    },
  );
  mocks.lockInstanceAdminSerialization.mockResolvedValue(undefined);
  mocks.kickImportRun.mockImplementation(() => {
    mocks.events.push("kick-run");
  });
});

describe("pause run idempotent receipt transaction", () => {
  it("finishes a changed pause receipt inside the mutation transaction and never wakes the engine", async () => {
    mocks.authorizedRun.mockImplementation(async () => {
      mocks.events.push("authorize");
      return run();
    });
    mocks.loadEngineRun.mockImplementation(async () => {
      mocks.events.push("reload-run");
      return run({
        state: "paused",
        pausedReason: "operator",
        version: 8,
        updatedAt: new Date("2026-12-19T08:31:00.000Z"),
      });
    });
    const { c, reservation } = contextWithReservation("pause-retry");

    const result = await pauseRun(c, "run-1");

    expect(result).toMatchObject({
      id: "run-1",
      state: "paused",
      pausedReason: "operator",
      version: 8,
    });
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      reservation,
      result,
    );
    expect(reservation.completedInTransaction).toBe(true);
    expectCompletionOrder();
    expect(mocks.events.indexOf("audit")).toBeLessThan(
      mocks.events.indexOf("complete-receipt"),
    );
    expect(mocks.kickImportRun).not.toHaveBeenCalled();
    expect(mocks.events).not.toContain("kick-run");
  });

  it("finishes an authorized pause no-op receipt without a mutation or audit", async () => {
    const alreadyPaused = pausedRun(8);
    mocks.authorizedRun.mockImplementation(async () => {
      mocks.events.push("authorize");
      return alreadyPaused;
    });
    const { c, reservation } = contextWithReservation("pause-noop-retry");

    const result = await pauseRun(c, "run-1");

    expect(result).toMatchObject({
      state: "paused",
      pausedReason: "operator",
      version: 8,
    });
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      reservation,
      result,
    );
    expect(mocks.tx.update).not.toHaveBeenCalled();
    expect(mocks.loadEngineRun).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expectCompletionOrder();
    expect(mocks.kickImportRun).not.toHaveBeenCalled();
  });

  it("rolls back a pause when receipt completion fails", async () => {
    mocks.completeIdempotentWrite.mockImplementation(async () => {
      mocks.events.push("complete-receipt");
      throw new HTTPException(409, { message: "idempotency_key_in_flight" });
    });
    const { c } = contextWithReservation("pause-rollback");

    await expect(pauseRun(c, "run-1")).rejects.toMatchObject({
      status: 409,
      message: "idempotency_key_in_flight",
    });
    expect(mocks.events).toContain("rollback");
    expect(mocks.events).not.toContain("commit");
    expect(mocks.reportImportAuditWriteFailure).not.toHaveBeenCalled();
    expect(mocks.kickImportRun).not.toHaveBeenCalled();
  });

  it("preserves the oversized-response cap: pause commits but no replay receipt is stored", async () => {
    const hugeSourceRef = `source-${"x".repeat(MAX_STORED_BODY_BYTES)}`;
    mocks.authorizedRun.mockImplementation(async () => {
      mocks.events.push("authorize");
      return run({ sourceRef: hugeSourceRef });
    });
    mocks.loadEngineRun.mockImplementation(async () => {
      mocks.events.push("reload-run");
      return run({
        sourceRef: hugeSourceRef,
        state: "paused",
        pausedReason: "operator",
        version: 8,
      });
    });
    const { c } = contextWithReservation("pause-oversized");

    const result = await pauseRun(c, "run-1");

    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeGreaterThan(
      MAX_STORED_BODY_BYTES,
    );
    expect(result.state).toBe("paused");
    expect(mocks.completeIdempotentWrite).not.toHaveBeenCalled();
    expect(mocks.events).toContain("commit");
    expect(mocks.events).not.toContain("rollback");
  });
});

describe("resume run idempotent receipt transaction", () => {
  function preparePaused() {
    mocks.authorizedRun.mockImplementation(async () => {
      mocks.events.push("authorize");
      return pausedRun();
    });
    mocks.loadEngineRun.mockImplementation(async () => {
      mocks.events.push("reload-run");
      return run({
        version: 8,
        updatedAt: new Date("2026-12-19T08:31:00.000Z"),
      });
    });
  }

  it("finishes a changed resume receipt inside the mutation transaction, then wakes once after commit", async () => {
    preparePaused();
    const { c, reservation } = contextWithReservation("resume-retry");

    const result = await resumeRun(c, "run-1");

    expect(result).toMatchObject({
      id: "run-1",
      state: "running",
      pausedReason: null,
      version: 8,
    });
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      reservation,
      result,
    );
    expect(reservation.completedInTransaction).toBe(true);
    expectCompletionOrder();
    expect(mocks.events.indexOf("audit")).toBeLessThan(
      mocks.events.indexOf("complete-receipt"),
    );
    expect(mocks.kickImportRun).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(mocks.events.indexOf("kick-run")).toBeGreaterThan(
      mocks.events.lastIndexOf("commit"),
    );
    expect(mocks.events.filter((event) => event === "kick-run")).toHaveLength(
      1,
    );
  });

  it("finishes an authorized resume no-op receipt without mutation or audit and keeps the single retained wakeup", async () => {
    const alreadyRunning = run({ version: 8 });
    mocks.authorizedRun.mockImplementation(async () => {
      mocks.events.push("authorize");
      return alreadyRunning;
    });
    const { c, reservation } = contextWithReservation("resume-noop-retry");

    const result = await resumeRun(c, "run-1");

    expect(result).toMatchObject({
      state: "running",
      pausedReason: null,
      version: 8,
    });
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      reservation,
      result,
    );
    expect(mocks.tx.update).not.toHaveBeenCalled();
    expect(mocks.loadMapping).not.toHaveBeenCalled();
    expect(mocks.loadEngineRun).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expectCompletionOrder();
    expect(mocks.kickImportRun).toHaveBeenCalledExactlyOnceWith("run-1");
  });

  it("does not wake for a running no-op outside the executing phase", async () => {
    mocks.authorizedRun.mockImplementation(async () => {
      mocks.events.push("authorize");
      return run({ enginePhase: "discovered", version: 8 });
    });
    const { c } = contextWithReservation("resume-noop-not-executing");

    const result = await resumeRun(c, "run-1");

    expect(result.phase).toBe("discovered");
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledOnce();
    expect(mocks.kickImportRun).not.toHaveBeenCalled();
  });

  it("preserves the oversized-response cap: resume commits and wakes once but stores no replay", async () => {
    const hugeSourceRef = `source-${"x".repeat(MAX_STORED_BODY_BYTES)}`;
    mocks.authorizedRun.mockImplementation(async () => {
      mocks.events.push("authorize");
      return { ...pausedRun(), sourceRef: hugeSourceRef };
    });
    mocks.loadEngineRun.mockImplementation(async () => {
      mocks.events.push("reload-run");
      return run({ sourceRef: hugeSourceRef, version: 8 });
    });
    const { c } = contextWithReservation("resume-oversized");

    const result = await resumeRun(c, "run-1");

    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeGreaterThan(
      MAX_STORED_BODY_BYTES,
    );
    expect(result.state).toBe("running");
    expect(mocks.completeIdempotentWrite).not.toHaveBeenCalled();
    expect(mocks.events).toContain("commit");
    expect(mocks.events).not.toContain("rollback");
    expect(mocks.kickImportRun).toHaveBeenCalledExactlyOnceWith("run-1");
  });

  it("rolls back a resume when receipt completion fails and never wakes the engine", async () => {
    preparePaused();
    mocks.completeIdempotentWrite.mockImplementation(async () => {
      mocks.events.push("complete-receipt");
      throw new HTTPException(409, { message: "idempotency_key_in_flight" });
    });
    const { c } = contextWithReservation("resume-rollback");

    await expect(resumeRun(c, "run-1")).rejects.toMatchObject({
      status: 409,
      message: "idempotency_key_in_flight",
    });
    expect(mocks.events).toContain("rollback");
    expect(mocks.events).not.toContain("commit");
    expect(mocks.reportImportAuditWriteFailure).not.toHaveBeenCalled();
    expect(mocks.kickImportRun).not.toHaveBeenCalled();
  });
});
