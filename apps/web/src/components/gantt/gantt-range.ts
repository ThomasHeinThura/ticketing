import {
  addDays,
  addMonths,
  eachDayOfInterval,
  endOfWeek,
  startOfDay,
  startOfWeek,
  subDays,
} from "date-fns";

type Span = { start: Date; end: Date };

/**
 * The day columns of the project Timeline: week-aligned around every dated task and milestone
 * within 36 months of today, padded so bars can be moved past the current first and last date.
 * Spans wholly outside that window never set the bounds; with nothing inside it the grid falls
 * back to the weeks around today.
 */
export function buildGanttDays(
  spans: Span[],
  weekStartsOn: 0 | 1 | 2 | 3 | 4 | 5 | 6,
  now = new Date(),
): Date[] {
  const today = startOfDay(now);
  const min = addMonths(today, -36);
  const max = addMonths(today, 36);
  const clamp = (date: Date) =>
    startOfDay(date < min ? min : date > max ? max : date);
  const visible = spans.filter(({ start, end }) => end >= min && start <= max);
  const times = visible.length
    ? visible.flatMap(({ start, end }) => [
        clamp(start).getTime(),
        clamp(end).getTime(),
      ])
    : [today.getTime()];
  return eachDayOfInterval({
    start: clamp(
      subDays(
        startOfWeek(
          times.reduce((a, b) => Math.min(a, b)),
          { weekStartsOn },
        ),
        7,
      ),
    ),
    end: clamp(
      addDays(
        endOfWeek(
          times.reduce((a, b) => Math.max(a, b)),
          { weekStartsOn },
        ),
        28,
      ),
    ),
  });
}
