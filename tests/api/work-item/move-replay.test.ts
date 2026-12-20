import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadMoveEvidence: vi.fn(),
  loadLegacyEvidence: vi.fn(),
  authoriseSource: vi.fn(),
  authoriseTarget: vi.fn(),
}));

vi.mock("../../../apps/api/src/work-item/move-replay.repository", () => ({
  loadMoveReplayEvidence: mocks.loadMoveEvidence,
}));
vi.mock("../../../apps/api/src/task/move-replay.repository", () => ({
  loadLegacyMoveEvidence: mocks.loadLegacyEvidence,
}));
vi.mock("../../../apps/api/src/work-item/move-authorisation", () => ({
  authoriseMoveSourceOnReplay: mocks.authoriseSource,
  authoriseMoveTarget: mocks.authoriseTarget,
}));

import { revalidateLegacyMoveReplay } from "../../../apps/api/src/task/move-replay";
import {
  bindMoveReplayEvidence,
  revalidateMoveWorkItemReplay,
  validateMoveReplayEnvelope,
} from "../../../apps/api/src/work-item/move-replay";
import {
  corruptingIdempotencyStore,
  createParkedReplayHarness,
  keyedReplayRequest,
} from "../helpers/parked-replay";

const workspaceId = "workspace-1";
const targetProjectId = "project-target";
const sourceProjectId = "project-source";
const moveBody = { targetProjectId, moveChildren: false };
const legacyBody = { destinationProjectId: targetProjectId };

function receipt() {
  return {
    item: {
      id: "wi-1",
      projectId: targetProjectId,
      workspaceId,
      typeId: "type-1",
      number: 7,
      key: "TGT-7",
      title: "Moved item",
      description: null,
      stateId: "state-1",
      priority: null,
      assigneeId: null,
      requesterId: null,
      parentId: null,
      serviceId: null,
      cycleId: null,
      moduleId: null,
      estimatePointId: null,
      slaStartedAt: null,
      slaPolicyVersionId: null,
      firstResponseAt: null,
      resolvedAt: null,
      position: "1",
      customerVisibility: "private",
      startDate: null,
      dueDate: null,
      archivedAt: null,
      deletedAt: null,
      version: 2,
      createdAt: "2026-12-19T08:30:00.000Z",
      updatedAt: "2026-12-19T08:31:00.000Z",
    },
    moved: [{ id: "wi-1", fromKey: "SRC-3", toKey: "TGT-7" }],
    detachedChildKeys: ["SRC-4"],
    droppedLabelCount: 0,
  };
}

function moveEvidence() {
  return {
    aliases: [{ oldKey: "SRC-3", workItemId: "wi-1" }],
    activities: [
      {
        workItemId: "wi-1",
        oldValue: { projectId: sourceProjectId, key: "SRC-3" },
        newValue: { projectId: targetProjectId, key: "TGT-7" },
        payload: { moveChildren: false },
      },
    ],
  };
}

function legacyReceipt() {
  return {
    task: {
      id: "task-1",
      projectId: targetProjectId,
      position: 1,
      number: 3,
      userId: null,
      title: "Legacy task",
      description: null,
      status: "in-progress",
      columnId: null,
      priority: "medium",
      startDate: null,
      dueDate: null,
      createdAt: "2026-12-19T08:30:00.000Z",
      updatedAt: "2026-12-19T08:31:00.000Z",
      version: 2,
    },
    sourceProjectId,
    destinationProjectId: targetProjectId,
  };
}

function legacyEvidence() {
  return {
    taskCreatedAt: new Date("2026-12-19T08:30:00.000Z"),
    moveEvents: [
      {
        eventData: {
          fromProjectId: sourceProjectId,
          toProjectId: targetProjectId,
          oldStatus: "to-do",
          newStatus: "in-progress",
        },
      },
    ],
  };
}

function context(input: {
  body: unknown;
  params: Record<string, string>;
}): Context {
  return {
    req: {
      json: async () => input.body,
      param: (key: string) => input.params[key],
    },
    get: (key: string) =>
      key === "workspaceId" || key === "userId"
        ? { workspaceId, userId: "user-1" }[key]
        : undefined,
  } as unknown as Context;
}

async function expectMoveUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "work_item_move_replay_result_unavailable",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadMoveEvidence.mockResolvedValue(moveEvidence());
  mocks.loadLegacyEvidence.mockResolvedValue(legacyEvidence());
  mocks.authoriseSource.mockResolvedValue({
    id: sourceProjectId,
    workspaceId,
    organisationId: null,
  });
  mocks.authoriseTarget.mockResolvedValue({
    id: targetProjectId,
    workspaceId,
    organisationId: null,
  });
});

