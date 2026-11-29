import { afterEach, describe, expect, it, vi } from "vitest";
import { getDueDateStatus, isTaskCompleted } from "./due-date-status";

const YESTERDAY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
const TOMORROW = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
const NEXT_MONTH = new Date(
  Date.now() + 30 * 24 * 60 * 60 * 1000,
).toISOString();

describe("getDueDateStatus", () => {
  it("flags overdue and due-soon dates for open tasks", () => {
    expect(getDueDateStatus(YESTERDAY)).toBe("overdue");
    expect(getDueDateStatus(TOMORROW)).toBe("due-soon");
    expect(getDueDateStatus(NEXT_MONTH)).toBe("far-future");
    expect(getDueDateStatus(null)).toBe("no-due-date");
  });

  it("accepts a parsed date so card rendering can reuse its date value", () => {
    const dueDate = new Date(TOMORROW);
    expect(getDueDateStatus(dueDate)).toBe(getDueDateStatus(TOMORROW));
  });

  it("never warns about a completed task, however overdue", () => {
    expect(getDueDateStatus(YESTERDAY, true)).toBe("far-future");
    expect(getDueDateStatus(TOMORROW, true)).toBe("far-future");
  });
});

describe("getDueDateStatus at the reminder boundary", () => {
  afterEach(() => vi.useRealTimers());

  it("is overdue from the due instant, in step with the overdue reminder", () => {
    vi.useFakeTimers({ now: new Date("2026-10-01T20:00:00.000Z") });
    expect(getDueDateStatus("2026-10-01T00:00:00.000Z")).toBe("overdue");
    expect(getDueDateStatus("2026-10-01T20:00:00.000Z")).toBe("overdue");
    expect(getDueDateStatus("2026-10-01T20:00:00.001Z")).toBe("due-soon");
    expect(getDueDateStatus("2026-10-04T20:00:00.000Z")).toBe("due-soon");
    expect(getDueDateStatus("2026-10-04T20:00:00.001Z")).toBe("far-future");
  });
});

describe("isTaskCompleted", () => {
  const columns = [
    { slug: "to-do", isFinal: false },
    { slug: "shipped", isFinal: true },
  ];

  it("uses the column isFinal flag when columns are available", () => {
    expect(isTaskCompleted("shipped", columns)).toBe(true);
    expect(isTaskCompleted("to-do", columns)).toBe(false);
  });

  it("does not assume a column named done is final", () => {
    expect(isTaskCompleted("done", [{ slug: "done", isFinal: false }])).toBe(
      false,
    );
  });

  it("falls back to the slug when columns are not loaded", () => {
    expect(isTaskCompleted("done")).toBe(true);
    expect(isTaskCompleted("archived")).toBe(true);
    expect(isTaskCompleted("in-progress")).toBe(false);
    expect(isTaskCompleted("done", [])).toBe(true);
  });

  // The public views hold the column, so they must not take the slug path: a
  // project whose final column is named anything else warned on finished tasks.
  it("resolves a final column that is not named done", () => {
    const columns = [
      { slug: "in-progress", isFinal: false },
      { slug: "shipped", isFinal: true },
    ];

    expect(isTaskCompleted("shipped", columns)).toBe(true);
    expect(
      getDueDateStatus(YESTERDAY, isTaskCompleted("shipped", columns)),
    ).toBe("far-future");
    expect(getDueDateStatus(YESTERDAY, isTaskCompleted("shipped"))).toBe(
      "overdue",
    );
  });
});
