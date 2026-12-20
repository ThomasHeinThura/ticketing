import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  tx: {} as {
    select: unknown;
    insert: unknown;
  },
  insertedValues: undefined as Record<string, unknown> | undefined,
  connect: vi.fn(),
  normalizeConfig: vi.fn(),
  requireAdmin: vi.fn(),
  requireWorkspaceRead: vi.fn(),
  importOrigin: vi.fn(),
  appendImportAudit: vi.fn(),
  reportImportAuditWriteFailure: vi.fn(),
  completeIdempotentWrite: vi.fn(),
  encryptSecret: vi.fn(),
  lockInstanceAdminSerialization: vi.fn(),
  requireCurrentAdmin: vi.fn(),
  actor: {
    userId: "user-1",
    actorType: "api_key" as const,
    apiKeyId: "key-1",
    impersonatedBy: null,
  },
}));

vi.mock("../../../../apps/api/src/database", async (original) => {
  const actual =
    await original<typeof import("../../../../apps/api/src/database")>();
  return {
    ...actual,
    default: {
      transaction: async (
        callback: (tx: typeof mocks.tx) => Promise<unknown>,
      ) => {
        mocks.events.push("begin");
        try {
          const result = await callback(mocks.tx);
          mocks.events.push("commit");
          return result;
        } catch (error) {
          mocks.events.push("rollback");
          throw error;
        }
      },
    },
  };
});
vi.mock("../../../../apps/api/src/imports/access", () => ({
  importActor: () => mocks.actor,
  importOrigin: mocks.importOrigin,
  requireImportInstanceAdmin: mocks.requireAdmin,
  requireImportProjectCapability: vi.fn(),
  requireImportWorkspaceRead: mocks.requireWorkspaceRead,
}));
vi.mock("../../../../apps/api/src/imports/service", () => ({
  appendImportAudit: mocks.appendImportAudit,
  reportImportAuditWriteFailure: mocks.reportImportAuditWriteFailure,
}));
vi.mock("../../../../apps/api/src/imports/engine/adapter", async (original) => {
  const actual =
    await original<
      typeof import("../../../../apps/api/src/imports/engine/adapter")
    >();
  return {
    ...actual,
    getImportAdapter: () => ({
      connect: mocks.connect,
      normalizeConfig: mocks.normalizeConfig,
    }),
  };
});
vi.mock("../../../../apps/api/src/imports/engine/runner", () => ({
  kickImportRun: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/setup-job", () => ({
  cancelledJob: vi.fn(),
  kickImportSetupJob: vi.fn(),
  withJob: vi.fn(),
}));
vi.mock("../../../../apps/api/src/imports/engine/run-ops", () => ({
  audit: vi.fn(),
  authorizedRun: vi.fn(),
  conflict: (message: string) => new HTTPException(409, { message }),
  INVALIDATE: {},
  invalidateOutstandingApproval: vi.fn(),
}));
vi.mock("../../../../apps/api/src/instance/users/repository", () => ({
  lockInstanceAdminSerialization: mocks.lockInstanceAdminSerialization,
}));
vi.mock(
  "../../../../apps/api/src/pending-action/lifecycle-invalidation",
  () => ({ lockPendingActionLifecycle: vi.fn() }),
);
vi.mock("../../../../apps/api/src/api-key/enforce", () => ({
  clientIpForContext: () => null,
}));
vi.mock("../../../../apps/api/src/audit/controllers/audit-read-common", () => ({
  requestAuditActor: () => ({
    actorIp: null,
    userAgent: null,
    traceId: null,
  }),
}));
vi.mock("../../../../apps/api/src/notification-preferences/secrets", () => ({
  encryptSecret: mocks.encryptSecret,
  decryptSecret: vi.fn((value: string) => value),
}));
vi.mock("../../../../apps/api/src/middleware/idempotency.repository", () => ({
  completeIdempotentWrite: mocks.completeIdempotentWrite,
}));
vi.mock(
  "../../../../apps/api/src/permissions/strict-policy-enforcement",
  () => ({
    enforceRegisteredPolicy: async (
      _context: unknown,
      next: () => Promise<unknown>,
    ) => next(),
  }),
);
vi.mock("../../../../apps/api/src/instance/require-instance-admin", () => ({
  requireCurrentInstanceAdmin: mocks.requireCurrentAdmin,
}));
vi.mock("../../../../apps/api/src/pending-action/service", () => ({
  revalidatePendingActionIdempotentReplay: async (
    _context: unknown,
    replay: Response,
  ) => replay,
}));

