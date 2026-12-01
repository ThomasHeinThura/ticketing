import { describe, expect, it } from "vitest";
import {
  decodeCursor,
  encodeCursor,
} from "../../apps/api/src/intake/portal-cases";

const scope = "portal-work:p:digest";
const cursor = (at: string, key: string) =>
  encodeCursor({ v: 1, scope, at, key });

describe("portal case cursor", () => {
  it("round-trips what the list writes", () => {
    const at = "2026-11-30T10:20:30.123Z";
    expect(decodeCursor(cursor(at, "direct:abc-123_X"), scope)).toMatchObject({
      at,
      key: "direct:abc-123_X",
    });
    expect(decodeCursor(undefined, scope)).toBeUndefined();
  });

  it.each([
    ["1", "direct:x"],
    ["foo 1", "direct:x"],
    ["2026-11-30", "direct:x"],
    ["2026-11-30T10:20:30+02:00", "direct:x"],
    ["2026-11-30T10:20:30.123Z", "direct:x\u0000y"],
    ["2026-11-30T10:20:30.123Z", "x"],
    ["2026-11-30T10:20:30.123Z", `direct:${"a".repeat(200)}`],
  ])("rejects at=%j key=%j with a 400", (at, key) => {
    expect(() => decodeCursor(cursor(at, key), scope)).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
  });
});
