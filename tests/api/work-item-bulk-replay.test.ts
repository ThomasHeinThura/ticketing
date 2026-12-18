import { describe, expect, it } from "vitest";
import {
  projectBulkReplayResult,
  readValidatedBulkReplayResult,
  validateBulkReplayResult,
} from "../../apps/api/src/work-item/bulk-replay";

describe("bulk work item replay result validation", () => {
  it("accepts an exact partition of the unique submitted keys", () => {
    const result = {
      succeeded: ["SUP-1"],
      failed: [{ id: "SUP-2", reason: "Insufficient permissions" }],
    };

    expect(
      validateBulkReplayResult(result, ["SUP-1", "SUP-2", "SUP-1"]),
    ).toEqual(result);
  });

  it.each([
    ["schema-invalid JSON", { succeeded: "SUP-1", failed: [] }],
    ["a foreign succeeded key", { succeeded: ["OTHER-1"], failed: [] }],
    [
      "a foreign failed key",
      {
        succeeded: ["SUP-1"],
        failed: [{ id: "OTHER-1", reason: "Work item not found" }],
      },
    ],
    [
      "a key in both buckets",
      {
        succeeded: ["SUP-1"],
        failed: [{ id: "SUP-1", reason: "failed" }],
      },
    ],
    ["a repeated success", { succeeded: ["SUP-1", "SUP-1"], failed: [] }],
    [
      "a repeated failure",
      {
        succeeded: [],
        failed: [
          { id: "SUP-1", reason: "failed" },
          { id: "SUP-1", reason: "failed" },
        ],
      },
    ],
    ["a missing submitted key", { succeeded: [], failed: [] }],
  ])("rejects %s", (_name, value) => {
    expect(validateBulkReplayResult(value, ["SUP-1"])).toBeUndefined();
  });

  it("rejects malformed and schema-invalid response bytes", async () => {
    await expect(
      readValidatedBulkReplayResult(new Response("{"), ["SUP-1"]),
    ).resolves.toBeUndefined();
    await expect(
      readValidatedBulkReplayResult(
        new Response(JSON.stringify({ succeeded: [], failed: [] }), {
          headers: { "content-type": "application/json" },
        }),
        ["SUP-1"],
      ),
    ).resolves.toBeUndefined();
  });
});

describe("bulk work item replay projection", () => {
  it("returns the original object when every cached row remains readable", () => {
    const result = {
      succeeded: ["SUP-1"],
      failed: [{ id: "SUP-2", reason: "Insufficient permissions" }],
    };

    expect(projectBulkReplayResult(result, new Set(), ["SUP-1", "SUP-2"])).toBe(
      result,
    );
  });

  it("moves a hidden success into failures in first-submitted-key order without rewriting other reasons", () => {
    expect(
      projectBulkReplayResult(
        {
          succeeded: ["SUP-1", "SUP-3"],
          failed: [{ id: "SUP-2", reason: "Insufficient permissions" }],
        },
        new Set(["SUP-1"]),
        ["SUP-1", "SUP-2", "SUP-3"],
      ),
    ).toEqual({
      succeeded: ["SUP-3"],
      failed: [
        { id: "SUP-1", reason: "Work item not found" },
        { id: "SUP-2", reason: "Insufficient permissions" },
      ],
    });
  });

  it("redacts an existing non-not-found failure in place when no success moves", () => {
    expect(
      projectBulkReplayResult(
        {
          succeeded: [],
          failed: [
            { id: "SUP-1", reason: "Label unavailable" },
            { id: "SUP-2", reason: "Insufficient permissions" },
          ],
        },
        new Set(["SUP-2"]),
        ["SUP-1", "SUP-2"],
      ),
    ).toEqual({
      succeeded: [],
      failed: [
        { id: "SUP-1", reason: "Label unavailable" },
        { id: "SUP-2", reason: "Work item not found" },
      ],
    });
  });
});
