import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  tx: {} as {
    select: unknown;
    insert: unknown;
  },
  insertedValues: undefined as Record<string, unknown> | undefined,
  requireAdmin: vi.fn(),
  requireProjectCapability: vi.fn(),
  loadConnection: vi.fn(),
  loadEngineRun: vi.fn(),
  activeStaffPerson: vi.fn(),
  audit: vi.fn(),
  reportImportAuditWriteFailure: vi.fn(),
  completeIdempotentWrite: vi.fn(),
  lockInstanceAdminSerialization: vi.fn(),
  actor: {
    userId: "user-1",
    actorType: "api_key" as const,
    apiKeyId: "key-1",
    impersonatedBy: null,
  },
}));

vi.mock("../../../../apps/api/src/imports/repository", () => ({
  lockImportRunWorkspaceShare: vi.fn().mockResolvedValue("workspace-1"),
  lockImportWorkspaceShare: vi.fn().mockResolvedValue(undefined),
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
vi.mock("../../../../apps/api/src/imports/engine/adapter", () => ({
  getImportAdapter: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/runner", () => ({
  kickImportRun: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/setup-job", () => ({
  cancelledJob: vi.fn(),
  kickImportSetupJob: vi.fn(),
  withJob: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/run-ops", () => ({
  audit: mocks.audit,
  authorizedRun: vi.fn(),
  conflict: (message: string) => new HTTPException(409, { message }),
  INVALIDATE: {},
  invalidateOutstandingApproval: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/store", async (original) => {
  const actual =
    await original<
      typeof import("../../../../apps/api/src/imports/engine/store")
    >();
  return {
    ...actual,
    activeStaffPerson: mocks.activeStaffPerson,
    loadConnection: mocks.loadConnection,
    loadEngineRun: mocks.loadEngineRun,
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

import { createEngineRun } from "../../../../apps/api/src/imports/engine/service";

const createdAt = new Date("2026-12-19T08:30:00.000Z");
const input = {
  projectId: "project-1",
  sourceRef: "synthetic-source",
};
const connection = {
  id: "source-1",
  workspaceId: "workspace-1",
  pluginId: "import.mcp" as const,
};
const run = {
  id: "run-1",
  workspaceId: "workspace-1",
  projectId: "project-1",
  pluginId: "import.mcp" as const,
  sourceRef: "synthetic-source",
  sourceConnectionId: "source-1",
  state: "queued" as const,
  enginePhase: "created" as const,
  pausedReason: null,
  version: 1,
  stats: {},
  sourceCursor: null,
  engineDiscovery: null,
  engineDryRunDigest: null,
  engineDryRunMappingVersion: null,
  engineDryRunReport: null,
  engineDryRunAt: null,
  approvedDigest: null,
  approvedCount: null,
  approvedMappingVersion: null,
  approvalPendingActionId: null,
  createdAt,
  updatedAt: createdAt,
};

function installTx() {
  mocks.tx = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => [{ workspaceId: "workspace-1" }]),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((values: Record<string, unknown>) => {
        mocks.events.push("insert");
        mocks.insertedValues = values;
        return {
          returning: vi.fn(async () => [{ id: "run-1" }]),
        };
      }),
    })),
  };
}

function contextWithReservation() {
  const reservation = {
    actorType: "api_key" as const,
    actorId: "key-1",
    key: "test-retry",
    token: "reservation-1",
    ttlMs: 60_000,
    completedInTransaction: false,
  };
  const c = {
    get: (key: string) =>
      key === "idempotentWriteReservation" ? reservation : undefined,
  } as unknown as Context;
  return { c, reservation };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.insertedValues = undefined;
  installTx();
  mocks.requireAdmin.mockResolvedValue(undefined);
  mocks.requireProjectCapability.mockResolvedValue(undefined);
  mocks.loadConnection.mockResolvedValue(connection);
  mocks.activeStaffPerson.mockResolvedValue({ id: "person-1" });
  mocks.loadEngineRun.mockResolvedValue(run);
  mocks.audit.mockImplementation(async () => {
    mocks.events.push("audit");
    return false;
  });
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
});

describe("engine run creation idempotent receipt transaction", () => {
  it("finishes the creation receipt inside the run transaction", async () => {
    const { c, reservation } = contextWithReservation();
    const result = await createEngineRun(c, "source-1", input);

    expect(result).toEqual({
      id: "run-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      pluginId: "import.mcp",
      sourceRef: "synthetic-source",
      sourceConnectionId: "source-1",
      state: "queued",
      phase: "created",
      pausedReason: null,
      version: 1,
      mappingVersion: null,
      stats: {},
      cursor: null,
      job: null,
      dryRun: null,
      approval: {
        required: false,
        approved: false,
        digest: null,
        totalCount: null,
        mappingVersion: null,
        pendingActionId: null,
      },
      createdAt: createdAt.toISOString(),
      updatedAt: createdAt.toISOString(),
    });
    expect(mocks.insertedValues).toMatchObject({
      workspaceId: "workspace-1",
      projectId: "project-1",
      pluginId: "import.mcp",
      sourceRef: "synthetic-source",
      sourceConnectionId: "source-1",
      enginePhase: "created",
      startedBy: "person-1",
      startedByApiKeyId: "key-1",
      state: "queued",
      stats: {},
      log: [],
    });
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledOnce();
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[0]).toBe(mocks.tx);
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[1]).toBe(reservation);
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[2]).toEqual(result);
    expect(reservation.completedInTransaction).toBe(true);

    const completion = mocks.events.indexOf("complete-receipt");
    const finalCommit = mocks.events.lastIndexOf("commit");
    expect(completion).toBeGreaterThan(mocks.events.indexOf("insert"));
    expect(completion).toBeGreaterThan(mocks.events.indexOf("audit"));
    expect(completion).toBeLessThan(finalCommit);
    expect(mocks.events.indexOf("report-audit")).toBeGreaterThan(finalCommit);
  });

  it("rolls the run creation back when the receipt cannot be finished in that transaction", async () => {
    mocks.completeIdempotentWrite.mockImplementationOnce(async () => {
      mocks.events.push("complete-receipt");
      throw new HTTPException(500, {
        message: "idempotency_response_too_large",
      });
    });
    const { c } = contextWithReservation();

    await expect(createEngineRun(c, "source-1", input)).rejects.toMatchObject({
      status: 500,
      message: "idempotency_response_too_large",
    });
    expect(mocks.events).toContain("rollback");
    expect(mocks.events.lastIndexOf("commit")).toBeLessThan(
      mocks.events.indexOf("rollback"),
    );
    expect(mocks.reportImportAuditWriteFailure).not.toHaveBeenCalled();
  });
});
