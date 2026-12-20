import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  requireAdmin: vi.fn(),
  createSourceConnection: vi.fn(),
  revalidateReplay: vi.fn(),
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
  createSourceConnection: mocks.createSourceConnection,
  discoverRun: vi.fn(),
  dryRunWholeRun: vi.fn(),
  executeRun: vi.fn(),
  getEngineRun: vi.fn(),
  getMapping: vi.fn(),
  getWholeRunDryRun: vi.fn(),
  listLosses: vi.fn(),
  listSourceConnections: vi.fn(),
  pauseRun: vi.fn(),
  resumeRun: vi.fn(),
  saveMappingEdits: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/source-replay", () => ({
  revalidateCreateSourceConnectionReplay: mocks.revalidateReplay,
}));

import { createImportEngineRouter } from "../../../../apps/api/src/imports/engine/routes";
import {
  createMemoryIdempotencyStore,
  type IdempotencyStore,
  idempotencyKeyMiddleware,
} from "../../../../apps/api/src/middleware/idempotency";

type Vars = { userId: string };

const receipt = {
  id: "source-1",
  workspaceId: "workspace-1",
  pluginId: "import.csv",
  name: "synthetic.csv",
  config: { fixture: "synthetic" },
  inline: {},
  hasCredential: false,
  readOnly: true,
  createdAt: "2026-12-19T08:30:00.000Z",
};
const input = {
  workspaceId: "workspace-1",
  pluginId: "import.csv",
  name: "synthetic.csv",
  config: { fixture: "synthetic" },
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
  router.route("/api", createImportEngineRouter({}));
  return router;
}

function send(router: ReturnType<typeof app>) {
  return router.request("http://localhost/api/import-sources", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": "source-replay-synthetic",
    },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.requireAdmin.mockImplementation(async () => {
    mocks.events.push("admin");
  });
  mocks.createSourceConnection.mockImplementation(async () => {
    mocks.events.push("create");
    return receipt;
  });
  mocks.revalidateReplay.mockImplementation(async () => {
    mocks.events.push("revalidate");
  });
});

describe("POST /api/import-sources parked replay wiring", () => {
  it("revalidates an authorized retry without rerunning the creation service", async () => {
    const router = app();
    const first = await send(router);
    const second = await send(router);

    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(receipt);
    expect(mocks.createSourceConnection).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay.mock.calls[0]?.[1]).toEqual(receipt);
    expect(mocks.requireAdmin).toHaveBeenCalledTimes(3);
    expect(mocks.events).toEqual([
      "admin",
      "create",
      "admin",
      "admin",
      "revalidate",
    ]);
  });

  it("does not serve the parked receipt when replay revalidation refuses it", async () => {
    const router = app();
    expect((await send(router)).status).toBe(200);
    mocks.revalidateReplay.mockRejectedValueOnce(
      new HTTPException(403, { message: "Forbidden" }),
    );

    const replay = await send(router);
    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.createSourceConnection).toHaveBeenCalledOnce();
  });

  it("serves the reconstructed source body for a bounded reference receipt", async () => {
    const reference = {
      receipt: "import-source-create-reference-v1",
      sourceId: "source-1",
      responseSha256: "0".repeat(64),
    };
    const store = createMemoryIdempotencyStore();
    const referenceStore: IdempotencyStore = {
      reserve: (input) => store.reserve(input),
      complete: (input) =>
        store.complete({ ...input, body: JSON.stringify(reference) }),
      release: (input) => store.release(input),
    };
    const router = app(referenceStore);
    expect((await send(router)).status).toBe(200);
    mocks.revalidateReplay.mockResolvedValueOnce(receipt);

    const replay = await send(router);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay.mock.calls[0]?.[1]).toEqual(reference);
    expect(mocks.createSourceConnection).toHaveBeenCalledOnce();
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
          message: "Import retry result is unavailable",
        });
      },
    );

    const replay = await send(router);
    expect(replay.status).toBe(409);
    expect(await replay.text()).toBe("Import retry result is unavailable");
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.createSourceConnection).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
  });
});
