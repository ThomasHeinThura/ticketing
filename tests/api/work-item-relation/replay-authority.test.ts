import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  loadRow: vi.fn(),
  loadEndpoints: vi.fn(),
  findEndpoint: vi.fn(),
  assertProjectStillLive: vi.fn(),
  accessFor: vi.fn(),
  authorize: vi.fn(),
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
vi.mock("../../../apps/api/src/work-item-relation/replay.repository", () => ({
  loadRelationReplayRow: mocks.loadRow,
  loadRelationReplayEndpoints: mocks.loadEndpoints,
}));
vi.mock("../../../apps/api/src/work-item/repository", () => ({
  lockWorkItemProjectsShare: vi.fn(async () => new Set(["project-1"])),
}));
vi.mock("../../../apps/api/src/work-item-relation/repository", () => ({
  findEndpoint: mocks.findEndpoint,
}));
vi.mock(
  "../../../apps/api/src/work-item/assert-work-item-live",
  async (original) => ({
    ...(await original<
      typeof import("../../../apps/api/src/work-item/assert-work-item-live")
    >()),
    assertProjectStillLive: mocks.assertProjectStillLive,
  }),
);

import { revalidateCreateWorkItemRelationReplay } from "../../../apps/api/src/work-item-relation/replay";

const createdAt = new Date("2026-12-19T08:30:00.000Z");

function fixture() {
  const input = { targetKey: "PROJ-2", type: "relates" };
  const receipt = {
    id: "relation-1",
    sourceId: "item-1",
    targetId: "item-2",
    type: "relates",
    createdAt: createdAt.toISOString(),
    updatedAt: createdAt.toISOString(),
  };
  const row = {
    id: "relation-1",
    sourceId: "item-1",
    targetId: "item-2",
    type: "relates",
    createdAt,
  };
  const endpoints = [
    {
      id: "item-1",
      key: "PROJ-1",
      projectId: "project-1",
      workspaceId: "workspace-1",
      deletedAt: null,
      archivedAt: null,
    },
    {
      id: "item-2",
      key: "PROJ-2",
      projectId: "project-1",
      workspaceId: "workspace-1",
      deletedAt: null,
      archivedAt: null,
    },
  ];
  return { input, receipt, row, endpoints };
}

function context(body: unknown): Context {
  return {
    req: { json: async () => body },
    get: (name: string) => (name === "workspaceId" ? "workspace-1" : undefined),
  } as unknown as Context;
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "relation_replay_result_unavailable",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  mocks.transaction.mockImplementation(
    async (callback: (tx: typeof mocks.tx) => Promise<unknown>) =>
      callback(mocks.tx),
  );
  mocks.assertProjectStillLive.mockImplementation(async () => {
    mocks.order.push("assertProjectStillLive");
  });
  mocks.authorize.mockImplementation(async () => {
    mocks.order.push("authorize");
  });
  mocks.accessFor.mockImplementation(async () => {
    mocks.order.push("accessFor");
    return { authorize: mocks.authorize };
  });
  const { row, endpoints } = fixture();
  mocks.loadRow.mockImplementation(async () => {
    mocks.order.push("loadRow");
    return row;
  });
  mocks.loadEndpoints.mockImplementation(async () => {
    mocks.order.push("loadEndpoints");
    return endpoints;
  });
  mocks.findEndpoint.mockImplementation(
    async (key: string, workspaceId: string) => {
      mocks.order.push("findEndpoint");
      const endpoint = endpoints.find(
        (candidate) =>
          candidate.key === key && candidate.workspaceId === workspaceId,
      );
      return endpoint ?? undefined;
    },
  );
});

