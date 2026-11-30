import { Cron, CronPattern } from "croner";

/**
 * Day 29-31 limited to some months (leap day, day 31 every second month) has an irregular calendar. Croner 10
 * could not walk those backwards and Croner 11 can without a bound, so they keep the contract's
 * fixed forward search: five years back, at most ten occurrences.
 */
function irregularCalendar(pattern: string): boolean {
  const p = new CronPattern(pattern, "UTC");
  return p.starDOW && p.day.slice(28).includes(1) && p.month.some((on) => !on);
}

/** One catch-up occurrence, never a replay of every missed window. */
export function scheduleOccurrence(pattern: string, now: Date): Date | null {
  let cron: Cron | undefined;
  try {
    cron = new Cron(pattern, { paused: true, timezone: "UTC" });
    if (!irregularCalendar(pattern))
      return (
        cron.previousRuns(
          1,
          new Date(Math.floor(now.getTime() / 60_000) * 60_000 + 1000),
        )[0] ?? null
      );
    const start = new Date(now);
    start.setUTCFullYear(start.getUTCFullYear() - 5);
    let at = cron.nextRun(start);
    let latest: Date | null = null;
    for (let i = 0; at && at <= now && i < 10; i++) {
      latest = at;
      at = cron.nextRun(at);
    }
    return at && at <= now ? null : latest;
  } catch {
    return null;
  } finally {
    cron?.stop();
  }
}
