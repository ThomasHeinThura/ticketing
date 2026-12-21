import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: {
    userId: "user-1",
    actorType: "api_key" as const,
    apiKeyId: "key-1",
    impersonatedBy: null,
  },
  transaction: vi.fn(),
  authorizedRun: vi.fn(),
  tx: {
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("../../../../apps/api/src/database", async (original) => {
  const actual =
    await original<typeof import("../../../../apps/api/src/database")>();
  return {
    ...actual,
    default: { transaction: mocks.transaction },
  };
});
vi.mock("../../../../apps/api/src/imports/access", () => ({
  importActor: () => mocks.actor,
}));
vi.mock("../../../../apps/api/src/imports/engine/run-ops", () => ({
  authorizedRun: mocks.authorizedRun,
}));

import { revalidateImportRunOperationReplay } from "../../../../apps/api/src/imports/engine/run-ops-replay";

const createdAt = new Date("2026-12-19T08:30:00.000Z");
const digest = "a".repeat(64);

function jobFixture(kind: "discover" | "dry_run" = "discover") {
  return {
    kind,
    status: "running" as const,
    startedAt: "2026-12-19T08:31:00.000Z",
    updatedAt: "2026-12-19T08:31:00.000Z",
    heartbeatAt: null,
    pagesRead: 0,
    recordsProcessed: 0,
    totalRecords: null,
    failure: null,
  };
}

function runFixture(overrides: Record<string, unknown> = {}) {
  const job = jobFixture();
  return {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp",
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
    state: "queued" as const,
    phase: "created" as const,
    pausedReason: null,
    version: 1,
    mappingVersion: null,
    stats: {},
    cursor: null,
    job,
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
    ...overrides,
  };
}

function liveFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp",
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
    version: 1,
    createdAt,
    ...overrides,
  };
}

function discoveryReceipt() {
  const run = runFixture();
  return {
    status: "accepted" as const,
    job: run.job,
    run,
  };
}

function executeReceipt() {
  return {
    status: "started" as const,
    run: runFixture({
      state: "running",
      phase: "executing",
      version: 5,
      mappingVersion: 2,
      job: null,
      dryRun: {
        digest,
        mappingVersion: 2,
        total: 3,
        writes: 2,
        at: "2026-12-19T08:32:00.000Z",
      },
      approval: {
        required: false,
        approved: true,
        digest,
        totalCount: 3,
        mappingVersion: 2,
        pendingActionId: null,
      },
    }),
  };
}

function context(runId = "run-1"): Context {
  return {
    req: { param: (name: string) => (name === "id" ? runId : undefined) },
  } as unknown as Context;
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "Import retry result is unavailable",
  });
}

function expectNoWrites() {
  expect(mocks.tx.insert).not.toHaveBeenCalled();
  expect(mocks.tx.update).not.toHaveBeenCalled();
  expect(mocks.tx.delete).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(
    async (callback: (tx: typeof mocks.tx) => Promise<unknown>) =>
      callback(mocks.tx),
  );
  mocks.authorizedRun.mockResolvedValue(liveFixture());
});

