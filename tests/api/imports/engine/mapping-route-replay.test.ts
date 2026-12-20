import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { completeness } from "../../../../apps/api/src/imports/engine/mapping";
import { MAX_STORED_BODY_BYTES } from "../../../../apps/api/src/middleware/idempotency";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  requireAdmin: vi.fn(),
  saveMappingEdits: vi.fn(),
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
  createSourceConnection: vi.fn(),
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
  saveMappingEdits: mocks.saveMappingEdits,
}));
vi.mock("../../../../apps/api/src/imports/engine/mapping-replay", () => ({
  revalidateImportMappingReplay: mocks.revalidateReplay,
}));
vi.mock("../../../../apps/api/src/imports/engine/run-replay", () => ({
  revalidateCreateEngineRunReplay: vi.fn(),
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

const entries = [
  {
    domain: "person" as const,
    value: "ann@example.com",
    target: { kind: "target" as const, id: "person-ann" },
    status: "confirmed" as const,
    affected: 1,
  },
];
const receipt = {
  runId: "run-1",
  mappingVersion: 2,
  entries,
  completeness: completeness(entries),
  discovery: {
    counts: { issue: 1 },
    totalRecords: 1,
    unreadable: {},
    at: "2026-12-19T08:30:00.000Z",
    facets: entries.map((entry) => ({
      domain: entry.domain,
      value: entry.value,
      count: entry.affected,
    })),
  },
};
const input = {
  expectedMappingVersion: 1,
  entries: [
    {
      domain: "person",
      value: "ann@example.com",
      target: { kind: "target", id: "person-ann" },
    },
  ],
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
  return router.request("http://localhost/api/imports/run-1/mapping", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": "mapping-replay-synthetic",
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
  mocks.saveMappingEdits.mockImplementation(async () => {
    mocks.events.push("save");
    return receipt;
  });
  mocks.revalidateReplay.mockImplementation(async () => {
    mocks.events.push("revalidate");
  });
});

describe("POST /api/imports/{id}/mapping parked replay wiring", () => {
  it("revalidates an authorized retry without rerunning the mapping service", async () => {
    const router = app();
    const first = await send(router);
    const second = await send(router);

    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(receipt);
    expect(mocks.saveMappingEdits).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay.mock.calls[0]?.[1]).toEqual(receipt);
    expect(mocks.events).toEqual([
      "admin",
      "save",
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
    expect(mocks.saveMappingEdits).toHaveBeenCalledOnce();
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
    expect(mocks.saveMappingEdits).toHaveBeenCalledOnce();
    expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
  });

  it("keeps the retained oversized-response cap: success is not parked or rolled back", async () => {
    const largeEntries = Array.from({ length: 2700 }, (_, index) => ({
      domain: "label" as const,
      value: `label-${String(index).padStart(4, "0")}-${"x".repeat(64)}`,
      target: null,
      status: "unmapped" as const,
      affected: 1,
    }));
    const largeReceipt = {
      ...receipt,
      entries: largeEntries,
      completeness: completeness(largeEntries),
      discovery: {
        ...receipt.discovery,
        facets: largeEntries.map((entry) => ({
          domain: entry.domain,
          value: entry.value,
          count: entry.affected,
        })),
      },
    };
    expect(
      Buffer.byteLength(JSON.stringify(largeReceipt), "utf8"),
    ).toBeGreaterThan(MAX_STORED_BODY_BYTES);
    mocks.saveMappingEdits.mockImplementation(async () => largeReceipt);
    const router = app();

    const first = await send(router);
    const second = await send(router);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.saveMappingEdits).toHaveBeenCalledTimes(2);
    expect(mocks.revalidateReplay).not.toHaveBeenCalled();
  });
});
