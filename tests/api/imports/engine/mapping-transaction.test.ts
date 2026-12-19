import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MappingEntry } from "../../../../apps/api/src/imports/engine/mapping";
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
  saveMapping: vi.fn(),
  loadEngineRun: vi.fn(),
  activeStaffPerson: vi.fn(),
  staffPeople: vi.fn(),
  audit: vi.fn(),
  invalidateOutstandingApproval: vi.fn(),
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
  kickImportRun: vi.fn(),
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
    saveMapping: mocks.saveMapping,
    staffPeopleInWorkspaceOrganisation: mocks.staffPeople,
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

import { saveMappingEdits } from "../../../../apps/api/src/imports/engine/service";

const at = "2026-12-19T08:30:00.000Z";
const baseEntries: MappingEntry[] = [
  {
    domain: "state",
    value: "Backlog",
    target: { kind: "group", group: "backlog" },
    status: "proposed",
    affected: 2,
  },
  {
    domain: "type",
    value: "Bug",
    target: { kind: "target", id: "type-1" },
    status: "proposed",
    affected: 2,
  },
];
const input = {
  expectedMappingVersion: 1,
  entries: [
    {
      domain: "state" as const,
      value: "Backlog",
      target: { kind: "group" as const, group: "started" as const },
    },
  ],
};

function run(version = 5) {
  return {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp" as const,
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
    state: "queued" as const,
    enginePhase: "discovered" as const,
    pausedReason: null,
    version,
    stats: {},
    sourceCursor: null,
    engineDiscovery: {
      counts: { issue: 2 },
      totalRecords: 2,
      unreadable: {},
      at,
    },
    engineDryRunDigest: null,
    engineDryRunMappingVersion: null,
    engineDryRunReport: null,
    engineDryRunAt: null,
    approvedDigest: null,
    approvedCount: null,
    approvedMappingVersion: null,
    approvalPendingActionId: null,
    createdAt: new Date(at),
    updatedAt: new Date(at),
  };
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

function contextWithReservation() {
  const reservation = {
    actorType: "api_key" as const,
    actorId: "key-1",
    key: "mapping-retry",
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

function mockMapping(entries = baseEntries, version = 1) {
  mocks.loadMapping.mockImplementation(async () => {
    mocks.events.push("load-mapping");
    return { profileId: "profile-1", version, entries };
  });
  mocks.saveMapping.mockImplementation(
    async (_tx: unknown, _run: unknown, savedEntries: MappingEntry[]) => {
      mocks.events.push("save-mapping");
      return {
        profileId: "profile-1",
        version: version + 1,
        entries: savedEntries,
      };
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  installTx();
  const initialRun = run(5);
  mocks.authorizedRun.mockImplementation(async () => {
    mocks.events.push("authorize");
    return initialRun;
  });
  mockMapping();
  mocks.loadEngineRun.mockImplementation(async () => {
    mocks.events.push("reload-run");
    return run(6);
  });
  mocks.activeStaffPerson.mockResolvedValue({ id: "person-1" });
  mocks.staffPeople.mockImplementation(
    async (_tx: unknown, _workspace: string, ids: string[]) => new Set(ids),
  );
  mocks.invalidateOutstandingApproval.mockImplementation(async () => {
    mocks.events.push("invalidate-approval");
  });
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

describe("import mapping idempotent receipt transaction", () => {
  it("finishes a changed mapping receipt inside the mutation transaction", async () => {
    const { c, reservation } = contextWithReservation();
    const result = await saveMappingEdits(c, "run-1", input);

    expect(result).toMatchObject({
      runId: "run-1",
      mappingVersion: 2,
    });
    expect(result.entries).toContainEqual({
      domain: "state",
      value: "Backlog",
      target: { kind: "group", group: "started" },
      status: "confirmed",
      affected: 2,
    });
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledOnce();
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[0]).toBe(mocks.tx);
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[1]).toBe(reservation);
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[2]).toEqual(result);
    expect(reservation.completedInTransaction).toBe(true);

    const completion = mocks.events.indexOf("complete-receipt");
    const finalCommit = mocks.events.lastIndexOf("commit");
    expect(completion).toBeGreaterThan(mocks.events.indexOf("save-mapping"));
    expect(completion).toBeGreaterThan(mocks.events.indexOf("update-run"));
    expect(completion).toBeGreaterThan(mocks.events.indexOf("audit"));
    expect(completion).toBeLessThan(finalCommit);
    expect(mocks.events.indexOf("report-audit")).toBeGreaterThan(finalCommit);
  });

  it("finishes a no-op receipt without a mapping write, audit or invalidation", async () => {
    const unchanged: MappingEntry[] = baseEntries.map((entry) =>
      entry.domain === "state"
        ? {
            ...entry,
            target: { kind: "group", group: "started" },
            status: "confirmed",
          }
        : entry,
    );
    mockMapping(unchanged, 2);
    const { c } = contextWithReservation();
    const result = await saveMappingEdits(c, "run-1", {
      ...input,
      expectedMappingVersion: 2,
    });

    expect(result.mappingVersion).toBe(2);
    expect(mocks.saveMapping).not.toHaveBeenCalled();
    expect(mocks.invalidateOutstandingApproval).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.events).not.toContain("update-run");
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledOnce();
    expect(mocks.events.indexOf("complete-receipt")).toBeLessThan(
      mocks.events.lastIndexOf("commit"),
    );
  });

  it("rolls the mapping mutation back when a storable receipt cannot be finished", async () => {
    mocks.completeIdempotentWrite.mockImplementationOnce(async () => {
      mocks.events.push("complete-receipt");
      throw new HTTPException(500, {
        message: "idempotency_response_too_large",
      });
    });
    const { c } = contextWithReservation();

    await expect(saveMappingEdits(c, "run-1", input)).rejects.toMatchObject({
      status: 500,
      message: "idempotency_response_too_large",
    });
    expect(mocks.events).toContain("rollback");
    expect(mocks.events.lastIndexOf("commit")).toBeLessThan(
      mocks.events.indexOf("rollback"),
    );
    expect(mocks.reportImportAuditWriteFailure).not.toHaveBeenCalled();
  });

  it("preserves the retained oversized-response cap without rolling back the successful edit", async () => {
    const largeEntries: MappingEntry[] = Array.from(
      { length: 2700 },
      (_, index) => ({
        domain: "label",
        value: `label-${String(index).padStart(4, "0")}-${"x".repeat(64)}`,
        target: null,
        status: "unmapped",
        affected: 1,
      }),
    );
    mockMapping(largeEntries, 1);
    const { c } = contextWithReservation();

    const result = await saveMappingEdits(c, "run-1", {
      expectedMappingVersion: 1,
      entries: [
        {
          domain: "label",
          value: largeEntries[0]?.value ?? "",
          target: { kind: "ignore" },
        },
      ],
    });

    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeGreaterThan(
      MAX_STORED_BODY_BYTES,
    );
    expect(mocks.completeIdempotentWrite).not.toHaveBeenCalled();
    expect(mocks.events).toContain("commit");
    expect(mocks.events).not.toContain("rollback");
    expect(result.mappingVersion).toBe(2);
  });
});
