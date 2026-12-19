import { describe, expect, it } from "vitest";
import {
  updatePrerequisiteBody,
  updatePrerequisiteQuery,
} from "../../../apps/api/src/project/schema";

describe("prerequisite update compatibility schema", () => {
  it("keeps the legacy flat body and ignores formerly unknown envelope keys", () => {
    for (const body of [
      { completed: true },
      { completed: true, expected: null },
      { completed: true, changes: null },
      { completed: true, changes: { arbitrary: "metadata" } },
    ])
      expect(updatePrerequisiteBody.safeParse(body).success).toBe(true);
  });

  it("accepts an optional timestamp revision query and rejects invalid dates", () => {
    expect(updatePrerequisiteQuery.safeParse({}).success).toBe(true);
    expect(
      updatePrerequisiteQuery.safeParse({
        expectedUpdatedAt: "2026-12-18T00:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      updatePrerequisiteQuery.safeParse({ expectedUpdatedAt: "invalid" })
        .success,
    ).toBe(false);
  });
});
