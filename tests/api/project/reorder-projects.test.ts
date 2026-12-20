import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  existing: [] as Array<{ id: string; position: number }>,
  rows: [] as unknown[],
  updates: [] as Array<{ id: string; position: number }>,
  executions: 0,
  completions: [] as Array<Record<string, unknown>>,
  failCompletion: false,
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    transaction: async (
      run: (tx: {
        execute: () => Promise<unknown>;
        select: () => {
          from: () => {
            where: () => { orderBy: () => Promise<unknown[]> };
          };
        };
        update: () => {
          set: (values: { position: number }) => {
            where: () => Promise<unknown>;
          };
        };
        query: {
          projectTable: { findMany: () => Promise<unknown[]> };
        };
      }) => unknown,
    ) =>
      run({
        execute: async () => {
          mocks.executions += 1;
          return [];
        },
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: async () => mocks.existing,
            }),
          }),
        }),
        update: () => ({
          set: (values: { position: number }) => ({
            where: async () => {
              mocks.updates.push({ id: "", position: values.position });
              return [];
            },
          }),
        }),
        query: {
          projectTable: {
            findMany: async () => mocks.rows,
          },
        },
      }),
  },
}));

vi.mock("../../../apps/api/src/middleware/idempotency.repository", () => ({
  completeIdempotentWrite: async (
    _tx: unknown,
    reservation: unknown,
    result: unknown,
  ) => {
    mocks.completions.push({ reservation, result });
    if (mocks.failCompletion) throw new Error("receipt write failed");
  },
}));

import reorderProjects from "../../../apps/api/src/project/controllers/reorder-projects";

const reservation = {
  actorType: "api_key" as const,
  actorId: "key-1",
  key: "reorder-1",
  token: "reservation-1",
  ttlMs: 86_400_000,
  completedInTransaction: false,
};

function seedRows(count: number, positionOffset = 0) {
  mocks.existing = Array.from({ length: count }, (_, index) => ({
    id: `p-${index}`,
    position: index + positionOffset,
  }));
  mocks.rows = mocks.existing;
}

beforeEach(() => {
  mocks.existing = [];
  mocks.rows = [];
  mocks.updates = [];
  mocks.executions = 0;
  mocks.completions = [];
  mocks.failCompletion = false;
});

describe("reorderProjects bulk boundary and replay receipt", () => {
  it("rejects more than 50 effective writes for a key before any update or receipt write", async () => {
    seedRows(60, 100);

    await expect(
      reorderProjects(
        "workspace-1",
        [
          { id: "p-0", position: 0 },
          { id: "p-1", position: 1 },
        ],
        mocks.existing.map((row) => row.id),
        reservation,
        { enforceKeyBulkLimit: true },
      ),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("project_reorder_exceeds_key_limit"),
    });
    expect(mocks.updates).toEqual([]);
    expect(mocks.completions).toEqual([]);
  });

  it("rejects more than 50 submitted projects for a key even when positions are compact", async () => {
    seedRows(51);

    await expect(
      reorderProjects(
        "workspace-1",
        mocks.existing.map((row, position) => ({ id: row.id, position })),
        mocks.existing.map((row) => row.id),
        reservation,
        { enforceKeyBulkLimit: true },
      ),
    ).rejects.toMatchObject({ status: 422 });
    expect(mocks.updates).toEqual([]);
    expect(mocks.completions).toEqual([]);
  });

  it("allows a small compact-position swap in a workspace with more than 50 projects", async () => {
    seedRows(60);

    const rows = await reorderProjects(
      "workspace-1",
      [
        { id: "p-1", position: 0 },
        { id: "p-0", position: 1 },
      ],
      mocks.existing.map((row) => row.id),
      reservation,
      { enforceKeyBulkLimit: true },
    );

    expect(rows).toBe(mocks.rows);
    expect(mocks.updates.map((row) => row.position)).toEqual([0, 1]);
    expect(mocks.completions).toHaveLength(1);
    expect(mocks.completions[0]?.result).toEqual({
      __kind: "project_reorder_replay",
      workspaceId: "workspace-1",
      requestedOrder: ["p-1", "p-0"],
    });
    expect(
      Buffer.byteLength(JSON.stringify(mocks.completions[0]?.result)),
    ).toBeLessThan(160);
  });

  it("does not apply the key bulk limit when the caller is a browser session", async () => {
    seedRows(60, 100);

    await reorderProjects(
      "workspace-1",
      [
        { id: "p-0", position: 0 },
        { id: "p-1", position: 1 },
      ],
      mocks.existing.map((row) => row.id),
      reservation,
      { enforceKeyBulkLimit: false },
    );

    expect(mocks.updates).toHaveLength(60);
    expect(mocks.completions).toHaveLength(1);
  });

  it("propagates replay receipt failure from inside the transaction", async () => {
    seedRows(2);
    mocks.failCompletion = true;

    await expect(
      reorderProjects(
        "workspace-1",
        [
          { id: "p-1", position: 0 },
          { id: "p-0", position: 1 },
        ],
        ["p-0", "p-1"],
        reservation,
        { enforceKeyBulkLimit: true },
      ),
    ).rejects.toThrow("receipt write failed");
    expect(mocks.updates).toHaveLength(2);
    expect(mocks.completions).toHaveLength(1);
  });
});
