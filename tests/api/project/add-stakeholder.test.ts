import { beforeEach, describe, expect, it, vi } from "vitest";

const created = {
  id: "stakeholder-1",
  projectId: "project-1",
  personId: "person-1",
  role: "Escalation owner",
  escalationOrder: 0,
  escalationWaitMinutes: 30,
  active: true,
  createdAt: new Date("2026-12-20T00:00:00.000Z"),
  updatedAt: new Date("2026-12-20T00:00:00.000Z"),
};

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  completions: [] as Array<Record<string, unknown>>,
  failCompletion: false,
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    transaction: async (
      run: (tx: {
        select: () => {
          from: () => {
            innerJoin: () => {
              where: () => { limit: () => Promise<unknown[]> };
            };
          };
        };
        insert: () => {
          values: () => { returning: () => Promise<unknown[]> };
        };
      }) => unknown,
    ) => {
      mocks.calls.push("transaction");
      return run({
        select: () => {
          mocks.calls.push("select");
          return {
            from: () => {
              mocks.calls.push("from");
              return {
                innerJoin: () => {
                  mocks.calls.push("innerJoin");
                  return {
                    where: () => {
                      mocks.calls.push("where");
                      return {
                        limit: async () => {
                          mocks.calls.push("limit");
                          return [{ id: "person-1" }];
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
        insert: () => {
          mocks.calls.push("insert");
          return {
            values: () => {
              mocks.calls.push("values");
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
  personTable: {},
  stakeholderTable: {},
  workspaceTable: {},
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

import addStakeholder from "../../../apps/api/src/project/controllers/add-stakeholder";

const input = {
  personId: "person-1",
  role: "Escalation owner",
  escalationOrder: 0,
  escalationWaitMinutes: 30,
};
const reservation = {
  actorType: "api_key" as const,
  actorId: "key-1",
  key: "stakeholder-create-1",
  token: "reservation-1",
  ttlMs: 86_400_000,
  completedInTransaction: false,
};

beforeEach(() => {
  mocks.calls = [];
  mocks.completions = [];
  mocks.failCompletion = false;
});

describe("addStakeholder replay completion", () => {
  it("completes the created receipt inside the mutation transaction", async () => {
    const result = await addStakeholder(
      "project-1",
      "workspace-1",
      input,
      reservation,
    );

    expect(result).toBe(created);
    expect(mocks.calls).toEqual([
      "transaction",
      "project",
      "select",
      "from",
      "innerJoin",
      "where",
      "limit",
      "insert",
      "values",
      "returning",
      "complete",
    ]);
    expect(mocks.completions[0]).toEqual({ reservation, result: created });
  });

  it("propagates a receipt-completion failure from inside the transaction", async () => {
    mocks.failCompletion = true;

    await expect(
      addStakeholder("project-1", "workspace-1", input, reservation),
    ).rejects.toThrow("receipt write failed");
    expect(mocks.calls.at(-1)).toBe("complete");
  });
});
