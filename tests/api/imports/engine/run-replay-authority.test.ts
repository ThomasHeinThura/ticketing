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
vi.mock(
  "../../../../apps/api/src/imports/engine/run-replay.repository",
  () => ({ loadEngineRunCreateReplayRun: mocks.loadRun }),
);

import { revalidateCreateEngineRunReplay } from "../../../../apps/api/src/imports/engine/run-replay";

const createdAt = new Date("2026-12-19T08:30:00.000Z");

function fixture() {
  const input = {
    projectId: "project-1",
    sourceRef: "synthetic-source",
  };
  const receipt = {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp",
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
    state: "queued" as const,
    phase: "created" as const,
    pausedReason: null,
    version: 1 as const,
    mappingVersion: null,
    stats: {},
    cursor: null,
    job: null,
    dryRun: null,
    approval: {
      required: false as const,
      approved: false as const,
      digest: null,
      totalCount: null,
      mappingVersion: null,
      pendingActionId: null,
    },
    createdAt: createdAt.toISOString(),
    updatedAt: createdAt.toISOString(),
  };
  const row = {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp",
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
    createdAt,
  };
  return { input, receipt, row };
}

function context(body: unknown): Context {
  return {
    req: { json: async () => body },
  } as unknown as Context;
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "Import retry result is unavailable",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(
    async (callback: (tx: typeof mocks.tx) => Promise<unknown>) =>
      callback(mocks.tx),
  );
  mocks.requireAdmin.mockResolvedValue(undefined);
  mocks.requireProjectCapability.mockResolvedValue(undefined);
  const { row } = fixture();
  mocks.loadRun.mockResolvedValue(row);
});

describe("engine run creation replay authority", () => {
  it("rechecks live authority and verifies immutable row facts before preserving a valid receipt", async () => {
    const { input, receipt } = fixture();
    await expect(
      revalidateCreateEngineRunReplay(context(input), "source-1", receipt),
    ).resolves.toBeUndefined();

    expect(mocks.requireAdmin).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "POST /api/import-sources/{id}/runs",
    );
    expect(mocks.loadRun).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      "run-1",
      "workspace-1",
    );
    expect(mocks.requireProjectCapability).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "workspace-1",
      "project-1",
      "work_item:create",
    );
    expect(mocks.tx.insert).not.toHaveBeenCalled();
    expect(mocks.tx.update).not.toHaveBeenCalled();
    expect(mocks.tx.delete).not.toHaveBeenCalled();
  });

  it("keeps a project authority loss as a denial instead of serving the parked receipt", async () => {
    const { input, receipt } = fixture();
    mocks.requireProjectCapability.mockRejectedValue(
      new HTTPException(404, { message: "Import run not found" }),
    );
    await expect(
      revalidateCreateEngineRunReplay(context(input), "source-1", receipt),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.tx.insert).not.toHaveBeenCalled();
  });

  it("fails closed when the parked response is not a receipt object", async () => {
    const { input } = fixture();
    await expectUnavailable(
      revalidateCreateEngineRunReplay(context(input), "source-1", undefined),
    );
    await expectUnavailable(
      revalidateCreateEngineRunReplay(context(input), "source-1", "not json"),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("fails closed when the replayed request facts no longer match the receipt", async () => {
    const { input, receipt } = fixture();
    const mismatches = [
      { ...input, projectId: "project-2" },
      { ...input, sourceRef: "other-source" },
    ];

    for (const mismatch of mismatches) {
      await expectUnavailable(
        revalidateCreateEngineRunReplay(context(mismatch), "source-1", receipt),
      );
    }
    await expectUnavailable(
      revalidateCreateEngineRunReplay(context(input), "source-2", receipt),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("fails closed when any immutable current run fact no longer matches the receipt", async () => {
    const { input, receipt, row } = fixture();
    const mismatches = [
      { ...row, workspaceId: "workspace-2" },
      { ...row, projectId: "project-2" },
      { ...row, pluginId: "import.csv" },
      { ...row, sourceRef: "other-source" },
      { ...row, sourceConnectionId: "source-2" },
      { ...row, createdAt: new Date("2026-12-19T08:30:00.001Z") },
    ];

    for (const mismatch of mismatches) {
      mocks.loadRun.mockResolvedValue(mismatch);
      await expectUnavailable(
        revalidateCreateEngineRunReplay(context(input), "source-1", receipt),
      );
    }
  });

  it("fails closed when the current run row is missing", async () => {
    const { input, receipt } = fixture();
    mocks.loadRun.mockResolvedValue(null);
    await expectUnavailable(
      revalidateCreateEngineRunReplay(context(input), "source-1", receipt),
    );
  });

  it("rejects a receipt whose initial creation state was rewritten", async () => {
    const { input, receipt } = fixture();
    const rewritten = [
      { ...receipt, state: "running" },
      { ...receipt, phase: "discovered" },
      { ...receipt, version: 2 },
      { ...receipt, stats: { created: 1 } },
      { ...receipt, job: { status: "completed" } },
      { ...receipt, dryRun: { digest: "0".repeat(64) } },
      {
        ...receipt,
        approval: { ...receipt.approval, approved: true },
      },
      { ...receipt, extra: true },
    ];

    for (const body of rewritten) {
      await expectUnavailable(
        revalidateCreateEngineRunReplay(context(input), "source-1", body),
      );
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("loads the current run through a shared row lock", async () => {
    const repository = await vi.importActual<
      typeof import("../../../../apps/api/src/imports/engine/run-replay.repository")
    >("../../../../apps/api/src/imports/engine/run-replay.repository");
    const { row } = fixture();
    const limit = vi.fn(async () => [row]);
    const forShare = vi.fn(() => ({ limit }));
    const where = vi.fn(() => ({ for: forShare }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn((_selection: Record<string, unknown>) => ({ from }));

    await expect(
      repository.loadEngineRunCreateReplayRun(
        { select } as never,
        "run-1",
        "workspace-1",
      ),
    ).resolves.toEqual(row);
    expect(Object.keys(select.mock.calls[0]?.[0] ?? {})).toEqual([
      "id",
      "workspaceId",
      "projectId",
      "pluginId",
      "sourceRef",
      "sourceConnectionId",
      "createdAt",
    ]);
    expect(forShare).toHaveBeenCalledExactlyOnceWith("share");
    expect(limit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
