import { describe, expect, it } from "vitest";
import { parseStrictIso8601Instant } from "../../../apps/api/src/notification/strict-instant";

describe("strict ISO-8601 instant parsing", () => {
  it("rejects impossible calendar dates instead of normalizing them", () => {
    expect(parseStrictIso8601Instant("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseStrictIso8601Instant("2026-02-29T00:00:00Z")).toBeNull();
    expect(parseStrictIso8601Instant("2026-13-01T00:00:00Z")).toBeNull();
  });

  it("accepts a valid leap day and exact timezone-offset instants", () => {
    expect(
      parseStrictIso8601Instant("2024-02-29T00:00:00Z")?.toISOString(),
    ).toBe("2024-02-29T00:00:00.000Z");
    expect(
      parseStrictIso8601Instant("2026-11-01T05:30:00+05:30")?.toISOString(),
    ).toBe("2026-11-01T00:00:00.000Z");
    expect(
      parseStrictIso8601Instant("2026-11-01T00:00:00.123-04:00")?.toISOString(),
    ).toBe("2026-11-01T04:00:00.123Z");
  });

  it("rejects impossible times, offsets and unrepresentable sub-milliseconds", () => {
    for (const invalid of [
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:60:00Z",
      "2026-01-01T00:00:60Z",
      "2026-01-01T00:00:00+24:00",
      "2026-01-01T00:00:00+05:60",
      "2026-01-01T00:00:00.0001Z",
    ])
      expect(parseStrictIso8601Instant(invalid)).toBeNull();
  });
});
