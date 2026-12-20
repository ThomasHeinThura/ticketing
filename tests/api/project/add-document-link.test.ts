import { beforeEach, describe, expect, it, vi } from "vitest";

const created = {
  id: "dl-1",
  projectId: "project-1",
  url: "https://docs.example.test/contract.pdf",
  title: "Signed contract",
  kind: "contract",
  description: null,
  customerVisible: false,
  createdAt: new Date("2026-12-19T00:00:00.000Z"),
  updatedAt: new Date("2026-12-19T00:00:00.000Z"),
};

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  auditPayloads: [] as Array<Record<string, unknown>>,
  completions: [] as Array<Record<string, unknown>>,
  values: [] as Array<Record<string, unknown>>,
  failCompletion: false,
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    transaction: async (
      run: (tx: {
        insert: () => {
          values: (values: Record<string, unknown>) => {
            returning: () => Promise<unknown[]>;
          };
        };
      }) => unknown,
    ) => {
      mocks.calls.push("transaction");
      return run({
        insert: () => {
          mocks.calls.push("insert");
          return {
            values: (values: Record<string, unknown>) => {
              mocks.calls.push("values");
              mocks.values.push(values);
              return {
                returning: async () => {
                  mocks.calls.push("returning");
                  return [created];
                },
              };
            },
          };
        },
      });
    },
  },
}));

vi.mock("../../../apps/api/src/database/schema", () => ({
  documentLinkTable: {},
}));

vi.mock("../../../apps/api/src/audit/audit-writer", () => ({
  appendAuditLog: async (_tx: unknown, payload: Record<string, unknown>) => {
    mocks.calls.push("audit");
    mocks.auditPayloads.push(payload);
  },
}));

vi.mock("../../../apps/api/src/project/require-active-project", () => ({
  requireActiveProject: async () => {
    mocks.calls.push("project");
  },
}));

vi.mock("../../../apps/api/src/middleware/idempotency.repository", () => ({
  completeIdempotentWrite: async (
    _tx: unknown,
    reservation: unknown,
    result: unknown,
  ) => {
    mocks.calls.push("complete");
    mocks.completions.push({ reservation, result });
    if (mocks.failCompletion) throw new Error("receipt write failed");
  },
}));

import addDocumentLink from "../../../apps/api/src/project/controllers/add-document-link";

const input = {
  url: created.url,
  title: created.title,
  kind: "contract" as const,
  description: "   ",
  customerVisible: false,
};
const actor = {
  actorId: "person-1",
  actorType: "api_key" as const,
  apiKeyId: "key-1",
};
const reservation = {
  actorType: "api_key" as const,
  actorId: "key-1",
  key: "document-link-create-1",
  token: "reservation-1",
  ttlMs: 86_400_000,
  completedInTransaction: false,
};

beforeEach(() => {
  mocks.calls = [];
  mocks.auditPayloads = [];
  mocks.completions = [];
  mocks.values = [];
  mocks.failCompletion = false;
});

describe("addDocumentLink replay completion", () => {
  it("audits first and completes the bounded receipt inside the same transaction", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const result = await addDocumentLink(
        "project-1",
        "workspace-1",
        input,
        actor,
        reservation,
      );
      expect(result).toBe(created);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.calls).toEqual([
      "transaction",
      "project",
      "insert",
      "values",
      "returning",
      "audit",
      "complete",
    ]);
    expect(mocks.values[0]).toMatchObject({
      projectId: "project-1",
      url: input.url,
      title: input.title,
      kind: "contract",
      description: null,
      customerVisible: false,
    });
    expect(mocks.auditPayloads[0]).toMatchObject({
      actorId: actor.actorId,
      actorType: "api_key",
      apiKeyId: actor.apiKeyId,
      workspaceId: "workspace-1",
      projectId: "project-1",
      action: "document_link.created",
      entityType: "document_link",
      entityId: created.id,
      before: null,
      after: { kind: "contract", customerVisible: false },
    });
    expect(JSON.stringify(mocks.auditPayloads[0]?.after)).not.toContain(
      input.url,
    );
    expect(JSON.stringify(mocks.auditPayloads[0]?.after)).not.toContain(
      input.title,
    );
    expect(mocks.completions[0]).toEqual({ reservation, result: created });
  });

  it("propagates a receipt-completion failure from inside the transaction", async () => {
    mocks.failCompletion = true;
    await expect(
      addDocumentLink("project-1", "workspace-1", input, actor, reservation),
    ).rejects.toThrow("receipt write failed");
    expect(mocks.calls.at(-1)).toBe("complete");
    expect(mocks.calls).toContain("audit");
  });
});
