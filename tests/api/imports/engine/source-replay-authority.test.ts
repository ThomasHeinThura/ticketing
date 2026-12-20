import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: {
    userId: "user-1",
    actorType: "api_key" as const,
    apiKeyId: "key-1",
    impersonatedBy: null,
  },
  transaction: vi.fn(),
  requireAdmin: vi.fn(),
  requireWorkspaceRead: vi.fn(),
  loadConnection: vi.fn(),
  tx: {
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("../../../../apps/api/src/database", async (original) => {
  const actual =
    await original<typeof import("../../../../apps/api/src/database")>();
  return {
    ...actual,
    default: { transaction: mocks.transaction },
  };
});
vi.mock("../../../../apps/api/src/imports/access", () => ({
  importActor: () => mocks.actor,
  requireImportInstanceAdmin: mocks.requireAdmin,
  requireImportWorkspaceRead: mocks.requireWorkspaceRead,
}));
vi.mock(
  "../../../../apps/api/src/imports/engine/source-replay.repository",
  () => ({ loadSourceCreateReplayConnection: mocks.loadConnection }),
);

import {
  createSourceCreationReplayReference,
  revalidateCreateSourceConnectionReplay,
} from "../../../../apps/api/src/imports/engine/source-replay";

const createdAt = new Date("2026-12-19T08:30:00.000Z");
const csvText = "external_id,title\n1,Synthetic source row";

function fixture() {
  const input = {
    workspaceId: "workspace-1",
    pluginId: "import.csv",
    name: "synthetic.csv",
    config: { csvText },
    credential: "synthetic-credential",
  };
  const storedConfig = {
    baseUrl: "https://source.example.test",
    nested: { z: 1, a: ["x", { b: 2, a: 1 }] },
    csvText,
  };
  const receipt = {
    id: "source-1",
    workspaceId: "workspace-1",
    pluginId: "import.csv",
    name: "synthetic.csv",
    config: {
      baseUrl: "https://source.example.test",
      nested: { a: ["x", { a: 1, b: 2 }], z: 1 },
    },
    inline: { csvText: { bytes: Buffer.byteLength(csvText, "utf8") } },
    hasCredential: true,
    readOnly: true as const,
    createdAt: createdAt.toISOString(),
  };
  const row = {
    id: "source-1",
    workspaceId: "workspace-1",
    pluginId: "import.csv",
    name: "synthetic.csv",
    configJson: JSON.stringify(storedConfig),
    hasCredential: true,
    readOnly: true,
    createdAt,
  };
  const liveReceipt = {
    ...receipt,
    config: {
      baseUrl: "https://source.example.test",
      nested: { z: 1, a: ["x", { b: 2, a: 1 }] },
    },
  };
  const reference = createSourceCreationReplayReference(
    "source-1",
    JSON.stringify(liveReceipt),
  );
  return { input, receipt, row, storedConfig, liveReceipt, reference };
}

function context(body: unknown): Context {
  return {
    req: { json: async () => body },
  } as unknown as Context;
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "Import retry result is unavailable",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(
    async (callback: (tx: typeof mocks.tx) => Promise<unknown>) =>
      callback(mocks.tx),
  );
  mocks.requireAdmin.mockResolvedValue(undefined);
  mocks.requireWorkspaceRead.mockResolvedValue(undefined);
  const { row } = fixture();
  mocks.loadConnection.mockResolvedValue(row);
});

