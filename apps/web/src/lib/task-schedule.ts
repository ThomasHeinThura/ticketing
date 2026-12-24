import { isoToDay } from "./work-item-date";

/**
 * Minimal shape a task needs to be placed on a date-based view. Kept structural
 * rather than tied to `Task` so both the typed API response and the local
 * `Task` type satisfy it.
 */
export type SchedulableTask = {
  startDate: string | null;
  dueDate: string | null;
};

export type Scheduled<TTask> = TTask & {
  scheduleStart: Date;
  scheduleEnd: Date;
};

export type ScheduleSource<TTask> = {
  columns: Array<{ tasks: TTask[] }>;
  plannedTasks: TTask[];
};

/** Pass the instance time zone for a due date, so schedules agree with the due-date fields. */
export function parseTaskDate(
  value: string | null | undefined,
  timeZone?: string,
) {
  if (!value) return null;
  // Stored dates are UTC calendar days; local midnight of that day keeps the day
  // west of UTC, the same representation the date picker uses.
  const parsed = isoToDay(value, timeZone);
  return !parsed || Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * A task only needs one of the two dates to be schedulable: each side falls
 * back to the other, so a task with just a due date renders as a single day.
 * Reversed ranges are swapped rather than dropped.
 */
export function toScheduledTask<TTask extends SchedulableTask>(
  task: TTask,
  timeZone?: string,
): Scheduled<TTask> | null {
  const parsedStart =
    parseTaskDate(task.startDate) ?? parseTaskDate(task.dueDate, timeZone);
  const parsedEnd =
    parseTaskDate(task.dueDate, timeZone) ?? parseTaskDate(task.startDate);

  if (!parsedStart || !parsedEnd) return null;

  const scheduleStart = parsedStart <= parsedEnd ? parsedStart : parsedEnd;
  const scheduleEnd = parsedEnd >= parsedStart ? parsedEnd : parsedStart;

  return { ...task, scheduleStart, scheduleEnd };
}

/**
 * Flattens the board columns plus planned tasks into a date-sorted list.
 * Archived tasks are intentionally excluded from schedule views.
 */
export function toScheduledTasks<TTask extends SchedulableTask>(
  source: ScheduleSource<TTask> | undefined | null,
  timeZone?: string,
): Array<Scheduled<TTask>> {
  const tasks = [
    ...(source?.columns.flatMap((column) => column.tasks) ?? []),
    ...(source?.plannedTasks ?? []),
  ];

  return tasks
    .map((task) => toScheduledTask(task, timeZone))
    .filter((task): task is Scheduled<TTask> => task !== null)
    .sort(
      (left, right) =>
        left.scheduleStart.getTime() - right.scheduleStart.getTime(),
    );
}
