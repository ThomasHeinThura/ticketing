import { dueCalendarDate } from "@taskdesk/domain/due-date";
import { expect, it } from "vitest";
import {
  dayMoved,
  dayToIso,
  isDueDateOptionDisabled,
  isoToDay,
  isStartDateOptionDisabled,
} from "./work-item-date";

it("edits the selected calendar day while retaining the original UTC time", () => {
  expect(dayToIso(new Date(2026, 11, 4), "2026-10-22T15:30:00.000Z")).toBe(
    "2026-12-04T15:30:00.000Z",
  );
});
it("starts new dates at UTC midnight and explicitly clears them", () => {
  expect(dayToIso(new Date(2026, 11, 4), null)).toBe(
    "2026-12-04T00:00:00.000Z",
  );
  expect(dayToIso(undefined, "2026-10-22T15:30:00.000Z")).toBeNull();
});
it("maps an existing UTC date to the same calendar day rather than converting the clock zone", () => {
  const day = isoToDay("2026-10-22T23:59:00.000Z");
  expect([day?.getFullYear(), day?.getMonth(), day?.getDate()]).toEqual([
    2026, 9, 22,
  ]);
});
it("keeps date-only encodings on their date in a negative-offset zone", () => {
  const day = isoToDay("2026-12-01T00:00:00.000Z", "America/Los_Angeles");
  expect(day).toBeDefined();
  if (!day) throw new Error("expected parsed day");
  expect([day.getFullYear(), day.getMonth() + 1, day.getDate()]).toEqual([
    2026, 12, 1,
  ]);
  expect(dayToIso(new Date(2026, 11, 5), null, "America/Los_Angeles")).toBe(
    "2026-12-05T00:00:00.000Z",
  );
});

it("uses the zoned day for timed values and preserves same-day round trips", () => {
  const value = "2026-12-01T22:00:00.000Z";
  const day = isoToDay(value, "Asia/Yangon");
  expect(day).toBeDefined();
  if (!day) throw new Error("expected parsed day");
  expect([day.getFullYear(), day.getMonth() + 1, day.getDate()]).toEqual([
    2026, 12, 2,
  ]);
  expect(dayToIso(day, value, "Asia/Yangon")).toBe(value);
  const picked = dayToIso(new Date(2026, 11, 5), value, "Asia/Yangon");
  // 22:00Z on the 4th is 5 December in Yangon; the stored time of day is kept.
  expect(picked).toBe("2026-12-04T22:00:00.000Z");
  if (!picked) throw new Error("expected serialized day");
  expect(dueCalendarDate(new Date(picked), "Asia/Yangon")).toEqual({
    year: 2026,
    month: 12,
    day: 5,
  });
});

it("keeps the stored UTC time of day when a due date moves", () => {
  expect(
    dayToIso(new Date(2026, 11, 6), "2026-12-05T22:00:00.000Z", "UTC"),
  ).toBe("2026-12-06T22:00:00.000Z");
  expect(
    dayToIso(new Date(2026, 11, 5), "2026-12-05T22:00:00.000Z", "UTC"),
  ).toBe("2026-12-05T22:00:00.000Z");
  expect(dayToIso(new Date(2026, 9, 3), "2026-10-01T17:00:00.000Z")).toBe(
    "2026-10-03T17:00:00.000Z",
  );
});

it("disables start and due calendar days using the exact serialized instant", () => {
  expect(
    isStartDateOptionDisabled(
      new Date(2026, 11, 1),
      null,
      "2026-12-01T22:00:00.000Z",
    ),
  ).toBe(false);
  expect(
    isStartDateOptionDisabled(
      new Date(2026, 11, 2),
      null,
      "2026-12-01T22:00:00.000Z",
    ),
  ).toBe(true);
  expect(
    isStartDateOptionDisabled(
      new Date(2026, 11, 2),
      null,
      "2026-12-02T02:00:00.000Z",
    ),
  ).toBe(false);
  expect(
    isStartDateOptionDisabled(
      new Date(2026, 11, 3),
      null,
      "2026-12-02T02:00:00.000Z",
    ),
  ).toBe(true);
  expect(
    isDueDateOptionDisabled(
      new Date(2026, 11, 1),
      "2026-12-01T12:00:00.000Z",
      "2026-12-05T22:00:00.000Z",
      "Asia/Yangon",
    ),
  ).toBe(true);
  expect(
    isDueDateOptionDisabled(
      new Date(2026, 11, 2),
      "2026-12-01T12:00:00.000Z",
      "2026-12-05T22:00:00.000Z",
      "Asia/Yangon",
    ),
  ).toBe(false);
  expect(
    isDueDateOptionDisabled(
      new Date(2026, 11, 1),
      "2026-12-01T12:00:00.000Z",
      "2026-12-01T22:00:00.000Z",
      "UTC",
    ),
  ).toBe(false);
  expect(
    isDueDateOptionDisabled(
      new Date(2026, 11, 1),
      "2026-12-01T12:00:00.000Z",
      "2026-12-01T22:00:00.000Z",
      "Asia/Yangon",
    ),
  ).toBe(true);
  expect(
    isDueDateOptionDisabled(
      new Date(2026, 11, 2),
      "2026-12-01T12:00:00.000Z",
      "2026-12-01T22:00:00.000Z",
      "Asia/Yangon",
    ),
  ).toBe(false);
});

it("round-trips every picked day through the instance zone, across clock changes", () => {
  for (const [value, zone] of [
    ["2026-10-30T05:30:00.000Z", "America/Los_Angeles"],
    ["2026-03-06T23:45:00.000Z", "America/New_York"],
    ["2026-12-01T10:15:00.000Z", "Pacific/Kiritimati"],
    ["2026-12-01T00:00:00.000Z", "Asia/Yangon"],
  ] as const)
    for (let offset = -5; offset <= 5; offset += 1) {
      const base = isoToDay(value, zone);
      if (!base) throw new Error("expected parsed day");
      const picked = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate() + offset,
      );
      const saved = dayToIso(picked, value, zone);
      expect(saved?.slice(10)).toBe(value.slice(10));
      expect(isoToDay(saved, zone)).toEqual(picked);
    }
});

it("keeps the picked day when a clock change leaves no instant with the stored time", () => {
  const saved = dayToIso(
    new Date(2026, 2, 8),
    "2026-03-06T04:30:00.000Z",
    "America/New_York",
  );
  expect(saved).toBe("2026-03-08T00:00:00.000Z");
  expect(isoToDay(saved, "America/New_York")).toEqual(new Date(2026, 2, 8));
});

it("reports a schedule endpoint as moved only when its calendar day differs", () => {
  expect(dayMoved(new Date(2026, 9, 1), "2026-10-01T00:00:00.000Z")).toBe(
    false,
  );
  expect(dayMoved(new Date(2026, 9, 6), "2026-10-01T00:00:00.000Z")).toBe(true);
  expect(dayMoved(new Date(2026, 9, 6), null)).toBe(true);
});