describe("work-item move replay evidence and live authority", () => {
  it("validates immutable move evidence and rechecks source and destination authority", async () => {
    await expect(
      revalidateMoveWorkItemReplay(
        context({ body: moveBody, params: { key: "SRC-3" } }),
        receipt(),
      ),
    ).resolves.toBeUndefined();

    expect(mocks.loadMoveEvidence).toHaveBeenCalledExactlyOnceWith(
      workspaceId,
      expect.objectContaining({ moved: receipt().moved }),
    );
    expect(mocks.authoriseSource).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "user-1",
      workspaceId,
      sourceProjectId,
    );
    expect(mocks.authoriseTarget).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "user-1",
      workspaceId,
      targetProjectId,
    );
  });

  it("keeps destination reach removal as a denial", async () => {
    mocks.authoriseTarget.mockRejectedValue(
      new HTTPException(404, { message: "Target project not found" }),
    );
    await expect(
      revalidateMoveWorkItemReplay(
        context({ body: moveBody, params: { key: "SRC-3" } }),
        receipt(),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("keeps source capability removal as a denial", async () => {
    mocks.authoriseSource.mockRejectedValue(
      new HTTPException(403, { message: "Insufficient permissions" }),
    );
    await expect(
      revalidateMoveWorkItemReplay(
        context({ body: moveBody, params: { key: "SRC-3" } }),
        receipt(),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.authoriseTarget).not.toHaveBeenCalled();
  });

  it("fails closed for malformed or request-mismatched receipts", async () => {
    const base = receipt();
    const candidates = [
      undefined,
      "not json",
      { ...base, extra: true },
      {
        ...base,
        item: { ...base.item, projectId: "project-other" },
      },
      {
        ...base,
        moved: [{ id: "wi-1", fromKey: "OTHER-3", toKey: "TGT-7" }],
      },
      {
        ...base,
        item: { ...base.item, key: "TGT-8" },
      },
    ];
    for (const candidate of candidates) {
      await expectMoveUnavailable(
        revalidateMoveWorkItemReplay(
          context({ body: moveBody, params: { key: "SRC-3" } }),
          candidate,
        ),
      );
    }
    expect(mocks.loadMoveEvidence).not.toHaveBeenCalled();
  });

  it("fails closed when alias or journal evidence no longer binds the move", async () => {
    const evidence = moveEvidence();
    const mismatches = [
      { aliases: [], activities: evidence.activities },
      { aliases: evidence.aliases, activities: [] },
      {
        aliases: [{ oldKey: "SRC-3", workItemId: "wi-2" }],
        activities: evidence.activities,
      },
      {
        aliases: evidence.aliases,
        activities: [
          {
            ...evidence.activities[0],
            payload: { moveChildren: true },
          },
        ],
      },
      {
        aliases: evidence.aliases,
        activities: [
          {
            ...evidence.activities[0],
            newValue: { projectId: "project-other", key: "TGT-7" },
          },
        ],
      },
    ];
    for (const mismatch of mismatches) {
      mocks.loadMoveEvidence.mockResolvedValueOnce(mismatch);
      await expectMoveUnavailable(
        revalidateMoveWorkItemReplay(
          context({ body: moveBody, params: { key: "SRC-3" } }),
          receipt(),
        ),
      );
    }
  });

  it("pure envelope and evidence binding reject duplicate or inconsistent rows", () => {
    const base = receipt();
    expect(
      validateMoveReplayEnvelope({
        receipt: base,
        key: "SRC-3",
        targetProjectId,
        moveChildren: false,
        workspaceId,
      }),
    ).toBeDefined();
    expect(
      validateMoveReplayEnvelope({
        receipt: {
          ...base,
          moved: [...base.moved, ...base.moved],
        },
        key: "SRC-3",
        targetProjectId,
        moveChildren: false,
        workspaceId,
      }),
    ).toBeUndefined();
    expect(
      bindMoveReplayEvidence({
        receipt: base as never,
        targetProjectId,
        moveChildren: false,
        evidence: moveEvidence(),
      }),
    ).toEqual({ sourceProjectId });
  });
});

describe("legacy task move replay evidence and live authority", () => {
  it("validates the legacy move journal and rechecks both endpoint projects", async () => {
    await expect(
      revalidateLegacyMoveReplay(
        context({ body: legacyBody, params: { id: "task-1" } }),
        legacyReceipt(),
      ),
    ).resolves.toBeUndefined();
    expect(mocks.authoriseSource).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "user-1",
      workspaceId,
      sourceProjectId,
    );
    expect(mocks.authoriseTarget).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "user-1",
      workspaceId,
      targetProjectId,
    );
  });

  it("keeps destination authority removal as a denial", async () => {
    mocks.authoriseTarget.mockRejectedValue(
      new HTTPException(404, { message: "Target project not found" }),
    );
    await expect(
      revalidateLegacyMoveReplay(
        context({ body: legacyBody, params: { id: "task-1" } }),
        legacyReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("fails closed for malformed, mismatched, or unbound legacy receipts", async () => {
    const base = legacyReceipt();
    for (const candidate of [
      undefined,
      { ...base, extra: true },
      { ...base, task: { ...base.task, id: "task-2" } },
      { ...base, destinationProjectId: "project-other" },
      { ...base, task: { ...base.task, projectId: "project-other" } },
    ]) {
      await expectMoveUnavailable(
        revalidateLegacyMoveReplay(
          context({ body: legacyBody, params: { id: "task-1" } }),
          candidate,
        ),
      );
    }
    mocks.loadLegacyEvidence.mockResolvedValueOnce({
      taskCreatedAt: new Date("2026-12-19T08:30:00.001Z"),
      moveEvents: legacyEvidence().moveEvents,
    });
    await expectMoveUnavailable(
      revalidateLegacyMoveReplay(
        context({ body: legacyBody, params: { id: "task-1" } }),
        base,
      ),
    );
    mocks.loadLegacyEvidence.mockResolvedValueOnce({
      taskCreatedAt: legacyEvidence().taskCreatedAt,
      moveEvents: [],
    });
    await expectMoveUnavailable(
      revalidateLegacyMoveReplay(
        context({ body: legacyBody, params: { id: "task-1" } }),
        base,
      ),
    );
  });
});

describe("parked move replay middleware contract", () => {
  function createHarness(
    store?: Parameters<typeof createParkedReplayHarness>[0]["store"],
  ) {
    return createParkedReplayHarness({
      method: "post",
      path: "/api/v2/work-items/SRC-3/move",
      routePath: "/api/v2/work-items/:key/move",
      response: receipt(),
      revalidate: revalidateMoveWorkItemReplay,
      store,
      context: (c) => c.set("workspaceId", workspaceId),
    });
  }

  function send(harness: ReturnType<typeof createHarness>) {
    return keyedReplayRequest({
      app: harness.app,
      method: "POST",
      path: "/api/v2/work-items/SRC-3/move",
      key: "move-replay-test",
      body: moveBody,
    });
  }

  it("returns the authorized exact retry byte-for-byte with the replay header and no duplicate write", async () => {
    const parked = createHarness();
    const first = await send(parked);
    const second = await send(parked);

    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.text()).toBe(await first.text());
    expect(parked.writes()).toBe(1);
    expect(mocks.authoriseSource).toHaveBeenCalledOnce();
    expect(mocks.authoriseTarget).toHaveBeenCalledOnce();
  });

  it("returns denial without the replay header or cached body after authority narrows", async () => {
    const parked = createHarness();
    expect((await send(parked)).status).toBe(200);
    mocks.authoriseTarget.mockRejectedValueOnce(
      new HTTPException(403, { message: "Insufficient permissions" }),
    );

    const replay = await send(parked);
    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(await replay.text()).not.toContain("TGT-7");
    expect(parked.writes()).toBe(1);
  });

  it("returns 409 without the replay header for malformed or mismatched stored receipts", async () => {
    for (const stored of [
      "{not-json",
      JSON.stringify({
        ...receipt(),
        item: { ...receipt().item, projectId: "project-other" },
      }),
    ]) {
      const parked = createHarness(corruptingIdempotencyStore(stored));
      expect((await send(parked)).status).toBe(200);
      const replay = await send(parked);
      expect(replay.status).toBe(409);
      expect(await replay.text()).toBe(
        "work_item_move_replay_result_unavailable",
      );
      expect(replay.headers.get("idempotent-replayed")).toBeNull();
      expect(parked.writes()).toBe(1);
    }
  });

  it("applies the same parked-replay contract to the legacy move route shape", async () => {
    const harness = createParkedReplayHarness({
      method: "put",
      path: "/api/task/move/task-1",
      routePath: "/api/task/move/:id",
      response: legacyReceipt(),
      revalidate: revalidateLegacyMoveReplay,
      context: (c) => c.set("workspaceId", workspaceId),
    });
    const sendLegacy = () =>
      keyedReplayRequest({
        app: harness.app,
        method: "PUT",
        path: "/api/task/move/task-1",
        key: "legacy-move-replay-test",
        body: legacyBody,
      });

    expect((await sendLegacy()).status).toBe(200);
    const replay = await sendLegacy();
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(harness.writes()).toBe(1);
  });
});
