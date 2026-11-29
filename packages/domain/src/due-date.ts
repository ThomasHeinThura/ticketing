/**
 * The one rule for "overdue": a due date at or before `now`. The reminder scan
 * (`work_item.overdue`) and the due-date badge both use it, so a badge never
 * lags the reminder. Compares instants, never rounded days.
 */
export function isPastDue(dueDate: Date, now: Date): boolean {
  return dueDate.getTime() <= now.getTime();
}
