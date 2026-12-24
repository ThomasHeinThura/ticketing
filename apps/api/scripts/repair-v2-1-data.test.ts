import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertImportRunRepairSupported,
  assertNoStateDrift,
  buildManifest,
  classifyStuckRun,
  manifestSha256,
  parseRepairArgs,
  verifyManifestConfirmation,
} from "./repair-v2-1-data.ts";

const run = {
  id: "run-1",
  version: 2,
  expectedChunks: 2,
  committedChunks: 2,
  pendingApprovals: 0,
  unresolvedDeferredWrites: 0,
  unresolvedAttachments: 0,
  previewOnly: false,
};

describe("v2.1 repair planning", () => {
  it("defaults to dry-run and requires the manifest confirmation for apply", () => {
    assert.equal(parseRepairArgs([]).dryRun, true);
    assert.equal(parseRepairArgs([]).apply, false);
    assert.deepEqual(parseRepairArgs(["--apply", "--dry-run"]).apply, false);
    assert.throws(
      () => parseRepairArgs(["--apply"]),
      /--confirm-manifest-sha256/,
    );
  });

  it("aborts a hash mismatch and any row drift", () => {
    assert.throws(
      () => verifyManifestConfirmation("a".repeat(64), "b".repeat(64)),
      /no writes were made/,
    );
    assert.throws(
      () =>
        assertNoStateDrift(
          [{ id: "run-1", version: 2, state: "running" }],
          [{ id: "run-1", version: 3, state: "running" }],
        ),
      /drifted/,
    );
    assert.throws(
      () =>
        assertNoStateDrift([{ id: "run-1", version: 2, state: "running" }], []),
      /drifted/,
    );
  });

  it("classifies ready, preview-only, and incomplete imports", () => {
    assert.equal(classifyStuckRun(run), "ready_to_finish");
    assert.equal(
      classifyStuckRun({
        ...run,
        committedChunks: 0,
        expectedChunks: 0,
        previewOnly: true,
      }),
      "preview_only_abandoned",
    );
    assert.equal(
      classifyStuckRun({ ...run, pendingApprovals: 1 }),
      "blocked_incomplete",
    );
    assert.equal(
      classifyStuckRun({ ...run, committedChunks: 1 }),
      "blocked_incomplete",
    );
    assert.equal(
      classifyStuckRun({ ...run, unresolvedDeferredWrites: 1 }),
      "blocked_incomplete",
    );
    assert.equal(
      classifyStuckRun({ ...run, unresolvedAttachments: 1 }),
      "blocked_incomplete",
    );
  });

  it("refuses run mutation without the import finish lifecycle", () => {
    const manifest = buildManifest({ runs: [run], workItems: [] });
    assert.throws(
      () => assertImportRunRepairSupported(manifest),
      /no writes were made/,
    );
  });

  it("never swaps inverted dates without a version-bound verified correction", () => {
    const item = {
      id: "wi-1",
      version: 5,
      startDate: "2026-12-20",
      dueDate: "2026-12-10",
    };
    const uncorrected = buildManifest({ runs: [], workItems: [item] })
      .workItems[0];
    assert.equal(
      uncorrected?.skipReason,
      "requires_verified_source_correction",
    );
    assert.equal(uncorrected?.correction, null);
    const corrected = buildManifest({
      runs: [],
      workItems: [item],
      corrections: [
        {
          id: item.id,
          expectedVersion: 5,
          startDate: "2026-12-01",
          dueDate: "2026-12-20",
          verifiedSource: "approved source record",
        },
      ],
    }).workItems[0];
    assert.deepEqual(corrected?.correction, {
      startDate: "2026-12-01",
      dueDate: "2026-12-20",
    });
    assert.equal(corrected?.skipReason, null);
    const invalidDate = buildManifest({
      runs: [],
      workItems: [item],
      corrections: [
        {
          id: item.id,
          expectedVersion: 5,
          startDate: "2026-02-30",
          dueDate: "2026-12-20",
          verifiedSource: "approved source record",
        },
      ],
    }).workItems[0];
    assert.equal(
      invalidDate?.skipReason,
      "requires_verified_source_correction",
    );
    assert.equal(invalidDate?.correction, null);
  });

  it("produces a stable manifest and digest", () => {
    const first = buildManifest({ runs: [run], workItems: [] });
    const second = buildManifest({ runs: [run], workItems: [] });
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    assert.equal(manifestSha256(first), manifestSha256(second));
  });
});
