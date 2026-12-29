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
  requireAdmin: vi.fn(),
  requireProjectCapability: vi.fn(),
  lockShared: vi.fn(),
  loadRun: vi.fn(),
  tx: {
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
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
    default: { transaction: mocks.transaction },
  };
});
vi.mock("../../../../apps/api/src/imports/access", () => ({
  importActor: () => mocks.actor,
  requireImportInstanceAdmin: mocks.requireAdmin,
  requireImportProjectCapability: mocks.requireProjectCapability,
}));
vi.mock("../../../../apps/api/src/instance/users/repository", () => ({
  lockInstanceAdminSerializationShared: mocks.lockShared,
}));
vi.mock(
  "../../../../apps/api/src/imports/engine/run-control-replay.repository",
  () => ({ loadEngineRunControlReplayRun: mocks.loadRun }),
);

import { revalidateImportRunControlReplay } from "../../../../apps/api/src/imports/engine/run-control-replay";

const createdAt = new Date("2026-12-19T08:30:00.000Z");
const updatedAt = "2026-12-19T08:31:00.000Z";
const digest = "a".repeat(64);

function receiptFixture() {
  return {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp",
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
    state: "paused" as const,
    phase: "executing" as const,
    pausedReason: "operator" as const,
    version: 8,
    mappingVersion: 3,
    stats: { created: 4, processed: 6 },
    cursor: { exhausted: false },
    job: null,
    dryRun: {
      digest,
      mappingVersion: 3,
      total: 6,
      writes: 4,
      at: "2026-12-19T08:29:00.000Z",
    },
    approval: {
      required: false,
      approved: true,
      digest,
      totalCount: 6,
      mappingVersion: 3,
      pendingActionId: null,
    },
    createdAt: createdAt.toISOString(),
    updatedAt,
  };
}

function resumeReceiptFixture() {
  return {
    ...receiptFixture(),
    state: "running" as const,
    pausedReason: null,
    version: 9,
  };
}

function rowFixture(version = 8, overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp",
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
    version,
    createdAt,
    ...overrides,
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
  mocks.requireAdmin.mockResolvedValue(undefined);
  mocks.requireProjectCapability.mockResolvedValue(undefined);
  mocks.lockShared.mockResolvedValue(undefined);
  mocks.loadRun.mockResolvedValue(rowFixture());
});

