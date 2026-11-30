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

  it("walks backwards for every calendar, including month-end and leap-day schedules", () => {
    const at = (p: string, now: string) =>
      scheduleOccurrence(p, new Date(now))?.toISOString();
    const now = "2030-01-01T00:00:00Z";
    expect(at("0 0 1 */3 *", now)).toBe("2030-01-01T00:00:00.000Z");
    expect(at("0 0 1 6 *", now)).toBe("2029-06-01T00:00:00.000Z");
    expect(at("0 0 29 2 *", now)).toBe("2028-02-29T00:00:00.000Z");
    expect(at("0 * 29 2 *", now)).toBe("2028-02-29T23:00:00.000Z");
    expect(at("0 0 31 */2 *", now)).toBe("2029-07-31T00:00:00.000Z");
    // Impossible calendars have no occurrence.
    expect(at("0 0 30 2 *", now)).toBeUndefined();
    expect(at("0 0 31 2 *", now)).toBeUndefined();
  });

  it("keeps month-end schedules that fire several times a year (round-2 regressions)", () => {
    const at = (p: string, now: string) =>
      scheduleOccurrence(p, new Date(now))?.toISOString();
    const now = "2026-11-30T10:00:00Z";
    expect(at("0 0 30 3,6,9,12 *", now)).toBe("2026-09-30T00:00:00.000Z");
    expect(at("0 0 30 */3 *", now)).toBeTruthy();
    expect(at("0 0 30 4,6,9,11 *", now)).toBe("2026-11-30T00:00:00.000Z");
    expect(at("0 0 31 1,3,5,7,8,10,12 *", now)).toBe(
      "2026-10-31T00:00:00.000Z",
    );
    expect(at("0 0 30 1-11 *", now)).toBe("2026-11-30T00:00:00.000Z");
    expect(at("0 0 30,31 1-11 *", now)).toBe("2026-11-30T00:00:00.000Z");
  });

  it("walks backwards when the day field is broad even if it reaches day 29-31", () => {
    const at = (p: string, now: string) =>
      scheduleOccurrence(p, new Date(now))?.toISOString();
    const now = "2026-11-30T10:00:00Z";
    expect(at("0 9 * 1-11 *", now)).toBe("2026-11-30T09:00:00.000Z");
    expect(at("0 0 * 11 *", now)).toBe("2026-11-30T00:00:00.000Z");
    expect(at("0 0 1,15,30 1-6 *", now)).toBe("2026-06-30T00:00:00.000Z");
    expect(at("0 0 * 2 *", "2028-02-29T10:00:00Z")).toBe(
      "2028-02-29T00:00:00.000Z",
    );
  });
});
