import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  createWorkItemRelation: vi.fn(),
  revalidateReplay: vi.fn(),
  callerReach: vi.fn(),
  assertCapability: vi.fn(),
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
  createPendingAction: vi.fn(),
  requirePendingActionRequesterIdentity: vi.fn(),
}));
vi.mock("../../../apps/api/src/work-item-relation/service", () => ({
  createWorkItemRelation: mocks.createWorkItemRelation,
  listWorkItemRelations: vi.fn(),
  listWorkItemRelationCandidates: vi.fn(),
  publishRelationHints: vi.fn(),
}));
vi.mock("../../../apps/api/src/work-item-relation/replay", () => ({
  revalidateCreateWorkItemRelationReplay: mocks.revalidateReplay,
}));
vi.mock("../../../apps/api/src/utils/caller-reach", () => ({
  callerReach: mocks.callerReach,
}));
vi.mock("../../../apps/api/src/utils/require-workspace-capability", () => ({
  assertCallerHasCapability: mocks.assertCapability,
  capabilityCredential: () => null,
  requireWorkspaceCapability:
    () => async (_c: unknown, next: () => Promise<void>) =>
      next(),
}));
vi.mock(
  "../../../apps/api/src/utils/require-api-key-permission-scope",
  async (importOriginal) => ({
    ...(await importOriginal()),
    apiKeyHasCapabilityScope: () => true,
  }),
);
vi.mock("../../../apps/api/src/work-item/require-work-item-reach", () => ({
  requireWorkItemReach: () => async (_c: unknown, next: () => Promise<void>) =>
    next(),
}));

import {
  createMemoryIdempotencyStore,
  type IdempotencyStore,
  idempotencyKeyMiddleware,
} from "../../../apps/api/src/middleware/idempotency";
import workItemRelation from "../../../apps/api/src/work-item-relation/index";

type Vars = { userId: string; workspaceId: string };

const receipt = {
  id: "relation-1",
  sourceId: "item-1",
  targetId: "item-2",
  type: "relates",
  createdAt: "2026-12-19T08:30:00.000Z",
  updatedAt: "2026-12-19T08:30:00.000Z",
};
const input = { targetKey: "PROJ-2", type: "relates" };
const body = JSON.stringify(input);

function app(store: IdempotencyStore = createMemoryIdempotencyStore()) {
  const router = new Hono<{ Variables: Vars }>();
  router.use("*", async (c, next) => {
    c.set("userId", "user-1");
    c.set("workspaceId", "workspace-1");
    await next();
  });
  router.use(
    "*",
    idempotencyKeyMiddleware({
      store,
      deferReplay: true,
    }),
  );
  router.route("/api", workItemRelation);
  return router;
}

function send(router: ReturnType<typeof app>) {
  return router.request("http://localhost/api/work-items/PROJ-1/relations", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": "relation-create-replay-synthetic",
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
  mocks.assertCapability.mockResolvedValue(undefined);
  mocks.createWorkItemRelation.mockImplementation(async () => {
    mocks.events.push("create");
    // The real service returns row Date objects; the wire receipt carries their
    // ISO serialization, which is what the assertions compare against.
    return {
      ...receipt,
      createdAt: new Date(receipt.createdAt),
      updatedAt: new Date(receipt.updatedAt),
    };
  });
  mocks.revalidateReplay.mockImplementation(async () => {
    mocks.events.push("revalidate");
  });
});

describe("POST /api/work-items/{key}/relations parked replay wiring", () => {
  it("revalidates an authorized retry without rerunning the creation service", async () => {
    const router = app();
    const first = await send(router);
    const second = await send(router);

    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(receipt);
    expect(mocks.createWorkItemRelation).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay.mock.calls[0]?.[1]).toBe("PROJ-1");
    expect(mocks.revalidateReplay.mock.calls[0]?.[2]).toEqual(receipt);
    expect(mocks.events).toEqual(["create", "revalidate"]);
  });

  it("does not serve the parked receipt when replay revalidation refuses it", async () => {
    const router = app();
    expect((await send(router)).status).toBe(200);
    mocks.revalidateReplay.mockRejectedValueOnce(
      new HTTPException(403, { message: "Insufficient permissions" }),
    );

    const replay = await send(router);
    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.createWorkItemRelation).toHaveBeenCalledOnce();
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
      async (_context, _key, replayBody) => {
        expect(replayBody).toBeUndefined();
        throw new HTTPException(409, {
          message: "relation_replay_result_unavailable",
        });
      },
    );

    const replay = await send(router);
    expect(replay.status).toBe(409);
    expect(await replay.text()).toBe("relation_replay_result_unavailable");
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.createWorkItemRelation).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
  });
});