describe("import source creation replay authority", () => {
  it("rechecks live authority and verifies the current row before preserving a valid receipt", async () => {
    const { input, receipt } = fixture();
    await expect(
      revalidateCreateSourceConnectionReplay(context(input), receipt),
    ).resolves.toBeUndefined();

    expect(mocks.requireAdmin).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "POST /api/import-sources",
    );
    expect(mocks.requireWorkspaceRead).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "workspace-1",
    );
    expect(mocks.loadConnection).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      "source-1",
      "workspace-1",
    );
    expect(mocks.tx.insert).not.toHaveBeenCalled();
    expect(mocks.tx.update).not.toHaveBeenCalled();
    expect(mocks.tx.delete).not.toHaveBeenCalled();
  });

  it("reconstructs a bounded reference after live authority and exact source binding", async () => {
    const { input, liveReceipt, reference } = fixture();
    const resolved = await revalidateCreateSourceConnectionReplay(
      context(input),
      reference,
    );

    expect(resolved).toEqual(liveReceipt);
    expect(JSON.stringify(resolved)).toBe(JSON.stringify(liveReceipt));
    expect(mocks.requireAdmin).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "POST /api/import-sources",
    );
    expect(mocks.requireWorkspaceRead).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "workspace-1",
    );
    expect(mocks.loadConnection).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      "source-1",
      "workspace-1",
    );
    expect(mocks.tx.insert).not.toHaveBeenCalled();
    expect(mocks.tx.update).not.toHaveBeenCalled();
    expect(mocks.tx.delete).not.toHaveBeenCalled();
  });

  it("fails closed when a bounded reference no longer binds the request, row, or exact response", async () => {
    const { input, reference, row, storedConfig } = fixture();
    for (const mismatch of [
      { ...input, workspaceId: "workspace-2" },
      { ...input, pluginId: "import.mcp" },
      { ...input, name: "renamed.csv" },
      { ...input, credential: undefined },
    ]) {
      await expectUnavailable(
        revalidateCreateSourceConnectionReplay(context(mismatch), reference),
      );
    }
    mocks.loadConnection.mockResolvedValueOnce(null);
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), {
        ...reference,
        sourceId: "source-2",
      }),
    );
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), {
        ...reference,
        responseSha256: "0".repeat(64),
      }),
    );
    mocks.loadConnection.mockResolvedValue({
      ...row,
      configJson: JSON.stringify({
        ...storedConfig,
        nested: { changed: true },
      }),
    });
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), reference),
    );
  });

  it("keeps an authority loss as a denial instead of serving the parked receipt", async () => {
    const { input, receipt } = fixture();
    mocks.requireWorkspaceRead.mockRejectedValue(
      new HTTPException(403, { message: "Forbidden" }),
    );
    await expect(
      revalidateCreateSourceConnectionReplay(context(input), receipt),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.loadConnection).not.toHaveBeenCalled();
    expect(mocks.tx.insert).not.toHaveBeenCalled();
  });

  it("fails closed when the parked response is not a receipt object", async () => {
    const { input } = fixture();
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), undefined),
    );
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), "not json"),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("fails closed when the replayed request facts no longer match the receipt", async () => {
    const { input, receipt } = fixture();
    const mismatches = [
      { ...input, workspaceId: "workspace-2" },
      { ...input, pluginId: "import.mcp" },
      { ...input, name: "renamed.csv" },
      { ...input, credential: undefined },
    ];

    for (const mismatch of mismatches) {
      await expectUnavailable(
        revalidateCreateSourceConnectionReplay(context(mismatch), receipt),
      );
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("fails closed when any current source row fact no longer matches the receipt", async () => {
    const { input, receipt, row, storedConfig } = fixture();
    const mismatches = [
      { ...row, workspaceId: "workspace-2" },
      { ...row, pluginId: "import.mcp" },
      { ...row, name: "renamed.csv" },
      {
        ...row,
        configJson: JSON.stringify({
          ...storedConfig,
          nested: { changed: true },
        }),
      },
      { ...row, configJson: "not json" },
      { ...row, configJson: "[]" },
      { ...row, hasCredential: false },
      { ...row, readOnly: false },
      { ...row, createdAt: new Date("2026-12-19T08:30:00.001Z") },
    ];

    for (const mismatch of mismatches) {
      mocks.loadConnection.mockResolvedValue(mismatch);
      await expectUnavailable(
        revalidateCreateSourceConnectionReplay(context(input), receipt),
      );
    }
  });

  it("fails closed when the current source row is missing", async () => {
    const { input, receipt } = fixture();
    mocks.loadConnection.mockResolvedValue(null);
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), receipt),
    );
  });

  it("rejects a receipt that smuggles inline source contents or secret-shaped config back into the response", async () => {
    const { input, receipt } = fixture();
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), {
        ...receipt,
        config: { ...receipt.config, csvText },
      }),
    );
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), {
        ...receipt,
        config: { ...receipt.config, accessToken: "synthetic-token" },
      }),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a receipt whose credential or read-only facts do not match the request", async () => {
    const { input, receipt } = fixture();
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), {
        ...receipt,
        hasCredential: false,
      }),
    );
    await expectUnavailable(
      revalidateCreateSourceConnectionReplay(context(input), {
        ...receipt,
        readOnly: false,
      }),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("loads the current source row through a shared row lock", async () => {
    const repository = await vi.importActual<
      typeof import("../../../../apps/api/src/imports/engine/source-replay.repository")
    >("../../../../apps/api/src/imports/engine/source-replay.repository");
    const { row } = fixture();
    const limit = vi.fn(async () => [row]);
    const forShare = vi.fn(() => ({ limit }));
    const where = vi.fn(() => ({ for: forShare }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn((_selection: Record<string, unknown>) => ({ from }));

    await expect(
      repository.loadSourceCreateReplayConnection(
        { select } as never,
        "source-1",
        "workspace-1",
      ),
    ).resolves.toEqual(row);
    expect(Object.keys(select.mock.calls[0]?.[0] ?? {})).toEqual([
      "id",
      "workspaceId",
      "pluginId",
      "name",
      "configJson",
      "hasCredential",
      "readOnly",
      "createdAt",
    ]);
    expect(forShare).toHaveBeenCalledExactlyOnceWith("share");
    expect(limit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
