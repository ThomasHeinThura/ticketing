import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyRun, describeInvertedItem } from "./report-v2-1-data.ts";

const run = {
  pluginId: "import.mcp",
  lastCommittedChunk: 1,
  committedChunks: 2,
  hasLiveChunk: false,
  pendingAttachments: 0,
};

describe("v2.1 data report", () => {
  it("only calls a contiguous, idle records import a finish candidate", () => {
    assert.equal(classifyRun(run), "finish_candidate");
    assert.equal(
      classifyRun({ ...run, hasLiveChunk: true }),
      "blocked_active_work",
    );
    assert.equal(
      classifyRun({ ...run, pendingAttachments: 1 }),
      "blocked_active_work",
    );
    assert.equal(
      classifyRun({ ...run, committedChunks: 1 }),
      "needs_investigation",
    );
    assert.equal(
      classifyRun({ ...run, pluginId: "import.csv" }),
      "needs_investigation",
    );
    assert.equal(
      classifyRun({ ...run, committedChunks: 0, lastCommittedChunk: -1 }),
      "abandoned_without_commits",
    );
  });

  it("keeps full instants so a same-day inversion stays visible", () => {
    assert.deepEqual(
      describeInvertedItem({
        id: "wi-1",
        version: 3,
        startDate: new Date("2026-12-10T18:00:00.000Z"),
        dueDate: new Date("2026-12-10T09:00:00.000Z"),
      }),
      {
        id: "wi-1",
        version: 3,
        startDate: "2026-12-10T18:00:00.000Z",
        dueDate: "2026-12-10T09:00:00.000Z",
      },
    );
  });
});