import { createImportEngineRouter } from "../../../../apps/api/src/imports/engine/routes";
import { createSourceConnection } from "../../../../apps/api/src/imports/engine/service";
import {
  createMemoryIdempotencyStore,
  idempotencyKeyMiddleware,
  MAX_STORED_BODY_BYTES,
} from "../../../../apps/api/src/middleware/idempotency";

const createdAt = new Date("2026-12-19T08:30:00.000Z");
const csvText = "external_id,title\n1,Synthetic source row";
const input = {
  workspaceId: "workspace-1",
  pluginId: "import.mcp" as const,
  name: "synthetic-source",
  config: { fixture: "synthetic", csvText },
  credential: "synthetic-credential",
};
const storedConfig = { ...input.config, canonical: "synthetic-key" };
const row = {
  id: "source-1",
  workspaceId: input.workspaceId,
  pluginId: input.pluginId,
  name: input.name,
  config: storedConfig,
  credentialCiphertext: "enc:v2:synthetic",
  readOnly: true,
  createdBy: "person-1",
  createdAt,
  updatedAt: createdAt,
};

function installTx() {
  mocks.tx = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => [{ id: "person-1" }]),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((values: Record<string, unknown>) => {
        mocks.events.push("insert");
        mocks.insertedValues = values;
        return {
          returning: vi.fn(async () => [
            { ...row, config: values.config ?? row.config },
          ]),
        };
      }),
    })),
  };
}

function contextWithReservation() {
  const reservation = {
    actorType: "api_key" as const,
    actorId: "key-1",
    key: "test-retry",
    token: "reservation-1",
    ttlMs: 60_000,
    completedInTransaction: false,
  };
  const c = {
    get: (key: string) =>
      key === "idempotentWriteReservation" ? reservation : undefined,
    req: { header: () => null },
  } as unknown as Context;
  return { c, reservation };
}

function sourceCreationRoute() {
  const store = createMemoryIdempotencyStore();
  const router = new Hono<{ Variables: { userId: string } }>();
  router.use("*", async (c, next) => {
    c.set("userId", "user-1");
    await next();
  });
  router.use("*", idempotencyKeyMiddleware({ store }));
  router.route("/api", createImportEngineRouter({}));
  return { router, store };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.insertedValues = undefined;
  installTx();
  mocks.connect.mockImplementation(async () => {
    mocks.events.push("connect");
    return { ok: true };
  });
  mocks.normalizeConfig.mockImplementation(
    (config: Record<string, unknown>) => ({
      ...config,
      canonical: "synthetic-key",
    }),
  );
  mocks.requireAdmin.mockResolvedValue(undefined);
  mocks.requireWorkspaceRead.mockResolvedValue(undefined);
  mocks.importOrigin.mockResolvedValue("mcp");
  mocks.appendImportAudit.mockImplementation(async () => {
    mocks.events.push("audit");
    return false;
  });
  mocks.reportImportAuditWriteFailure.mockImplementation(async () => {
    mocks.events.push("report-audit");
  });
  mocks.completeIdempotentWrite.mockImplementation(
    async (
      _tx: unknown,
      reservation: { completedInTransaction: boolean },
      result: unknown,
    ) => {
      mocks.events.push("complete-receipt");
      if (
        Buffer.byteLength(JSON.stringify(result), "utf8") >
        MAX_STORED_BODY_BYTES
      )
        throw new HTTPException(500, {
          message: "idempotency_response_too_large",
        });
      reservation.completedInTransaction = true;
    },
  );
  mocks.encryptSecret.mockReturnValue("enc:v2:synthetic");
  mocks.lockInstanceAdminSerialization.mockResolvedValue(undefined);
  mocks.requireCurrentAdmin.mockResolvedValue(undefined);
});

