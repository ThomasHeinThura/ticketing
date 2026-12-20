import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  loadRow: vi.fn(),
  loadTask: vi.fn(),
  lockProjects: vi.fn(),
  canReachTarget: vi.fn(),
  tx: {
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("../../../apps/api/src/database", async (original) => {
  const actual =
    await original<typeof import("../../../apps/api/src/database")>();
  return {
    ...actual,
    default: { transaction: mocks.transaction },
  };
});
vi.mock("../../../apps/api/src/task-relation/replay.repository", () => ({
  loadTaskRelationReplayRow: mocks.loadRow,
  loadTaskRelationReplayTask: mocks.loadTask,
}));
vi.mock("../../../apps/api/src/task-relation/repository", () => ({
  lockProjectsAndAssertLive: mocks.lockProjects,
}));

import { revalidateCreateTaskRelationReplay } from "../../../apps/api/src/task-relation/replay";

const createdAt = new Date("2026-12-19T08:30:00.000Z");
const identity = { kind: "person" } as never;

function fixture() {
  const input = {
    sourceTaskId: "task-1",
    targetTaskId: "task-2",
    relationType: "related",
  };
  const receipt = {
    id: "relation-1",
    sourceTaskId: "task-1",
    targetTaskId: "task-2",
    relationType: "related",
    createdAt: createdAt.toISOString(),
  };
  const row = {
    id: "relation-1",
    sourceTaskId: "task-1",
    targetTaskId: "task-2",
    relationType: "related",
    createdAt,
  };
  const source = {
    id: "task-1",
    projectId: "project-1",
    workspaceId: "workspace-1",
  };
  const target = {
    id: "task-2",
    projectId: "project-1",
    workspaceId: "workspace-1",
  };
  return { input, receipt, row, source, target };
}

function context(body: unknown): Context {
  return {
    req: { json: async () => body },
  } as unknown as Context;
}

function deps() {
  return {
    identity,
    workspaceId: "workspace-1",
    canReachTarget: mocks.canReachTarget as never,
  };
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "task_relation_replay_result_unavailable",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(
    async (callback: (tx: typeof mocks.tx) => Promise<unknown>) =>
      callback(mocks.tx),
  );
  mocks.lockProjects.mockResolvedValue([]);
  mocks.canReachTarget.mockResolvedValue(true);
  const { row, source, target } = fixture();
  mocks.loadRow.mockResolvedValue(row);
  mocks.loadTask.mockImplementation(
    async (_tx: unknown, _identity: unknown, taskId: string) =>
      taskId === "task-1" ? source : target,
  );
});

describe("create task relation replay authority", () => {
  it("re-proves both endpoints and preserves a valid authorized receipt", async () => {
    const { input, receipt } = fixture();
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).resolves.toBeUndefined();

    expect(mocks.loadRow).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      "relation-1",
    );
    expect(mocks.loadTask).toHaveBeenCalledTimes(2);
    expect(mocks.canReachTarget).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "task-2" }),
    );
    expect(mocks.lockProjects).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      identity,
      ["project-1", "project-1"],
    );
    expect(mocks.tx.insert).not.toHaveBeenCalled();
    expect(mocks.tx.update).not.toHaveBeenCalled();
    expect(mocks.tx.delete).not.toHaveBeenCalled();
  });

  it("keeps a target authority loss as a denial instead of serving the parked receipt", async () => {
    const { input, receipt } = fixture();
    mocks.canReachTarget.mockResolvedValue(false);
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).rejects.toMatchObject({ status: 404, message: "Target task not found" });
    expect(mocks.tx.insert).not.toHaveBeenCalled();
  });

  it("denies as not found when either endpoint is no longer reachable in the workspace", async () => {
    const { input, receipt } = fixture();
    mocks.loadTask.mockImplementation(
      async (_tx: unknown, _identity: unknown, taskId: string) =>
        taskId === "task-1" ? null : fixture().target,
    );
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).rejects.toMatchObject({ status: 404, message: "Source task not found" });
    mocks.loadTask.mockImplementation(
      async (_tx: unknown, _identity: unknown, taskId: string) =>
        taskId === "task-1" ? fixture().source : null,
    );
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).rejects.toMatchObject({ status: 404, message: "Target task not found" });
    expect(mocks.canReachTarget).not.toHaveBeenCalled();
  });

  it("fails closed when the parked response is not a receipt object", async () => {
    const { input } = fixture();
    await expectUnavailable(
      revalidateCreateTaskRelationReplay(context(input), undefined, deps()),
    );
    await expectUnavailable(
      revalidateCreateTaskRelationReplay(context(input), "not json", deps()),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("fails closed before any transaction when the replayed request facts no longer match", async () => {
    const { input, receipt } = fixture();
    const mismatches = [
      { ...input, sourceTaskId: "task-9" },
      { ...input, targetTaskId: "task-9" },
      { ...input, relationType: "blocks" },
    ];
    for (const mismatch of mismatches) {
      await expectUnavailable(
        revalidateCreateTaskRelationReplay(context(mismatch), receipt, deps()),
      );
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("fails closed when any immutable current relation fact no longer matches the receipt", async () => {
    const { input, receipt, row } = fixture();
    const mismatches = [
      { ...row, sourceTaskId: "task-3" },
      { ...row, targetTaskId: "task-3" },
      { ...row, relationType: "blocks" },
      { ...row, createdAt: new Date("2026-12-19T08:30:00.001Z") },
    ];
    for (const mismatch of mismatches) {
      mocks.loadRow.mockResolvedValue(mismatch);
      await expectUnavailable(
        revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
      );
    }
    expect(mocks.canReachTarget).not.toHaveBeenCalled();
  });

  it("fails closed when the current relation row is missing", async () => {
    const { input, receipt } = fixture();
    mocks.loadRow.mockResolvedValue(null);
    await expectUnavailable(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    );
    expect(mocks.canReachTarget).not.toHaveBeenCalled();
  });

  it("rejects receipts with extra keys or rewritten shapes", async () => {
    const { input, receipt } = fixture();
    const rewritten = [
      { ...receipt, relationType: "blocks" },
      { ...receipt, extra: true },
      { ...receipt, id: "" },
      { ...receipt, createdAt: "not-a-date" },
    ];
    for (const body of rewritten) {
      await expectUnavailable(
        revalidateCreateTaskRelationReplay(context(input), body, deps()),
      );
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("loads the current relation through a shared row lock", async () => {
    const repository = await vi.importActual<
      typeof import("../../../apps/api/src/task-relation/replay.repository")
    >("../../../apps/api/src/task-relation/replay.repository");
    const { row } = fixture();
    const limit = vi.fn(async () => [row]);
    const forShare = vi.fn(() => ({ limit }));
    const where = vi.fn(() => ({ for: forShare }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn((_selection: Record<string, unknown>) => ({ from }));

    await expect(
      repository.loadTaskRelationReplayRow({ select } as never, "relation-1"),
    ).resolves.toEqual(row);
    expect(Object.keys(select.mock.calls[0]?.[0] ?? {})).toEqual([
      "id",
      "sourceTaskId",
      "targetTaskId",
      "relationType",
      "createdAt",
    ]);
    expect(forShare).toHaveBeenCalledExactlyOnceWith("share");
    expect(limit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
