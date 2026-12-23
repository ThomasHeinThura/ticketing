import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatCalendarDateShort,
  formatDateShort,
  formatDueDateMedium,
  formatDueDateShort,
} from "./format";

describe("formatDateShort", () => {
  it("formats the same date with the requested locale", () => {
    const date = new Date(2026, 9, 4, 12);

    expect(formatDateShort(date, "en-US")).toBe("Oct 4");
    expect(formatDateShort(date, "en-GB")).toBe("4 Oct");
  });
});

describe("formatDueDateShort", () => {
  it("uses the instance calendar date for date-only and timestamp values", () => {
    expect(
      formatDueDateShort(
        "2026-12-01T00:00:00.000Z",
        "America/Los_Angeles",
        "en-US",
      ),
    ).toBe("Dec 1");
    expect(
      formatDueDateShort("2026-12-01T22:00:00.000Z", "Asia/Yangon", "en-US"),
    ).toBe("Dec 2");
    expect(
      formatDueDateMedium(
        "2026-12-01T00:00:00.000Z",
        "America/Los_Angeles",
        "en-US",
      ),
    ).toBe("Dec 1, 2026");
  });

  it("falls back to UTC for an unsupported timezone", () => {
    expect(
      formatDueDateShort(
        "2026-12-01T22:00:00.000Z",
        "Invalid/ReviewZone",
        "en-US",
      ),
    ).toBe("Dec 1");
  });
});

describe("formatCalendarDateShort", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["America/New_York", "Asia/Yangon", "Pacific/Kiritimati", "UTC"])(
    "keeps a UTC-midnight Oct 1 due date on Oct 1 in %s",
    (tz) => {
      vi.stubEnv("TZ", tz);
      expect(formatCalendarDateShort("2026-10-01T00:00:00.000Z", "en-US")).toBe(
        "Oct 1",
      );
      expect(formatCalendarDateShort("2026-10-01", "en-US")).toBe("Oct 1");
    },
  );

  it("localizes the month name", () => {
    expect(formatCalendarDateShort("2026-11-29T00:00:00.000Z", "fr")).toBe(
      "29 nov.",
    );
  });
});
