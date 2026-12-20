import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  loadRow: vi.fn(),
  loadTask: vi.fn(),
  lockProjects: vi.fn(),
  reachFor: vi.fn(),
  reaches: vi.fn(),
  can: vi.fn(),
  order: [] as string[],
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

function fixture(ids?: { source: string; target: string }) {
  const sourceId = ids?.source ?? "task-1";
  const targetId = ids?.target ?? "task-2";
  const input = {
    sourceTaskId: sourceId,
    targetTaskId: targetId,
    relationType: "related",
  };
  const receipt = {
    id: "relation-1",
    sourceTaskId: sourceId,
    targetTaskId: targetId,
    relationType: "related",
    createdAt: createdAt.toISOString(),
  };
  const row = {
    id: "relation-1",
    sourceTaskId: sourceId,
    targetTaskId: targetId,
    relationType: "related",
    createdAt,
  };
  const source = {
    id: sourceId,
    projectId: "project-1",
    workspaceId: "workspace-1",
  };
  const target = {
    id: targetId,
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
    reachFor: mocks.reachFor as never,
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
  mocks.order.length = 0;
  mocks.transaction.mockImplementation(
    async (callback: (tx: typeof mocks.tx) => Promise<unknown>) =>
      callback(mocks.tx),
  );
  mocks.lockProjects.mockImplementation(async () => {
    mocks.order.push("lockProjects");
    return [];
  });
  mocks.reaches.mockImplementation(async () => {
    mocks.order.push("reaches");
    return true;
  });
  mocks.can.mockImplementation(async () => {
    mocks.order.push("can");
    return true;
  });
  mocks.reachFor.mockImplementation(async () => {
    mocks.order.push("reachFor");
    return { reaches: mocks.reaches, can: mocks.can };
  });
  const { row, source, target } = fixture();
  mocks.loadRow.mockImplementation(async () => {
    mocks.order.push("loadRow");
    return row;
  });
  mocks.loadTask.mockImplementation(
    async (_tx: unknown, _identity: unknown, taskId: string) => {
      mocks.order.push(`loadTask:${taskId}`);
      return taskId === "task-1" ? source : target;
    },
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
    expect(mocks.can).toHaveBeenCalledWith(
      "work_item:update",
      expect.objectContaining({ id: "task-1" }),
    );
    expect(mocks.reaches).toHaveBeenCalledTimes(2);
    expect(mocks.reaches).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: "task-1" }),
    );
    expect(mocks.reaches).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: "task-2" }),
    );
    expect(mocks.can).toHaveBeenCalledWith(
      "work_item:update",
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

  it("locks both tasks in sorted id order rather than request order", async () => {
    const { input, receipt, row, source, target } = fixture({
      source: "task-2",
      target: "task-1",
    });
    mocks.loadRow.mockResolvedValue(row);
    mocks.loadTask.mockImplementation(
      async (_tx: unknown, _identity: unknown, taskId: string) => {
        mocks.order.push(`loadTask:${taskId}`);
        if (taskId === "task-2") return source;
        if (taskId === "task-1") return target;
        return null;
      },
    );
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).resolves.toBeUndefined();

    const loads = mocks.order.filter((entry) => entry.startsWith("loadTask:"));
    expect(loads).toEqual(["loadTask:task-1", "loadTask:task-2"]);
    expect(mocks.loadTask).toHaveBeenNthCalledWith(
      1,
      mocks.tx,
      identity,
      "task-1",
      "workspace-1",
    );
    expect(mocks.loadTask).toHaveBeenNthCalledWith(
      2,
      mocks.tx,
      identity,
      "task-2",
      "workspace-1",
    );
  });

  it("locks the relation row only after the endpoint tasks and projects", async () => {
    const { input, receipt } = fixture();
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).resolves.toBeUndefined();

    const taskLoads = mocks.order
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.startsWith("loadTask:"));
    const projectsAt = mocks.order.indexOf("lockProjects");
    const rowAt = mocks.order.indexOf("loadRow");
    expect(taskLoads).toHaveLength(2);
    expect(projectsAt).toBeGreaterThan(taskLoads[1]?.index ?? -1);
    expect(rowAt).toBeGreaterThan(projectsAt);
  });

  it("resolves reach and capability through the transaction's own executor", async () => {
    const { input, receipt } = fixture();
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).resolves.toBeUndefined();

    expect(mocks.reachFor).toHaveBeenCalledExactlyOnceWith(mocks.tx);
  });

  it("refuses a receipt if the refreshed reach no longer includes its source", async () => {
    const { input, receipt } = fixture();
    mocks.reaches.mockResolvedValueOnce(false);
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).rejects.toMatchObject({ status: 404, message: "Source task not found" });
    expect(mocks.can).not.toHaveBeenCalled();
  });

  it("rechecks source update authority inside the transaction and refuses its loss", async () => {
    const { input, receipt } = fixture();
    mocks.can.mockImplementation(
      async (_capability: unknown, row: { id: string }) => row.id !== "task-1",
    );
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).rejects.toMatchObject({
      status: 403,
      message: "Insufficient permissions",
    });
    expect(mocks.reachFor).toHaveBeenCalledExactlyOnceWith(mocks.tx);
    expect(mocks.tx.insert).not.toHaveBeenCalled();
  });

  it("keeps a target authority loss as a denial instead of serving the parked receipt", async () => {
    const { input, receipt } = fixture();
    mocks.reaches.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).rejects.toMatchObject({ status: 404, message: "Target task not found" });
    expect(mocks.tx.insert).not.toHaveBeenCalled();
  });

  it("keeps a target capability loss as the same target denial", async () => {
    const { input, receipt } = fixture();
    mocks.can.mockImplementation(
      async (_capability: unknown, row: { id: string }) => row.id !== "task-2",
    );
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
  });

  it("answers the source denial before the target denial when both are missing", async () => {
    const { input, receipt } = fixture();
    mocks.loadTask.mockResolvedValue(null);
    await expect(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    ).rejects.toMatchObject({ status: 404, message: "Source task not found" });
    expect(mocks.reachFor).not.toHaveBeenCalled();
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
    expect(mocks.reaches).not.toHaveBeenCalled();
  });

  it("fails closed when the current relation row is missing", async () => {
    const { input, receipt } = fixture();
    mocks.loadRow.mockResolvedValue(null);
    await expectUnavailable(
      revalidateCreateTaskRelationReplay(context(input), receipt, deps()),
    );
    expect(mocks.tx.insert).not.toHaveBeenCalled();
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
