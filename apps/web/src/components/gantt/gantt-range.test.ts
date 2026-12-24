import { addMonths, differenceInCalendarDays } from "date-fns";
import { describe, expect, it } from "vitest";
import { buildGanttDays } from "./gantt-range";

const NOW = new Date(2026, 7, 31, 15, 30);
const day = (y: number, m: number, d: number) => {
  const date = new Date(y, m - 1, d);
  return { start: date, end: date };
};
const isAscending = (days: Date[]) =>
  days.every((d, i) => i === 0 || d > (days[i - 1] as Date));

describe("buildGanttDays", () => {
  it.each([
    ["past-only", [day(2015, 1, 2)]],
    ["future-only", [day(2040, 1, 2)]],
    ["empty", []],
  ])("falls back to the weeks around today for %s work", (_name, spans) => {
    const days = buildGanttDays(spans, 1, NOW);
    expect(isAscending(days)).toBe(true);
    expect(days.length).toBeLessThan(60);
    expect(days.some((d) => differenceInCalendarDays(d, NOW) === 0)).toBe(true);
  });

  it("caps a span that crosses the window and ignores work outside it", () => {
    const days = buildGanttDays(
      [
        { start: new Date(2010, 0, 1), end: new Date(2050, 0, 1) },
        day(2000, 1, 1),
      ],
      1,
      NOW,
    );
    expect(isAscending(days)).toBe(true);
    expect(differenceInCalendarDays(days[0] as Date, addMonths(NOW, -36))).toBe(
      0,
    );
    expect(
      differenceInCalendarDays(days.at(-1) as Date, addMonths(NOW, 36)),
    ).toBe(0);
  });

  it("extends to a milestone after the last task", () => {
    const days = buildGanttDays([day(2026, 9, 1), day(2027, 3, 1)], 1, NOW);
    expect((days.at(-1) as Date) > new Date(2027, 2, 1)).toBe(true);
  });
});
