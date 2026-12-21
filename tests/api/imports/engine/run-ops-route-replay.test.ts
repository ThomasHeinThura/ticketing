import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  discoverRun: vi.fn(),
  dryRunWholeRun: vi.fn(),
  executeRun: vi.fn(),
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
  discoverRun: mocks.discoverRun,
  dryRunWholeRun: mocks.dryRunWholeRun,
  executeRun: mocks.executeRun,
  getEngineRun: vi.fn(),
  getMapping: vi.fn(),
  getWholeRunDryRun: vi.fn(),
  listLosses: vi.fn(),
  listSourceConnections: vi.fn(),
  pauseRun: vi.fn(),
  resumeRun: vi.fn(),
  saveMappingEdits: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/mapping-replay", () => ({
  revalidateImportMappingReplay: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/run-replay", () => ({
  revalidateCreateEngineRunReplay: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/run-control-replay", () => ({
  revalidateImportRunControlReplay: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/run-ops-replay", () => ({
  revalidateImportRunOperationReplay: mocks.revalidateReplay,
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
  status: "accepted",
  job: { kind: "discover", status: "running" },
  run: { id: "run-1" },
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

function send(
  router: ReturnType<typeof app>,
  operation: "discover" | "dry-run-all" | "execute",
) {
  return router.request(`http://localhost/api/imports/run-1/${operation}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": `run-${operation}-replay-synthetic`,
    },
    body:
      operation === "execute"
        ? JSON.stringify({
            dryRunDigest: "a".repeat(64),
            mappingVersion: 1,
            totalCount: 1,
          })
        : "{}",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAdmin.mockResolvedValue(undefined);
  mocks.discoverRun.mockResolvedValue(receipt);
  mocks.dryRunWholeRun.mockResolvedValue({
    ...receipt,
    job: { kind: "dry_run", status: "running" },
  });
  mocks.executeRun.mockResolvedValue({ status: "started", run: receipt.run });
  mocks.revalidateReplay.mockResolvedValue(undefined);
});

describe("import run operation parked 202 replay wiring", () => {
  it.each([
    ["discover", "discover", mocks.discoverRun],
    ["dry-run-all", "dry_run", mocks.dryRunWholeRun],
    ["execute", "execute", mocks.executeRun],
  ] as const)(
    "revalidates a POST /api/imports/{id}/%s retry without rerunning the service",
    async (path, operation, service) => {
      const router = app();
      const first = await send(router, path);
      const second = await send(router, path);

      expect(first.status, await first.clone().text()).toBe(202);
      expect(second.status, await second.clone().text()).toBe(202);
      expect(second.headers.get("idempotent-replayed")).toBe("true");
      expect(service).toHaveBeenCalledOnce();
      expect(mocks.revalidateReplay).toHaveBeenCalledOnce();
      expect(mocks.revalidateReplay.mock.calls[0]?.[2]).toBe(operation);
    },
  );

  it("does not serve the parked 202 when destination revalidation refuses it", async () => {
    const router = app();
    expect((await send(router, "discover")).status).toBe(202);
    mocks.revalidateReplay.mockRejectedValueOnce(
      new HTTPException(403, { message: "Forbidden" }),
    );

    const replay = await send(router, "discover");
    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.discoverRun).toHaveBeenCalledOnce();
  });
});
