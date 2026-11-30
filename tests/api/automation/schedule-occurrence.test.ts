import { afterEach, describe, expect, it } from "vitest";
import { scheduleOccurrence } from "../../../apps/api/src/automation/schedule-occurrence";

const hostZone = process.env.TZ;
afterEach(() => {
  if (hostZone === undefined) delete process.env.TZ;
  else process.env.TZ = hostZone;
});

describe("scheduleOccurrence under a DST host timezone", () => {
  // Schedules are UTC; a host zone changing offset must never shift an occurrence.
  it.each([
    ["America/New_York", "2026-03-08T07:00:30Z", "2026-03-08T07:00:00.000Z"],
    ["America/New_York", "2026-11-01T06:30:30Z", "2026-11-01T06:30:00.000Z"],
    ["Europe/London", "2026-03-29T01:00:30Z", "2026-03-29T01:00:00.000Z"],
    ["Australia/Lord_Howe", "2026-10-03T15:30:30Z", "2026-10-03T15:30:00.000Z"],
  ])("%s at %s", (tz, now, expected) => {
    process.env.TZ = tz;
    expect(
      scheduleOccurrence("*/30 * * * *", new Date(now))?.toISOString(),
    ).toBe(expected);
    const daily = scheduleOccurrence("0 2 * * *", new Date(now));
    expect([daily?.getUTCHours(), daily?.getUTCMinutes()]).toEqual([2, 0]);
  });
});

describe("scheduleOccurrence boundaries", () => {
  it("includes the exact minute and excludes the next one", () => {
    expect(
      scheduleOccurrence(
        "0 0 * * *",
        new Date("2026-11-12T00:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-11-12T00:00:00.000Z");
    expect(
      scheduleOccurrence(
        "0 0 * * *",
        new Date("2026-11-11T23:59:59Z"),
      )?.toISOString(),
    ).toBe("2026-11-11T00:00:00.000Z");
  });

  it("walks backwards for regular calendars and forwards, capped, for irregular ones", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    expect(scheduleOccurrence("0 0 1 */3 *", now)?.toISOString()).toBe(
      "2030-01-01T00:00:00.000Z",
    );
    expect(scheduleOccurrence("0 0 1 6 *", now)?.toISOString()).toBe(
      "2029-06-01T00:00:00.000Z",
    );
    expect(scheduleOccurrence("0 0 29 2 *", now)?.toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );
    // 20 occurrences in the five-year horizon exceed the 10-occurrence cap.
    expect(scheduleOccurrence("0 0 31 */2 *", now)).toBeNull();
    expect(scheduleOccurrence("0 * 29 2 *", now)).toBeNull();
    expect(scheduleOccurrence("0 0 31 2 *", now)).toBeNull();
  });
});
