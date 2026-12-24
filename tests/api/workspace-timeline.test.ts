import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeTimelineCursor,
  encodeTimelineCursor,
  validateTimelineRange,
} from "../../apps/api/src/work-item/timeline.repository";

const originalSecret = process.env.TASKDESK_AUTH_SECRET;
beforeEach(() => {
  process.env.TASKDESK_AUTH_SECRET =
    "timeline-test-secret-with-sufficient-entropy";
});
afterEach(() => {
  if (originalSecret === undefined) delete process.env.TASKDESK_AUTH_SECRET;
  else process.env.TASKDESK_AUTH_SECRET = originalSecret;
});

describe("workspace timeline range", () => {
  it("accepts a valid range of up to 36 calendar months", () => {
    expect(
      validateTimelineRange("2024-01-31", "2027-01-31").start.toISOString(),
    ).toBe("2024-01-31T00:00:00.000Z");
  });

  it.each([
    ["2024-02-30", "2024-03-01"],
    ["2024-03-02", "2024-03-01"],
    ["2024-01-01", "2027-01-02"],
  ])("rejects invalid or over-wide ranges %s to %s", (from, to) => {
    expect(() => validateTimelineRange(from, to)).toThrow();
  });

  it("rejects edited and query-mismatched cursors", () => {
    const cursor = encodeTimelineCursor("a".repeat(64), "2026-01-01", "item-1");
    expect(decodeTimelineCursor(cursor, "a".repeat(64))).toEqual({
      sortDate: "2026-01-01",
      id: "item-1",
    });
    const payload = JSON.parse(Buffer.from(cursor, "base64url").toString()) as {
      id: string;
    };
    payload.id = "item-2";
    const tampered = Buffer.from(JSON.stringify(payload)).toString("base64url");
    expect(() => decodeTimelineCursor(tampered, "a".repeat(64))).toThrow();
    expect(() => decodeTimelineCursor(cursor, "b".repeat(64))).toThrow();
  });

  it("signs null dates with domain separation and rejects null for dated-only queries", () => {
    const cursor = encodeTimelineCursor("a".repeat(64), null, "item-null");
    expect(decodeTimelineCursor(cursor, "a".repeat(64), true)).toEqual({
      sortDate: null,
      id: "item-null",
    });
    expect(() => decodeTimelineCursor(cursor, "a".repeat(64), false)).toThrow();
    expect(encodeTimelineCursor("a".repeat(64), "", "item-null")).not.toBe(
      cursor,
    );
  });

  it("fails closed when cursor signing has no auth secret", () => {
    delete process.env.TASKDESK_AUTH_SECRET;
    expect(() =>
      encodeTimelineCursor("a".repeat(64), "2026-01-01", "item-1"),
    ).toThrow("Timeline cursor signing is unavailable");
  });
});
