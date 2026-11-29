import { describe, expect, it } from "vitest";
import { isPastDue } from "./due-date.js";

describe("isPastDue", () => {
  const due = new Date("2026-10-01T00:00:00.000Z");

  it("is true from the due instant on, not a day later", () => {
    expect(isPastDue(due, new Date("2026-10-01T00:00:00.000Z"))).toBe(true);
    expect(isPastDue(due, new Date("2026-10-01T20:00:00.000Z"))).toBe(true);
  });

  it("is false before the due instant", () => {
    expect(isPastDue(due, new Date("2026-09-30T23:59:59.999Z"))).toBe(false);
  });
});
