import { afterEach, describe, expect, it, vi } from "vitest";
import { filterProjectTasks } from "./filter-project-tasks";
import { DUE_DATE_FILTER_VALUES } from "./project-board-search";

describe("filterProjectTasks due-this-week", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it("keeps a Monday due date (stored at UTC midnight) in its week west of UTC", () => {
    process.env.TZ = "America/New_York";
    // Wednesday 7 Oct 2026; Monday-first week is Oct 5-11.
    vi.useFakeTimers({ now: new Date("2026-10-07T16:00:00.000Z") });
    const tasks = [
      { id: "monday", dueDate: "2026-10-05T00:00:00.000Z" },
      { id: "sunday-before", dueDate: "2026-10-04T00:00:00.000Z" },
    ];
    const result = filterProjectTasks(tasks as never, {
      filters: { dueDate: [DUE_DATE_FILTER_VALUES.dueThisWeek] } as never,
      weekStartsOn: 1,
    });
    expect(result.map((task) => task.id)).toEqual(["monday"]);
  });
});
