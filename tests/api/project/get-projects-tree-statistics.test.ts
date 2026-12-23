import { describe, expect, it } from "vitest";
import {
  aggregateVisibleTreeStatistics,
  projectCompletionPercentage,
} from "../../../apps/api/src/project/controllers/get-projects";

describe("projectCompletionPercentage", () => {
  it.each([
    [0, 0, 0],
    [0, 1, 0],
    [1, 1, 100],
    [199, 200, 99],
    [1, 3, 33],
  ])(
    "caps incomplete work while reserving 100 for no open rows (%i/%i -> %i)",
    (completed, total, expected) => {
      expect(projectCompletionPercentage(completed, total)).toBe(expected);
    },
  );

  it("keeps a cancelled-only project at zero because cancelled rows left the denominator", () => {
    expect(projectCompletionPercentage(0, 0)).toBe(0);
  });
});

describe("aggregateVisibleTreeStatistics (PR-5)", () => {
  it("keeps open due dates with incomplete statistics and non-negative totals", () => {
    const dueDate = new Date("2026-12-01T00:00:00.000Z");
    const rows = new Map([
      [
        "root",
        {
          totalTasks: 1,
          completedTasks: 0,
          openTasks: 1,
          completionPercentage: 0,
          dueDate,
        },
      ],
      [
        "child",
        {
          totalTasks: 0,
          completedTasks: 0,
          openTasks: 0,
          completionPercentage: 0,
          dueDate: null,
        },
      ],
    ]);
    const result = aggregateVisibleTreeStatistics(
      new Map([["root", ["root", "child"]]]),
      ["root", "child"],
      rows,
    );
    for (const statistics of result.values()) {
      expect(statistics.totalTasks).toBeGreaterThanOrEqual(0);
      expect(
        Boolean(statistics.completionPercentage === 100 && statistics.dueDate),
      ).toBe(false);
    }
  });

  it("aggregates root and readable descendants with exact completed counts", () => {
    const dueDate = new Date("2026-10-20T00:00:00.000Z");
    const result = aggregateVisibleTreeStatistics(
      new Map([
        ["root", ["root", "child", "grandchild", "hidden-child"]],
        ["child", ["child", "grandchild"]],
      ]),
      ["root", "child", "grandchild"],
      new Map([
        [
          "root",
          {
            totalTasks: 3,
            completedTasks: 1,
            openTasks: 2,
            completionPercentage: 33,
            dueDate: null,
          },
        ],
        [
          "child",
          {
            totalTasks: 2,
            completedTasks: 1,
            openTasks: 1,
            completionPercentage: 50,
            dueDate,
          },
        ],
        [
          "grandchild",
          {
            totalTasks: 1,
            completedTasks: 1,
            openTasks: 0,
            completionPercentage: 100,
            dueDate: null,
          },
        ],
      ]),
    );

    expect(result.get("root")).toEqual({
      totalTasks: 6,
      completionPercentage: 50,
      dueDate,
    });
    expect(result.get("child")).toEqual({
      totalTasks: 3,
      completionPercentage: 67,
      dueDate,
    });
  });

  it("omits the aggregate when there is no eligible descendant", () => {
    const result = aggregateVisibleTreeStatistics(
      new Map([["root", ["root", "hidden-child"]]]),
      ["root"],
      new Map([
        [
          "root",
          {
            totalTasks: 2,
            completedTasks: 1,
            openTasks: 1,
            completionPercentage: 50,
            dueDate: null,
          },
        ],
      ]),
    );

    expect(result.has("root")).toBe(false);
  });

  it("does not include project IDs outside the subtree or readable set", () => {
    const result = aggregateVisibleTreeStatistics(
      new Map([["root", ["root", "child"]]]),
      ["root", "child", "foreign"],
      new Map([
        [
          "root",
          {
            totalTasks: 1,
            completedTasks: 0,
            openTasks: 1,
            completionPercentage: 0,
            dueDate: null,
          },
        ],
        [
          "child",
          {
            totalTasks: 2,
            completedTasks: 2,
            openTasks: 0,
            completionPercentage: 100,
            dueDate: null,
          },
        ],
        [
          "foreign",
          {
            totalTasks: 100,
            completedTasks: 100,
            openTasks: 0,
            completionPercentage: 100,
            dueDate: new Date("2020-01-01T00:00:00.000Z"),
          },
        ],
      ]),
    );

    expect(result.get("root")).toEqual({
      totalTasks: 3,
      completionPercentage: 67,
      dueDate: null,
    });
  });

  it("caps a visible-tree aggregate at 99 while any open item remains", () => {
    const result = aggregateVisibleTreeStatistics(
      new Map([["root", ["root", "child"]]]),
      ["root", "child"],
      new Map([
        [
          "root",
          {
            totalTasks: 100,
            completedTasks: 99,
            openTasks: 1,
            completionPercentage: 99,
            dueDate: null,
          },
        ],
        [
          "child",
          {
            totalTasks: 100,
            completedTasks: 100,
            openTasks: 0,
            completionPercentage: 100,
            dueDate: null,
          },
        ],
      ]),
    );

    expect(result.get("root")?.completionPercentage).toBe(99);
  });
});