describe("import run control replay authority", () => {
  it("rechecks live authority and immutable run facts before preserving a pause receipt", async () => {
    await expect(
      revalidateImportRunControlReplay(context(), receiptFixture(), "pause"),
    ).resolves.toBeUndefined();

    expect(mocks.requireAdmin).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "POST /api/imports/{id}/pause",
    );
    expect(mocks.loadRun).toHaveBeenCalledExactlyOnceWith(mocks.tx, "run-1");
    expect(mocks.requireProjectCapability).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "workspace-1",
      "project-1",
      "work_item:create",
    );
    expectNoWrites();
  });

  it("takes the shared instance-admin lock before replay authority and run locks", async () => {
    await revalidateImportRunControlReplay(
      context(),
      receiptFixture(),
      "pause",
    );

    expect(mocks.lockShared).toHaveBeenCalledExactlyOnceWith(mocks.tx);
    const lockOrder = mocks.lockShared.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(
      mocks.requireAdmin.mock.invocationCallOrder[0] ?? 0,
    );
    expect(lockOrder).toBeLessThan(
      mocks.loadRun.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("preserves a valid resume receipt and uses the resume authority key", async () => {
    mocks.loadRun.mockResolvedValue(rowFixture(9));
    await expect(
      revalidateImportRunControlReplay(
        context(),
        resumeReceiptFixture(),
        "resume",
      ),
    ).resolves.toBeUndefined();
    expect(mocks.requireAdmin).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "POST /api/imports/{id}/resume",
    );
    expectNoWrites();
  });

  it("preserves a paused no-op receipt with a non-operator pause reason", async () => {
    await expect(
      revalidateImportRunControlReplay(
        context(),
        { ...receiptFixture(), pausedReason: "authority_lost" as const },
        "pause",
      ),
    ).resolves.toBeUndefined();
  });

  it("preserves a historical receipt after the run version has legitimately advanced", async () => {
    mocks.loadRun.mockResolvedValue(rowFixture(12));
    await expect(
      revalidateImportRunControlReplay(context(), receiptFixture(), "pause"),
    ).resolves.toBeUndefined();
  });

  it("fails closed for malformed, rewritten or internally inconsistent receipts", async () => {
    const receipt = receiptFixture();
    const rewritten = [
      undefined,
      "not json",
      { ...receipt, extra: true },
      { ...receipt, id: "run-2" },
      { ...receipt, state: "running" },
      { ...receipt, version: 0 },
      { ...receipt, stats: { created: -1 } },
      { ...receipt, stats: { created: 4, unexpected: 1 } },
      {
        ...receipt,
        dryRun: { ...receipt.dryRun, digest: "not-a-digest" },
      },
      {
        ...receipt,
        approval: { ...receipt.approval, approved: false },
      },
      {
        ...receipt,
        approval: { ...receipt.approval, required: true },
      },
      {
        ...receipt,
        approval: { ...receipt.approval, digest: "b".repeat(64) },
      },
    ];

    for (const body of rewritten) {
      await expectUnavailable(
        revalidateImportRunControlReplay(context(), body, "pause"),
      );
    }
    expect(mocks.requireProjectCapability).not.toHaveBeenCalled();
  });

  it("refuses action post-state mismatches in both directions", async () => {
    await expectUnavailable(
      revalidateImportRunControlReplay(context(), receiptFixture(), "resume"),
    );
    await expectUnavailable(
      revalidateImportRunControlReplay(
        context(),
        resumeReceiptFixture(),
        "pause",
      ),
    );
    expect(mocks.requireProjectCapability).not.toHaveBeenCalled();
  });

  it("preserves producer-valid running no-op receipts outside the executing phase", async () => {
    mocks.loadRun.mockResolvedValue(rowFixture(9));
    await expect(
      revalidateImportRunControlReplay(
        context(),
        {
          ...resumeReceiptFixture(),
          phase: "discovered" as const,
        },
        "resume",
      ),
    ).resolves.toBeUndefined();
  });

  it("fails closed when immutable current-row facts differ or the version regresses", async () => {
    const receipt = receiptFixture();
    for (const row of [
      { ...rowFixture(), projectId: "project-2" },
      { ...rowFixture(), pluginId: "import.csv" },
      { ...rowFixture(), sourceRef: "other-source" },
      { ...rowFixture(), sourceConnectionId: "source-2" },
      { ...rowFixture(), createdAt: new Date("2026-12-19T08:30:01.000Z") },
      { ...rowFixture(), version: 7 },
    ]) {
      mocks.loadRun.mockResolvedValue(row);
      await expectUnavailable(
        revalidateImportRunControlReplay(context(), receipt, "pause"),
      );
    }
    expectNoWrites();
  });

  it("returns the ordinary 404 when the path-addressed run is missing before receipt checks", async () => {
    mocks.loadRun.mockResolvedValue(null);
    await expect(
      revalidateImportRunControlReplay(context(), "malformed", "pause"),
    ).rejects.toMatchObject({ status: 404, message: "Import run not found" });
    expect(mocks.requireProjectCapability).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("propagates current authority denials instead of converting them into a receipt", async () => {
    mocks.requireProjectCapability.mockRejectedValue(
      new HTTPException(404, { message: "Import run not found" }),
    );
    await expect(
      revalidateImportRunControlReplay(context(), receiptFixture(), "pause"),
    ).rejects.toMatchObject({ status: 404 });
    expectNoWrites();
  });

  it("loads the current run by id through a shared lock with a bounded projection", async () => {
    const repository = await vi.importActual<
      typeof import("../../../../apps/api/src/imports/engine/run-control-replay.repository")
    >("../../../../apps/api/src/imports/engine/run-control-replay.repository");

    const limit = vi.fn(async () => [rowFixture()]);
    const forShare = vi.fn(() => ({ limit }));
    const where = vi.fn(() => ({ for: forShare }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn((_selection: Record<string, unknown>) => ({ from }));

    await expect(
      repository.loadEngineRunControlReplayRun({ select } as never, "run-1"),
    ).resolves.toEqual(rowFixture());
    expect(Object.keys(select.mock.calls[0]?.[0] ?? {})).toEqual([
      "id",
      "workspaceId",
      "projectId",
      "pluginId",
      "sourceRef",
      "sourceConnectionId",
      "version",
      "createdAt",
    ]);
    expect(forShare).toHaveBeenCalledExactlyOnceWith("share");
    expect(limit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
