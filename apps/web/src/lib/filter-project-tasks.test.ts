import { afterEach, describe, expect, it, vi } from "vitest";
import { filterProjectTasks } from "./filter-project-tasks";
import { DUE_DATE_FILTER_VALUES } from "./project-board-search";

describe("filterProjectTasks due-this-week", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("keeps a Monday due date (stored at UTC midnight) in its week west of UTC", () => {
    vi.stubEnv("TZ", "America/New_York");
    // Wednesday 7 Oct 2026; Monday-first week is Oct 5-11.
    vi.useFakeTimers({ now: new Date("2026-10-07T16:00:00.000Z") });
    const tasks = [
      { id: "monday", dueDate: "2026-10-05T00:00:00.000Z" },
      { id: "sunday-before", dueDate: "2026-10-04T00:00:00.000Z" },
    ];
    const result = filterProjectTasks(tasks as never, {
      filters: { dueDate: [DUE_DATE_FILTER_VALUES.dueThisWeek] } as never,
      weekStartsOn: 1,
      timeZone: "UTC",
    });
    expect(result.map((task) => task.id)).toEqual(["monday"]);
  });

  it("matches the instance-zone day: Sunday 18:00Z is Monday in Tokyo", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    // Wednesday 7 Oct 2026; Monday-first week is Oct 5-11.
    vi.useFakeTimers({ now: new Date("2026-10-07T03:00:00.000Z") });
    const result = filterProjectTasks(
      [{ id: "monday", dueDate: "2026-10-04T18:00:00.000Z" }] as never,
      {
        filters: { dueDate: [DUE_DATE_FILTER_VALUES.dueThisWeek] } as never,
        weekStartsOn: 1,
        timeZone: "Asia/Tokyo",
      },
    );
    expect(result.map((task) => task.id)).toEqual(["monday"]);
  });
});