describe("import run operation 202 replay authority", () => {
  it("uses the fresh operation's authorization helper before preserving a discovery acknowledgement", async () => {
    await expect(
      revalidateImportRunOperationReplay(
        context(),
        discoveryReceipt(),
        "discover",
      ),
    ).resolves.toBeUndefined();

    expect(mocks.authorizedRun).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "run-1",
      "POST /api/imports/{id}/discover",
      "work_item:create",
      "share",
    );
    expectNoWrites();
  });

  it("uses the dry-run and execute authority keys for those receipts", async () => {
    const dryRun = discoveryReceipt();
    const dryRunJob = jobFixture("dry_run");
    dryRun.job = dryRunJob;
    dryRun.run = { ...dryRun.run, job: dryRunJob };
    await revalidateImportRunOperationReplay(context(), dryRun, "dry_run");
    expect(mocks.authorizedRun).toHaveBeenLastCalledWith(
      mocks.tx,
      mocks.actor,
      "run-1",
      "POST /api/imports/{id}/dry-run-all",
      "work_item:create",
      "share",
    );

    mocks.authorizedRun.mockResolvedValue(liveFixture({ version: 5 }));
    await revalidateImportRunOperationReplay(
      context(),
      executeReceipt(),
      "execute",
    );
    expect(mocks.authorizedRun).toHaveBeenLastCalledWith(
      mocks.tx,
      mocks.actor,
      "run-1",
      "POST /api/imports/{id}/execute",
      "work_item:create",
      "share",
    );
  });

  it("keeps destination denial as a denial even for a well-formed parked receipt", async () => {
    mocks.authorizedRun.mockRejectedValue(
      new HTTPException(403, { message: "Insufficient permissions" }),
    );

    await expect(
      revalidateImportRunOperationReplay(
        context(),
        discoveryReceipt(),
        "discover",
      ),
    ).rejects.toMatchObject({ status: 403 });
    expectNoWrites();
  });

  it("returns the ordinary 404 for a missing live run before receipt consistency", async () => {
    mocks.authorizedRun.mockRejectedValue(
      new HTTPException(404, { message: "Import run not found" }),
    );

    await expect(
      revalidateImportRunOperationReplay(context(), "malformed", "discover"),
    ).rejects.toMatchObject({ status: 404, message: "Import run not found" });
  });

  it("fails closed when the run identity or immutable binding mismatches", async () => {
    const receipt = discoveryReceipt();
    const mismatches = [
      { ...receipt, runId: "run-2" },
      { ...receipt, run: { ...receipt.run, id: "run-2" } },
      { ...receipt, run: { ...receipt.run, workspaceId: "workspace-2" } },
      { ...receipt, run: { ...receipt.run, projectId: "project-2" } },
      { ...receipt, run: { ...receipt.run, sourceConnectionId: "source-2" } },
      {
        ...receipt,
        run: {
          ...receipt.run,
          createdAt: "2026-12-19T08:30:00.001Z",
        },
      },
      { ...receipt, run: { ...receipt.run, version: 2 } },
    ];

    for (const candidate of mismatches) {
      await expectUnavailable(
        revalidateImportRunOperationReplay(context(), candidate, "discover"),
      );
    }
  });

  it("fails closed for malformed or mismatched setup job acknowledgements", async () => {
    const receipt = discoveryReceipt();
    const malformed = [
      undefined,
      "not json",
      { ...receipt, extra: true },
      { ...receipt, status: "started" },
      { ...receipt, job: null },
      { ...receipt, job: jobFixture("dry_run") },
      {
        ...receipt,
        job: { ...jobFixture(), status: "completed" },
      },
      {
        ...receipt,
        run: { ...receipt.run, job: jobFixture("dry_run") },
      },
    ];

    for (const candidate of malformed) {
      await expectUnavailable(
        revalidateImportRunOperationReplay(context(), candidate, "discover"),
      );
    }
  });

  it("fails closed when an execute acknowledgement does not bind to the executing run", async () => {
    mocks.authorizedRun.mockResolvedValue(liveFixture({ version: 5 }));
    const receipt = executeReceipt();
    const malformed = [
      { ...receipt, status: "accepted" },
      { ...receipt, job: null },
      {
        ...receipt,
        run: { ...receipt.run, state: "queued" },
      },
      {
        ...receipt,
        run: { ...receipt.run, phase: "dry_run_ready" },
      },
    ];

    for (const candidate of malformed) {
      await expectUnavailable(
        revalidateImportRunOperationReplay(context(), candidate, "execute"),
      );
    }
  });

  it("preserves the real execute pending-approval envelope after the same live destination check", async () => {
    // The producer shape (`executeRun` in `service.ts`): a pending status, the
    // approval id and the run projection — no summary, no extra keys.
    mocks.authorizedRun.mockResolvedValue(
      liveFixture({ approvalPendingActionId: "pending-1" }),
    );
    await expect(
      revalidateImportRunOperationReplay(
        context(),
        {
          status: "pending_approval",
          pendingActionId: "pending-1",
          run: runFixture({
            approval: {
              required: true,
              approved: false,
              digest: null,
              totalCount: null,
              mappingVersion: null,
              pendingActionId: "pending-1",
            },
          }),
        },
        "execute",
      ),
    ).resolves.toBeUndefined();
    expect(mocks.authorizedRun).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "run-1",
      "POST /api/imports/{id}/execute",
      "work_item:create",
      "share",
    );
    expectNoWrites();
  });

  it("rejects a pending-action envelope on discover and dry-run-all", async () => {
    mocks.authorizedRun.mockResolvedValue(
      liveFixture({ approvalPendingActionId: "pending-1" }),
    );
    const receipt = {
      status: "pending_approval",
      pendingActionId: "pending-1",
      run: runFixture({
        approval: {
          required: true,
          approved: false,
          digest: null,
          totalCount: null,
          mappingVersion: null,
          pendingActionId: "pending-1",
        },
      }),
    };
    for (const operation of ["discover", "dry_run"] as const) {
      await expectUnavailable(
        revalidateImportRunOperationReplay(context(), receipt, operation),
      );
    }
  });

  it("fails closed for malformed or unbound execute pending-approval envelopes", async () => {
    mocks.authorizedRun.mockResolvedValue(
      liveFixture({ approvalPendingActionId: "pending-1" }),
    );
    const validRun = runFixture({
      approval: {
        required: true,
        approved: false,
        digest: null,
        totalCount: null,
        mappingVersion: null,
        pendingActionId: "pending-1",
      },
    });
    const valid = {
      status: "pending_approval" as const,
      pendingActionId: "pending-1",
      run: validRun,
    };
    const malformed = [
      // A missing run object is not sufficient shape evidence.
      { status: "pending_approval", pendingActionId: "pending-1" },
      // The generic summary form is not the execute producer shape.
      {
        status: "pending_approval",
        pendingActionId: "pending-1",
        summary: { redacted: true, targetCount: 1 },
      },
      { ...valid, extra: true },
      { ...valid, status: "accepted" },
      { ...valid, run: { ...validRun, id: "run-2" } },
      // The approval id must match the embedded run's own projection.
      {
        ...valid,
        run: {
          ...validRun,
          approval: { ...validRun.approval, pendingActionId: "pending-2" },
        },
      },
      {
        ...valid,
        run: {
          ...validRun,
          approval: { ...validRun.approval, pendingActionId: null },
        },
      },
    ];
    for (const candidate of malformed) {
      await expectUnavailable(
        revalidateImportRunOperationReplay(context(), candidate, "execute"),
      );
    }
  });

  it("fails closed when the live run does not carry the receipt's pending approval", async () => {
    // The live run has no outstanding approval (or a different one): the parked
    // receipt cannot be confirmed against live evidence.
    for (const live of [
      liveFixture(),
      liveFixture({ approvalPendingActionId: null }),
      liveFixture({ approvalPendingActionId: "pending-2" }),
    ]) {
      mocks.authorizedRun.mockResolvedValue(live);
      await expectUnavailable(
        revalidateImportRunOperationReplay(
          context(),
          {
            status: "pending_approval",
            pendingActionId: "pending-1",
            run: runFixture({
              approval: {
                required: true,
                approved: false,
                digest: null,
                totalCount: null,
                mappingVersion: null,
                pendingActionId: "pending-1",
              },
            }),
          },
          "execute",
        ),
      );
    }
  });
});
