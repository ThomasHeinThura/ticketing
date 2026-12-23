import { overdueThresholdInstant } from "@taskdesk/domain";

/**
 * Exact overdue-window predicate after the repository's coarse indexable due-date bound.
 * The regular scan owns thresholds inside `[windowStart, windowEnd]`; a re-armed scan owns
 * only older thresholds, so the two passes stay disjoint even around wide timezone shifts.
 */
export function overdueThresholdInScanWindow({
  dueDate,
  windowStart,
  windowEnd,
  timeZone,
  rearmed = false,
}: {
  dueDate: Date;
  windowStart: Date;
  windowEnd: Date;
  timeZone: string;
  rearmed?: boolean;
}): boolean {
  const threshold = overdueThresholdInstant(dueDate, timeZone).getTime();
  if (rearmed)
    return (
      threshold < windowStart.getTime() && threshold <= windowEnd.getTime()
    );
  return threshold >= windowStart.getTime() && threshold <= windowEnd.getTime();
}
