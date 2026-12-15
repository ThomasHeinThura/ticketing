import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireActiveProject } from "../../../apps/api/src/project/require-active-project";

const mocks = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; archivedAt: Date | null }>,
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => mocks.rows,
        }),
      }),
    }),
  },
}));

describe("requireActiveProject", () => {
  beforeEach(() => {
    mocks.rows = [];
  });

  it("throws 404 when the project is missing or soft-deleted", async () => {
    mocks.rows = [];
    await expect(requireActiveProject("p1", "ws1")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("throws 409 when the project is archived and allowArchived is not set", async () => {
    mocks.rows = [{ id: "p1", archivedAt: new Date("2026-10-01T00:00:00Z") }];
    await expect(requireActiveProject("p1", "ws1")).rejects.toMatchObject({
      status: 409,
    });
  });

  it("allows archived projects when allowArchived is true", async () => {
    mocks.rows = [{ id: "p1", archivedAt: new Date("2026-10-01T00:00:00Z") }];
    await expect(
      requireActiveProject("p1", "ws1", { allowArchived: true }),
    ).resolves.toBeUndefined();
  });

  it("allows active projects", async () => {
    mocks.rows = [{ id: "p1", archivedAt: null }];
    await expect(requireActiveProject("p1", "ws1")).resolves.toBeUndefined();
  });

  it("locks the project row inside a provided transaction when lock is set", async () => {
    const lockSpy = vi.fn(() => ({
      limit: async () => [{ id: "p1", archivedAt: null }],
    }));
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: lockSpy,
            limit: async () => [],
          }),
        }),
      }),
    };
    await expect(
      requireActiveProject("p1", "ws1", {
        tx: tx as never,
        lock: "share",
      }),
    ).resolves.toBeUndefined();
    expect(lockSpy).toHaveBeenCalledWith("share");
  });
});
