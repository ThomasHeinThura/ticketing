import { Cron } from "croner";

/** One catch-up occurrence, never a replay of every missed window. */
export function scheduleOccurrence(pattern: string, now: Date): Date | null {
  let cron: Cron | undefined;
  try {
    cron = new Cron(pattern, { paused: true, timezone: "UTC" });
    return (
      cron.previousRuns(
        1,
        new Date(Math.floor(now.getTime() / 60_000) * 60_000 + 1000),
      )[0] ?? null
    );
  } catch {
    return null;
  } finally {
    cron?.stop();
  }
}
