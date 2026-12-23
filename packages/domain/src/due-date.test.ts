import { describe, expect, it, vi } from "vitest";
import {
  dueCalendarDate,
  isPastDue,
  overdueThresholdInstant,
} from "./due-date.js";

const instant = (iso: string) => new Date(iso);

describe("overdueThresholdInstant", () => {
  it.each([
    ["UTC", "2026-10-02T00:00:00.000Z"],
    ["Etc/GMT+12", "2026-10-02T12:00:00.000Z"],
    ["Etc/GMT-14", "2026-10-01T10:00:00.000Z"],
    ["Asia/Yangon", "2026-10-01T17:30:00.000Z"],
  ])(
    "keeps a UTC-midnight date-only value on its encoded date in %s",
    (timeZone, expected) => {
      expect(
        overdueThresholdInstant(
          instant("2026-10-01T00:00:00.000Z"),
          timeZone,
        ).toISOString(),
      ).toBe(expected);
    },
  );

  it("does not shift a date-only value backward in a negative-offset zone", () => {
    expect(
      overdueThresholdInstant(
        instant("2026-10-01T00:00:00.000Z"),
        "America/New_York",
      ).toISOString(),
    ).toBe("2026-10-02T04:00:00.000Z");
  });

  it.each([
    [
      "America/New_York spring forward",
      "America/New_York",
      "2026-03-07T12:00:00.000Z",
      "2026-03-08T05:00:00.000Z",
    ],
    [
      "America/New_York on the spring transition date",
      "America/New_York",
      "2026-03-08T12:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
    ],
    [
      "America/New_York fall back",
      "America/New_York",
      "2026-10-31T12:00:00.000Z",
      "2026-11-01T04:00:00.000Z",
    ],
    [
      "Australia/Lord_Howe thirty-minute spring forward",
      "Australia/Lord_Howe",
      "2026-10-03T12:00:00.000Z",
      "2026-10-03T13:30:00.000Z",
    ],
    [
      "Australia/Lord_Howe thirty-minute fall back",
      "Australia/Lord_Howe",
      "2027-04-03T12:00:00.000Z",
      "2027-04-03T13:00:00.000Z",
    ],
  ])("uses zoned midnight across %s", (_name, timeZone, due, expected) => {
    expect(overdueThresholdInstant(instant(due), timeZone).toISOString()).toBe(
      expected,
    );
  });

  it("falls back to UTC for missing or invalid zones", () => {
    const due = instant("2026-10-01T00:00:00.000Z");
    expect(overdueThresholdInstant(due, "Mars/Olympus").toISOString()).toBe(
      "2026-10-02T00:00:00.000Z",
    );
    expect(overdueThresholdInstant(due).toISOString()).toBe(
      "2026-10-02T00:00:00.000Z",
    );
  });

  it.each([
    [
      "America/St_Johns",
      "2009-10-31T12:00:00.000Z",
      "2009-11-01T02:30:00.000Z",
    ],
    [
      "America/Goose_Bay",
      "2009-10-31T12:00:00.000Z",
      "2009-11-01T03:00:00.000Z",
    ],
  ])(
    "finds the first midnight across fallback in %s",
    (zone, due, expected) => {
      expect(overdueThresholdInstant(instant(due), zone).toISOString()).toBe(
        expected,
      );
    },
  );

  it("skips the missing Apia date and handles years below 100", () => {
    expect(
      overdueThresholdInstant(
        instant("2011-12-29T00:00:00.000Z"),
        "Pacific/Apia",
      ).toISOString(),
    ).toBe("2011-12-30T10:00:00.000Z");
    expect(
      overdueThresholdInstant(
        instant("0099-12-30T00:00:00.000Z"),
      ).toISOString(),
    ).toBe("0099-12-31T00:00:00.000Z");
  });

  it("honors a persisted fixed offset timezone", () => {
    const due = instant("2026-12-01T00:00:00.000Z");
    expect(overdueThresholdInstant(due, "+06:30").toISOString()).toBe(
      "2026-12-01T17:30:00.000Z",
    );
    expect(isPastDue(due, instant("2026-12-01T17:30:00.000Z"), "+06:30")).toBe(
      true,
    );
  });

  it.each([
    ["0000-06-12T00:00:00.000Z", "0000-06-12T17:30:00.000Z", "+06:30"],
    ["0000-06-12T12:00:00.000Z", "0000-06-12T17:30:00.000Z", "+06:30"],
    ["0000-12-31T00:00:00.000Z", "0000-12-31T17:30:00.000Z", "+06:30"],
    ["2026-12-31T00:00:00.000Z", "2026-12-31T17:30:00.000Z", "Asia/Yangon"],
  ])("handles era and year-end dates for %s", (due, expected, zone) => {
    expect(overdueThresholdInstant(instant(due), zone).toISOString()).toBe(
      expected,
    );
  });
});

describe("dueCalendarDate", () => {
  it("preserves encoded date-only dates and interprets other timestamps in the zone", () => {
    expect(
      dueCalendarDate(instant("2026-12-01T00:00:00.000Z"), "Asia/Yangon"),
    ).toEqual({ year: 2026, month: 12, day: 1 });
    expect(
      dueCalendarDate(instant("2026-12-01T22:00:00.000Z"), "Asia/Yangon"),
    ).toEqual({ year: 2026, month: 12, day: 2 });
  });

  it("falls back to UTC for an unsupported zone on timed values", () => {
    expect(
      dueCalendarDate(
        instant("2026-12-01T22:00:00.000Z"),
        "Invalid/ReviewZone",
      ),
    ).toEqual({ year: 2026, month: 12, day: 1 });
  });
});

describe("isPastDue", () => {
  const due = instant("2026-10-01T00:00:00.000Z");
  const threshold = instant("2026-10-02T04:00:00.000Z"); // Oct 2 midnight in New York (EDT)

  it("is false 1ms before the zoned threshold, true at it and after it", () => {
    expect(
      isPastDue(due, new Date(threshold.getTime() - 1), "America/New_York"),
    ).toBe(false);
    expect(isPastDue(due, threshold, "America/New_York")).toBe(true);
    expect(
      isPastDue(due, new Date(threshold.getTime() + 1), "America/New_York"),
    ).toBe(true);
  });

  it("uses the stored instant's zoned calendar date when it is not a UTC-midnight date-only value", () => {
    const afternoon = instant("2026-10-01T20:00:00.000Z"); // still Oct 1 in New York
    expect(
      isPastDue(
        afternoon,
        instant("2026-10-02T03:59:59.999Z"),
        "America/New_York",
      ),
    ).toBe(false);
    expect(isPastDue(afternoon, threshold, "America/New_York")).toBe(true);
  });

  it("keeps UTC behavior when no valid timezone is supplied", () => {
    expect(isPastDue(due, instant("2026-10-01T23:59:59.999Z"))).toBe(false);
    expect(isPastDue(due, instant("2026-10-02T00:00:00.000Z"))).toBe(true);
    expect(
      isPastDue(due, instant("2026-10-02T00:00:00.000Z"), "not a zone"),
    ).toBe(true);
  });

  it("classifies date-only values outside the timezone boundary without constructing Intl formatters", () => {
    const formatter = vi.spyOn(Intl, "DateTimeFormat");
    try {
      expect(
        isPastDue(
          instant("2026-11-09T00:00:00.000Z"),
          instant("2026-12-23T00:00:00.000Z"),
          "Asia/Yangon",
        ),
      ).toBe(true);
      expect(formatter).not.toHaveBeenCalled();
    } finally {
      formatter.mockRestore();
    }
  });
});
