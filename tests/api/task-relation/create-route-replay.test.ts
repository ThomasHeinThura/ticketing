import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  createTaskRelation: vi.fn(),
  revalidateReplay: vi.fn(),
  findTaskReachRow: vi.fn(),
  callerReach: vi.fn(),
}));

vi.mock(
  "../../../apps/api/src/permissions/strict-policy-enforcement",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../apps/api/src/permissions/strict-policy-enforcement")
      >();
    return {
      ...actual,
      enforceRegisteredPolicy: async (
        _context: unknown,
        next: () => Promise<unknown>,
      ) => next(),
    };
  },
);
vi.mock("../../../apps/api/src/pending-action/service", () => ({
  revalidatePendingActionIdempotentReplay: async (
    _context: unknown,
    replay: Response,
  ) => replay,
}));
vi.mock(
  "../../../apps/api/src/task-relation/controllers/create-task-relation",
  () => ({ default: mocks.createTaskRelation }),
);
vi.mock(
  "../../../apps/api/src/task-relation/controllers/get-task-relations",
  () => ({ default: vi.fn() }),
);
vi.mock("../../../apps/api/src/task-relation/replay", () => ({
  revalidateCreateTaskRelationReplay: mocks.revalidateReplay,
}));
vi.mock("../../../apps/api/src/task-relation/repository", () => ({
  findTaskReachRow: mocks.findTaskReachRow,
  findRelationEndpoints: vi.fn(),
}));
vi.mock("../../../apps/api/src/permissions/resolve-request-identity", () => ({
  resolveRequestIdentity: async () => ({ kind: "person" }),
}));
vi.mock("../../../apps/api/src/utils/assert-work-item-project-reach", () => ({
  assertWorkItemProjectReach: async () => undefined,
}));
vi.mock("../../../apps/api/src/utils/caller-reach", () => ({
  callerReach: mocks.callerReach,
}));
vi.mock("../../../apps/api/src/utils/require-workspace-permission", () => ({
  requireWorkspacePermission:
    () => async (_c: unknown, next: () => Promise<void>) =>
      next(),
}));
vi.mock("../../../apps/api/src/utils/validate-workspace-access", () => ({
  validateWorkspaceAccess: async () => undefined,
}));

import {
  createMemoryIdempotencyStore,
  type IdempotencyStore,
  idempotencyKeyMiddleware,
} from "../../../apps/api/src/middleware/idempotency";
import taskRelation from "../../../apps/api/src/task-relation/index";

type Vars = { userId: string };

const receipt = {
  id: "relation-1",
  sourceTaskId: "task-1",
  targetTaskId: "task-2",
  relationType: "related",
  createdAt: "2026-12-19T08:30:00.000Z",
};
const input = {
  sourceTaskId: "task-1",
  targetTaskId: "task-2",
  relationType: "related",
};
const body = JSON.stringify(input);

function app(store: IdempotencyStore = createMemoryIdempotencyStore()) {
  const router = new Hono<{ Variables: Vars }>();
  router.use("*", async (c, next) => {
    c.set("userId", "user-1");
    await next();
  });
  router.use(
    "*",
    idempotencyKeyMiddleware({
      store,
      deferReplay: true,
    }),
  );
  router.route("/api/task-relation", taskRelation);
  return router;
}

function send(router: ReturnType<typeof app>) {
  return router.request("http://localhost/api/task-relation", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": "task-relation-create-replay-synthetic",
    },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.callerReach.mockResolvedValue({
    reaches: async () => true,
    can: async () => true,
  });
  mocks.findTaskReachRow.mockResolvedValue({
    workspaceId: "workspace-1",
    projectId: "project-1",
    taskId: "task-1",
  });
  mocks.createTaskRelation.mockImplementation(async () => {
    mocks.events.push("create");
    return receipt;
  });
  mocks.revalidateReplay.mockImplementation(async () => {
    mocks.events.push("revalidate");
  });
});

describe("POST /api/task-relation parked replay wiring", () => {
  it("revalidates an authorized retry without rerunning the creation controller", async () => {
    const router = app();
    const first = await send(router);
    const second = await send(router);

    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(receipt);
    expect(mocks.createTaskRelation).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay.mock.calls[0]?.[1]).toEqual(receipt);
    const deps = mocks.revalidateReplay.mock.calls[0]?.[2] as {
      workspaceId: string;
      reachFor: unknown;
    };
    expect(deps.workspaceId).toBe("workspace-1");
    expect(deps.reachFor).toBeTypeOf("function");
    expect(mocks.events).toEqual(["create", "revalidate"]);
  });

  it("does not serve the parked receipt when replay revalidation refuses it", async () => {
    const router = app();
    expect((await send(router)).status).toBe(200);
    mocks.revalidateReplay.mockRejectedValueOnce(
      new HTTPException(404, { message: "Target task not found" }),
    );

    const replay = await send(router);
    expect(replay.status).toBe(404);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.createTaskRelation).toHaveBeenCalledOnce();
  });

  it("passes malformed parked JSON to the fixed receipt refusal path", async () => {
    const store = createMemoryIdempotencyStore();
    const corruptingStore: IdempotencyStore = {
      reserve: (input) => store.reserve(input),
      complete: (input) => store.complete({ ...input, body: "{not-json" }),
      release: (input) => store.release(input),
    };
    const router = app(corruptingStore);
    expect((await send(router)).status).toBe(200);
    mocks.revalidateReplay.mockImplementationOnce(
      async (_context, replayBody) => {
        expect(replayBody).toBeUndefined();
        throw new HTTPException(409, {
          message: "task_relation_replay_result_unavailable",
        });
      },
    );

    const replay = await send(router);
    expect(replay.status).toBe(409);
    expect(await replay.text()).toBe("task_relation_replay_result_unavailable");
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.createTaskRelation).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
  });
});
