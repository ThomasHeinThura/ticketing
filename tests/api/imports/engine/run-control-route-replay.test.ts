import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  requireAdmin: vi.fn(),
  pauseRun: vi.fn(),
  resumeRun: vi.fn(),
  revalidateReplay: vi.fn(),
  kickImportRun: vi.fn(),
}));

vi.mock(
  "../../../../apps/api/src/permissions/strict-policy-enforcement",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../../apps/api/src/permissions/strict-policy-enforcement")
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
vi.mock("../../../../apps/api/src/instance/require-instance-admin", () => ({
  requireCurrentInstanceAdmin: mocks.requireAdmin,
}));
vi.mock("../../../../apps/api/src/pending-action/service", () => ({
  revalidatePendingActionIdempotentReplay: async (
    _context: unknown,
    replay: Response,
  ) => replay,
}));
vi.mock("../../../../apps/api/src/imports/engine/service", () => ({
  createEngineRun: vi.fn(),
  createSourceConnection: vi.fn(),
  discoverRun: vi.fn(),
  dryRunWholeRun: vi.fn(),
  executeRun: vi.fn(),
  getEngineRun: vi.fn(),
  getMapping: vi.fn(),
  getWholeRunDryRun: vi.fn(),
  listLosses: vi.fn(),
  listSourceConnections: vi.fn(),
  pauseRun: mocks.pauseRun,
  resumeRun: mocks.resumeRun,
  saveMappingEdits: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/mapping-replay", () => ({
  revalidateImportMappingReplay: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/run-replay", () => ({
  revalidateCreateEngineRunReplay: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/run-control-replay", () => ({
  revalidateImportRunControlReplay: mocks.revalidateReplay,
}));
vi.mock("../../../../apps/api/src/imports/engine/runner", () => ({
  kickImportRun: mocks.kickImportRun,
}));
vi.mock("../../../../apps/api/src/imports/engine/source-replay", () => ({
  revalidateCreateSourceConnectionReplay: vi.fn(),
}));

import { createImportEngineRouter } from "../../../../apps/api/src/imports/engine/routes";
import {
  createMemoryIdempotencyStore,
  type IdempotencyStore,
  idempotencyKeyMiddleware,
} from "../../../../apps/api/src/middleware/idempotency";

type Vars = { userId: string };

const receipt = {
  id: "run-1",
  workspaceId: "workspace-1",
  projectId: "project-1",
  state: "paused",
  version: 8,
};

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
  router.route("/api", createImportEngineRouter({}));
  return router;
}

function send(router: ReturnType<typeof app>, control: "pause" | "resume") {
  return router.request(`http://localhost/api/imports/run-1/${control}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": `run-${control}-replay-synthetic`,
    },
    body: "{}",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.requireAdmin.mockImplementation(async () => {
    mocks.events.push("admin");
  });
  mocks.pauseRun.mockImplementation(async () => {
    mocks.events.push("pause");
    return receipt;
  });
  mocks.resumeRun.mockImplementation(async () => {
    mocks.events.push("resume");
    return { ...receipt, state: "running", pausedReason: null };
  });
  mocks.revalidateReplay.mockImplementation(async () => {
    mocks.events.push("revalidate");
  });
});

describe("POST /api/imports/{id}/pause parked replay wiring", () => {
  it("revalidates an authorized retry without rerunning pause", async () => {
    const router = app();
    const first = await send(router, "pause");
    const second = await send(router, "pause");

    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(receipt);
    expect(mocks.pauseRun).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay.mock.calls[0]?.[1]).toEqual(receipt);
    expect(mocks.revalidateReplay.mock.calls[0]?.[2]).toBe("pause");
    expect(mocks.events).toEqual([
      "admin",
      "pause",
      "admin",
      "admin",
      "revalidate",
    ]);
    expect(mocks.kickImportRun).not.toHaveBeenCalled();
  });

  it("does not serve the parked pause receipt when replay revalidation refuses it", async () => {
    const router = app();
    expect((await send(router, "pause")).status).toBe(200);
    mocks.revalidateReplay.mockRejectedValueOnce(
      new HTTPException(403, { message: "Forbidden" }),
    );

    const replay = await send(router, "pause");
    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.pauseRun).toHaveBeenCalledOnce();
  });
});

describe("POST /api/imports/{id}/resume parked replay wiring", () => {
  it("revalidates an authorized retry without rerunning the resume transition", async () => {
    const router = app();
    const first = await send(router, "resume");
    const second = await send(router, "resume");
    const expected = { ...receipt, state: "running", pausedReason: null };

    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(expected);
    expect(mocks.resumeRun).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay.mock.calls[0]?.[1]).toEqual(expected);
    expect(mocks.revalidateReplay.mock.calls[0]?.[2]).toBe("resume");
    expect(mocks.events).toEqual([
      "admin",
      "resume",
      "admin",
      "admin",
      "revalidate",
    ]);
    expect(mocks.kickImportRun).not.toHaveBeenCalled();
  });

  it("passes malformed parked JSON to the fixed receipt refusal path", async () => {
    const store = createMemoryIdempotencyStore();
    const corruptingStore: IdempotencyStore = {
      reserve: (input) => store.reserve(input),
      complete: (input) => store.complete({ ...input, body: "{not-json" }),
      release: (input) => store.release(input),
    };
    const router = app(corruptingStore);
    expect((await send(router, "resume")).status).toBe(200);
    mocks.revalidateReplay.mockImplementationOnce(
      async (_context, replayBody) => {
        expect(replayBody).toBeUndefined();
        throw new HTTPException(409, {
          message: "Import retry result is unavailable",
        });
      },
    );

    const replay = await send(router, "resume");
    expect(replay.status).toBe(409);
    expect(await replay.text()).toBe("Import retry result is unavailable");
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.resumeRun).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
  });
});