describe("create work item relation replay authority", () => {
  it("re-proves both endpoints and preserves a valid authorized receipt", async () => {
    const { input, receipt } = fixture();
    await expect(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        receipt,
        mocks.accessFor,
      ),
    ).resolves.toBeUndefined();

    expect(mocks.loadRow).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      "relation-1",
    );
    expect(mocks.loadEndpoints).toHaveBeenCalledExactlyOnceWith(mocks.tx, [
      "item-1",
      "item-2",
    ]);
    expect(mocks.assertProjectStillLive).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      "project-1",
    );
    expect(mocks.authorize).toHaveBeenCalledTimes(2);
    expect(mocks.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ id: "item-1" }),
    );
    expect(mocks.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ id: "item-2" }),
    );
    expect(mocks.tx.insert).not.toHaveBeenCalled();
    expect(mocks.tx.update).not.toHaveBeenCalled();
    expect(mocks.tx.delete).not.toHaveBeenCalled();
  });

  it("locks endpoints and projects before the relation row, in the approved removal order", async () => {
    const { input, receipt } = fixture();
    await expect(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        receipt,
        mocks.accessFor,
      ),
    ).resolves.toBeUndefined();

    const endpointsAt = mocks.order.indexOf("loadEndpoints");
    const projectsAt = mocks.order.indexOf("assertProjectStillLive");
    const rowAt = mocks.order.indexOf("loadRow");
    expect(endpointsAt).toBeGreaterThanOrEqual(0);
    expect(projectsAt).toBeGreaterThan(endpointsAt);
    expect(rowAt).toBeGreaterThan(projectsAt);
    expect(mocks.order.indexOf("authorize")).toBeGreaterThan(rowAt);
  });

  it("resolves endpoint authorization through the transaction's own executor", async () => {
    const { input, receipt } = fixture();
    await expect(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        receipt,
        mocks.accessFor,
      ),
    ).resolves.toBeUndefined();

    expect(mocks.accessFor).toHaveBeenCalledExactlyOnceWith(mocks.tx);
  });

  it("keeps an endpoint authority loss as a denial instead of serving the parked receipt", async () => {
    const { input, receipt } = fixture();
    mocks.authorize
      .mockImplementationOnce(async () => {
        mocks.order.push("authorize");
      })
      .mockRejectedValueOnce(
        new HTTPException(403, { message: "Insufficient permissions" }),
      );
    await expect(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        receipt,
        mocks.accessFor,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.tx.insert).not.toHaveBeenCalled();
  });

  it("fails closed when the parked response is not a receipt object", async () => {
    const { input } = fixture();
    await expectUnavailable(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        undefined,
        mocks.accessFor,
      ),
    );
    await expectUnavailable(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        "not json",
        mocks.accessFor,
      ),
    );
    // The requested endpoints are locked and judged live before the malformed
    // receipt is rejected, so the endpoint lock/read order matches a fresh write.
    expect(mocks.loadEndpoints).toHaveBeenCalledTimes(2);
    expect(mocks.loadRow).not.toHaveBeenCalled();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it("fails closed before any authorization when the relation type no longer matches", async () => {
    const { input, receipt } = fixture();
    await expectUnavailable(
      revalidateCreateWorkItemRelationReplay(
        context({ ...input, type: "blocks" }),
        "PROJ-1",
        receipt,
        mocks.accessFor,
      ),
    );
    expect(mocks.loadEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.loadRow).not.toHaveBeenCalled();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it("returns the ordinary 404 when a requested endpoint key is missing, before receipt consistency", async () => {
    const { input } = fixture();
    // Target-first precedence: a missing or purged request target keeps the
    // fresh write's 404 even when the parked receipt is malformed, and the
    // receipt is never examined.
    for (const malformed of [undefined, "not json", { broken: true }]) {
      await expect(
        revalidateCreateWorkItemRelationReplay(
          context({ ...input, targetKey: "PROJ-9" }),
          "PROJ-1",
          malformed,
          mocks.accessFor,
        ),
      ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
      await expect(
        revalidateCreateWorkItemRelationReplay(
          context(input),
          "PROJ-9",
          malformed,
          mocks.accessFor,
        ),
      ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
    }
    expect(mocks.loadEndpoints).not.toHaveBeenCalled();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it("returns 409 for a malformed receipt when the requested endpoints are live", async () => {
    const { input } = fixture();
    for (const malformed of [
      undefined,
      "not json",
      { broken: true },
      { ...fixture().receipt, extra: true },
    ]) {
      await expectUnavailable(
        revalidateCreateWorkItemRelationReplay(
          context(input),
          "PROJ-1",
          malformed,
          mocks.accessFor,
        ),
      );
    }
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it("fails closed without authorizing when a key no longer binds to the receipt", async () => {
    const { input, receipt } = fixture();
    // Both keys still resolve to live endpoints, but the receipt's direction no
    // longer binds to them (for example after a rekey): the receipt cannot be
    // confirmed and fails closed before any authorization passes.
    mocks.findEndpoint.mockImplementation(
      async (key: string, workspaceId: string) => {
        if (workspaceId !== "workspace-1") return undefined;
        if (key === "PROJ-1") return { id: "item-1", key: "PROJ-1" };
        if (key === "PROJ-2") return { id: "item-2", key: "PROJ-2" };
        return undefined;
      },
    );
    mocks.loadEndpoints.mockResolvedValue([
      {
        id: "item-1",
        key: "PROJ-1",
        projectId: "project-1",
        workspaceId: "workspace-1",
        deletedAt: null,
        archivedAt: null,
      },
      {
        id: "item-2",
        key: "PROJ-3",
        projectId: "project-1",
        workspaceId: "workspace-1",
        deletedAt: null,
        archivedAt: null,
      },
    ]);
    await expectUnavailable(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        receipt,
        mocks.accessFor,
      ),
    );
    expect(mocks.authorize).not.toHaveBeenCalled();
    expect(mocks.tx.insert).not.toHaveBeenCalled();
    expect(mocks.tx.update).not.toHaveBeenCalled();
    expect(mocks.tx.delete).not.toHaveBeenCalled();
  });

  it("fails closed when any immutable current relation fact no longer matches the receipt", async () => {
    const { input, receipt, row } = fixture();
    const mismatches = [
      { ...row, sourceId: "item-3" },
      { ...row, targetId: "item-3" },
      { ...row, type: "blocks" },
      { ...row, createdAt: new Date("2026-12-19T08:30:00.001Z") },
    ];
    for (const mismatch of mismatches) {
      mocks.loadRow.mockResolvedValue(mismatch);
      await expectUnavailable(
        revalidateCreateWorkItemRelationReplay(
          context(input),
          "PROJ-1",
          receipt,
          mocks.accessFor,
        ),
      );
    }
  });

  it("fails closed when the current relation row is missing and returns 404 for a missing endpoint", async () => {
    const { input, receipt, endpoints } = fixture();
    mocks.loadRow.mockResolvedValue(null);
    await expectUnavailable(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        receipt,
        mocks.accessFor,
      ),
    );
    mocks.loadRow.mockImplementation(async () => {
      mocks.order.push("loadRow");
      return fixture().row;
    });
    mocks.loadEndpoints.mockResolvedValue([endpoints[0]]);
    await expect(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        receipt,
        mocks.accessFor,
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it("accepts a relates receipt persisted in the reverse direction", async () => {
    const { input, receipt, row } = fixture();
    mocks.loadRow.mockResolvedValue({
      ...row,
      sourceId: "item-2",
      targetId: "item-1",
    });
    await expect(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        { ...receipt, sourceId: "item-2", targetId: "item-1" },
        mocks.accessFor,
      ),
    ).resolves.toBeUndefined();
    expect(mocks.authorize).toHaveBeenCalledTimes(2);
  });

  it("refuses a reverse-directed receipt for a directed type", async () => {
    const { input, receipt, row } = fixture();
    const directed = {
      input: { ...input, type: "blocks" },
      receipt: { ...receipt, type: "blocks" },
    };
    mocks.loadRow.mockResolvedValue({
      ...row,
      type: "blocks",
      sourceId: "item-2",
      targetId: "item-1",
    });
    await expectUnavailable(
      revalidateCreateWorkItemRelationReplay(
        context(directed.input),
        "PROJ-1",
        { ...directed.receipt, sourceId: "item-2", targetId: "item-1" },
        mocks.accessFor,
      ),
    );
  });

  it("refuses the receipt when an endpoint is archived, deleted or leaves the workspace", async () => {
    const { input, receipt, endpoints } = fixture();
    const poisoned = [
      { ...endpoints[1], archivedAt: new Date() },
      { ...endpoints[1], deletedAt: new Date() },
      { ...endpoints[1], workspaceId: "workspace-2" },
    ];
    for (const endpoint of poisoned) {
      mocks.loadEndpoints.mockResolvedValue([endpoints[0], endpoint]);
      await expect(
        revalidateCreateWorkItemRelationReplay(
          context(input),
          "PROJ-1",
          receipt,
          mocks.accessFor,
        ),
      ).rejects.toMatchObject({ status: 404 });
    }
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it("returns the project liveness 404 before rejecting a malformed receipt", async () => {
    const { input } = fixture();
    mocks.assertProjectStillLive.mockRejectedValue(
      new HTTPException(404, { message: "Work item not found" }),
    );
    await expect(
      revalidateCreateWorkItemRelationReplay(
        context(input),
        "PROJ-1",
        { broken: true },
        mocks.accessFor,
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
    expect(mocks.loadEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.assertProjectStillLive).toHaveBeenCalledTimes(1);
    expect(mocks.loadRow).not.toHaveBeenCalled();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it.each([
    ["soft-deleted", { deletedAt: new Date() }],
    ["archived", { archivedAt: new Date() }],
  ])(
    "returns 404 for a %s requested endpoint before rejecting a malformed receipt",
    async (_label, poison) => {
      const { input, endpoints } = fixture();
      mocks.loadEndpoints.mockResolvedValue([
        endpoints[0],
        { ...endpoints[1], ...poison },
      ]);
      await expect(
        revalidateCreateWorkItemRelationReplay(
          context(input),
          "PROJ-1",
          { broken: true },
          mocks.accessFor,
        ),
      ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
      expect(mocks.loadEndpoints).toHaveBeenCalledTimes(1);
      expect(mocks.assertProjectStillLive).not.toHaveBeenCalled();
      expect(mocks.loadRow).not.toHaveBeenCalled();
      expect(mocks.authorize).not.toHaveBeenCalled();
    },
  );

  it("rejects receipts with extra keys or rewritten shapes", async () => {
    const { input, receipt } = fixture();
    const rewritten = [
      { ...receipt, type: "blocks" },
      { ...receipt, extra: true },
      { ...receipt, id: "" },
      { ...receipt, createdAt: "not-a-date" },
    ];
    for (const body of rewritten) {
      await expectUnavailable(
        revalidateCreateWorkItemRelationReplay(
          context(input),
          "PROJ-1",
          body,
          mocks.accessFor,
        ),
      );
    }
    expect(mocks.loadEndpoints).toHaveBeenCalledTimes(4);
    expect(mocks.loadRow).not.toHaveBeenCalled();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it("loads the current relation and endpoints through shared row locks", async () => {
    const repository = await vi.importActual<
      typeof import("../../../apps/api/src/work-item-relation/replay.repository")
    >("../../../apps/api/src/work-item-relation/replay.repository");
    const { row } = fixture();
    const limit = vi.fn(async () => [row]);
    const forShare = vi.fn(() => ({ limit }));
    const where = vi.fn(() => ({ for: forShare }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn((_selection: Record<string, unknown>) => ({ from }));

    await expect(
      repository.loadRelationReplayRow({ select } as never, "relation-1"),
    ).resolves.toEqual(row);
    expect(Object.keys(select.mock.calls[0]?.[0] ?? {})).toEqual([
      "id",
      "sourceId",
      "targetId",
      "type",
      "createdAt",
    ]);
    expect(forShare).toHaveBeenCalledExactlyOnceWith("share");
    expect(limit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