describe("import source creation idempotent receipt transaction", () => {
  it("finishes the redacted receipt inside the creation transaction", async () => {
    const { c, reservation } = contextWithReservation();
    const result = await createSourceConnection(c, input);

    expect(result).toMatchObject({
      id: "source-1",
      workspaceId: "workspace-1",
      pluginId: "import.mcp",
      name: "synthetic-source",
      hasCredential: true,
      readOnly: true,
      createdAt: createdAt.toISOString(),
    });
    expect(result.config.csvText).toBeUndefined();
    expect(result.inline.csvText).toEqual({
      bytes: Buffer.byteLength(csvText, "utf8"),
    });
    expect(JSON.stringify(result)).not.toContain("synthetic-credential");
    expect(JSON.stringify(result)).not.toContain("Synthetic source row");
    expect(mocks.connect).toHaveBeenCalledExactlyOnceWith({
      pluginId: "import.mcp",
      config: input.config,
      credential: "synthetic-credential",
      readOnly: true,
    });
    expect(mocks.insertedValues).toMatchObject({
      workspaceId: "workspace-1",
      pluginId: "import.mcp",
      name: "synthetic-source",
      config: storedConfig,
      credentialCiphertext: "enc:v2:synthetic",
      createdBy: "person-1",
    });
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledOnce();
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[0]).toBe(mocks.tx);
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[1]).toBe(reservation);
    expect(mocks.completeIdempotentWrite.mock.calls[0]?.[2]).toEqual(result);
    expect(reservation.completedInTransaction).toBe(true);

    const completion = mocks.events.indexOf("complete-receipt");
    const finalCommit = mocks.events.lastIndexOf("commit");
    expect(completion).toBeGreaterThan(mocks.events.indexOf("insert"));
    expect(completion).toBeGreaterThan(mocks.events.indexOf("audit"));
    expect(completion).toBeLessThan(finalCommit);
    expect(mocks.events.indexOf("report-audit")).toBeGreaterThan(finalCommit);
  });

  it("commits a legitimate oversized redacted response and parks a bounded source reference", async () => {
    const operatorNotes = "x".repeat(MAX_STORED_BODY_BYTES);
    const oversizedInput = {
      ...input,
      config: { fixture: "synthetic", csvText, operatorNotes },
    };
    const { router } = sourceCreationRoute();
    const init = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": "oversized-source-replay",
      },
      body: JSON.stringify(oversizedInput),
    } as const;

    const response = await router.request(
      "http://localhost/api/import-sources",
      init,
    );

    expect(response.status, await response.clone().text()).toBe(200);
    const text = await response.clone().text();
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(
      MAX_STORED_BODY_BYTES,
    );
    const body = (await response.json()) as {
      config: Record<string, unknown>;
      inline: Record<string, { bytes: number }>;
    };
    expect(body.config.operatorNotes).toBe(operatorNotes);
    expect(body.config.csvText).toBeUndefined();
    expect(body.inline.csvText).toEqual({
      bytes: Buffer.byteLength(csvText, "utf8"),
    });
    expect(text).not.toContain("Synthetic source row");
    expect(text).not.toContain("synthetic-credential");
    expect(mocks.events).toContain("insert");
    expect(mocks.events).toContain("commit");
    expect(mocks.events).not.toContain("rollback");
    expect(mocks.completeIdempotentWrite).toHaveBeenCalledOnce();
    const parked = mocks.completeIdempotentWrite.mock.calls[0]?.[2];
    expect(parked).toEqual({
      receipt: "import-source-create-reference-v1",
      sourceId: "source-1",
      responseSha256: createHash("sha256").update(text, "utf8").digest("hex"),
    });
    expect(Buffer.byteLength(JSON.stringify(parked), "utf8")).toBeLessThan(
      1024,
    );
    expect(JSON.stringify(parked)).not.toContain(operatorNotes);
    expect(JSON.stringify(parked)).not.toContain("Synthetic source row");
    expect(JSON.stringify(parked)).not.toContain("synthetic-credential");
  });

  it("rolls the creation back when the receipt cannot be finished in that transaction", async () => {
    mocks.completeIdempotentWrite.mockImplementationOnce(async () => {
      mocks.events.push("complete-receipt");
      throw new HTTPException(500, {
        message: "idempotency_response_too_large",
      });
    });
    const { c } = contextWithReservation();

    await expect(createSourceConnection(c, input)).rejects.toMatchObject({
      status: 500,
      message: "idempotency_response_too_large",
    });
    expect(mocks.events).toContain("rollback");
    expect(mocks.events.lastIndexOf("commit")).toBeLessThan(
      mocks.events.indexOf("rollback"),
    );
    expect(mocks.reportImportAuditWriteFailure).not.toHaveBeenCalled();
  });
});
