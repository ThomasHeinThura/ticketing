import { describe, expect, it } from "vitest";
import {
  parseTaskDate,
  toScheduledTask,
  toScheduledTasks,
} from "./task-schedule";

/** The local calendar day of a schedule date. */
function day(value: Date | null | undefined) {
  if (!value) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

function task(id: string, startDate: string | null, dueDate: string | null) {
  return { id, startDate, dueDate };
}

describe("parseTaskDate", () => {
  it("returns null for empty and unparseable values", () => {
    expect(parseTaskDate(null)).toBeNull();
    expect(parseTaskDate(undefined)).toBeNull();
    expect(parseTaskDate("")).toBeNull();
    expect(parseTaskDate("not-a-date")).toBeNull();
  });

  it.each(["America/New_York", "Pacific/Kiritimati", "UTC"])(
    "keeps the stored UTC calendar day in %s",
    (tz) => {
      const originalTz = process.env.TZ;
      process.env.TZ = tz;
      try {
        expect(day(parseTaskDate("2026-10-01T00:00:00.000Z"))).toBe(
          "2026-10-01",
        );
        expect(day(parseTaskDate("2026-10-01T23:30:00.000Z"))).toBe(
          "2026-10-01",
        );
      } finally {
        if (originalTz === undefined) delete process.env.TZ;
        else process.env.TZ = originalTz;
      }
    },
  );

  it("parses an ISO string", () => {
    expect(day(parseTaskDate("2026-08-13T00:00:00.000Z"))).toBe("2026-08-13");
  });
});

describe("toScheduledTask", () => {
  it("falls back to the due date when only a due date exists", () => {
    const scheduled = toScheduledTask(
      task("a", null, "2026-08-13T00:00:00.000Z"),
    );

    expect(day(scheduled?.scheduleStart)).toBe("2026-08-13");
    expect(day(scheduled?.scheduleEnd)).toBe("2026-08-13");
  });

  it("falls back to the start date when only a start date exists", () => {
    const scheduled = toScheduledTask(
      task("a", "2026-08-10T00:00:00.000Z", null),
    );

    expect(day(scheduled?.scheduleStart)).toBe("2026-08-10");
    expect(day(scheduled?.scheduleEnd)).toBe("2026-08-10");
  });

  it("drops a task with neither date", () => {
    expect(toScheduledTask(task("a", null, null))).toBeNull();
  });

  it("drops a task whose only date is unparseable", () => {
    expect(toScheduledTask(task("a", "nonsense", null))).toBeNull();
  });

  it("swaps a reversed range instead of dropping it", () => {
    const scheduled = toScheduledTask(
      task("a", "2026-08-20T00:00:00.000Z", "2026-08-10T00:00:00.000Z"),
    );

    expect(day(scheduled?.scheduleStart)).toBe("2026-08-10");
    expect(day(scheduled?.scheduleEnd)).toBe("2026-08-20");
  });

  it("preserves the other task fields", () => {
    const scheduled = toScheduledTask({
      id: "a",
      startDate: "2026-08-10T00:00:00.000Z",
      dueDate: null,
      title: "Ship it",
    });

    expect(scheduled?.id).toBe("a");
    expect(scheduled?.title).toBe("Ship it");
  });
});

describe("toScheduledTasks", () => {
  const source = {
    columns: [
      {
        tasks: [
          task("late", "2026-08-20T00:00:00.000Z", "2026-08-22T00:00:00.000Z"),
          task("undated", null, null),
        ],
      },
      {
        tasks: [
          task("early", "2026-08-01T00:00:00.000Z", "2026-08-03T00:00:00.000Z"),
        ],
      },
    ],
    plannedTasks: [
      task("planned", "2026-08-10T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
    ],
  };

  it("flattens columns and planned tasks, sorted by start date", () => {
    expect(toScheduledTasks(source).map((entry) => entry.id)).toEqual([
      "early",
      "planned",
      "late",
    ]);
  });

  it("returns an empty list for missing data", () => {
    expect(toScheduledTasks(undefined)).toEqual([]);
    expect(toScheduledTasks(null)).toEqual([]);
    expect(toScheduledTasks({ columns: [], plannedTasks: [] })).toEqual([]);
  });
});
