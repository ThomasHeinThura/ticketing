import { afterEach, describe, expect, it } from "vitest";
import { formatCalendarDateShort, formatDateShort } from "./format";

describe("formatDateShort", () => {
  it("formats the same date with the requested locale", () => {
    const date = new Date(2026, 9, 4, 12);

    expect(formatDateShort(date, "en-US")).toBe("Oct 4");
    expect(formatDateShort(date, "en-GB")).toBe("4 Oct");
  });
});

describe("formatCalendarDateShort", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it.each(["America/New_York", "Asia/Yangon", "Pacific/Kiritimati", "UTC"])(
    "keeps a UTC-midnight Oct 1 due date on Oct 1 in %s",
    (tz) => {
      process.env.TZ = tz;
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
