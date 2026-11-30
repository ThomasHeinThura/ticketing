import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CALIBRATION_BATCHES,
  CALIBRATION_MAX_SPREAD,
} from "./performance-calibration.mjs";
import {
  calibrateJobOnce,
  loadJobCalibrations,
} from "./performance-calibration-file.mjs";

const dirIn = () => mkdtempSync(path.join(os.tmpdir(), "g11-cal-"));
// Runs near the pinned R0 (51.65 unthrottled, 230.7 throttled), so the real factor is ~1.
const steady = (state) =>
  state === "throttled" ? [230, 231, 232, 231, 230] : [50, 51, 52, 51, 50];
const noLog = () => {};

const stored = (state, patch = {}) => ({
  mode: "calibrated",
  state,
  factor: 1.1,
  referenceMs: 50,
  medianMs: 55,
  spread: 0.2,
  batches: Array.from({ length: CALIBRATION_BATCHES }, () => ({})),
  ...patch,
});
const good = () => ({
  unthrottled: stored("unthrottled"),
  throttled: stored("throttled"),
});
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));

test("resolves each state once per job and workers only reuse the file", async () => {
  const file = path.join(dirIn(), "cal", "job.json");
  const calls = [];
  const resolved = await calibrateJobOnce({
    file,
    measureBatch: async (state) => {
      calls.push(state);
      return steady(state);
    },
    log: noLog,
  });
  assert.equal(calls.length, 2 * CALIBRATION_BATCHES);
  const workerA = loadJobCalibrations(file);
  const workerB = loadJobCalibrations(file);
  assert.equal(calls.length, 2 * CALIBRATION_BATCHES, "workers never measure");
  assert.deepEqual(workerA, workerB);
  assert.equal(workerA.throttled.factor, resolved.throttled.factor);
  assert.equal(workerA.throttled.mode, "calibrated");
});

test("an unstable throttled spread still fails closed and leaves no file", async () => {
  const file = path.join(dirIn(), "job.json");
  await calibrateJobOnce({
    file,
    measureBatch: async (s) => steady(s),
    log: noLog,
  });
  const lines = [];
  await assert.rejects(
    calibrateJobOnce({
      file,
      measureBatch: async (state) =>
        state === "throttled" ? [100, 150, 231, 300, 400] : steady(state),
      log: (line) => lines.push(line),
    }),
    /calibration is unstable/,
  );
  assert.ok(lines.some((line) => line.includes("raw batch 1 [throttled]")));
  assert.throws(() => loadJobCalibrations(file), /failing closed/);
});

test("workers fail closed on an unset, missing or corrupt file", () => {
  const dir = dirIn();
  assert.throws(() => loadJobCalibrations(undefined), /not configured/);
  assert.throws(
    () => loadJobCalibrations(path.join(dir, "missing.json")),
    /missing or not valid JSON/,
  );
  const corrupt = path.join(dir, "corrupt.json");
  writeFileSync(corrupt, "{not json");
  assert.throws(() => loadJobCalibrations(corrupt), /failing closed/);
});

test("workers fail closed on malformed content", () => {
  const file = path.join(dirIn(), "bad.json");
  writeJson(file, { unthrottled: stored("unthrottled") });
  assert.throws(() => loadJobCalibrations(file), /missing the throttled/);
  writeJson(file, { ...good(), throttled: stored("unthrottled") });
  assert.throws(() => loadJobCalibrations(file), /missing the throttled/);
  writeJson(file, {
    ...good(),
    throttled: stored("throttled", { factor: "1.1" }),
  });
  assert.throws(() => loadJobCalibrations(file), /malformed/);
  writeJson(file, {
    ...good(),
    throttled: stored("throttled", { batches: [] }),
  });
  assert.throws(() => loadJobCalibrations(file), /malformed/);
  writeJson(file, good());
  assert.equal(loadJobCalibrations(file).throttled.factor, 1.1);
});

test("workers re-check the stored spread and factor bounds, inclusive", () => {
  const file = path.join(dirIn(), "bounds.json");
  writeJson(file, {
    ...good(),
    throttled: stored("throttled", { spread: CALIBRATION_MAX_SPREAD + 0.01 }),
  });
  assert.throws(() => loadJobCalibrations(file), /out of bounds/);
  writeJson(file, {
    ...good(),
    unthrottled: stored("unthrottled", { factor: 1.76 }),
  });
  assert.throws(() => loadJobCalibrations(file), /out of bounds/);
  writeJson(file, {
    ...good(),
    unthrottled: stored("unthrottled", {
      spread: CALIBRATION_MAX_SPREAD,
      factor: 1.75,
    }),
  });
  assert.equal(loadJobCalibrations(file).unthrottled.factor, 1.75);
});

test("calibration-only verdicts survive the JSON round trip", () => {
  const file = path.join(dirIn(), "only.json");
  const only = (state) => ({
    mode: "calibration-only",
    state,
    factor: 1,
    referenceMs: null,
    batches: [],
    medianMs: null,
    spread: null,
  });
  writeJson(file, {
    unthrottled: only("unthrottled"),
    throttled: only("throttled"),
  });
  const loaded = loadJobCalibrations(file);
  assert.ok(Number.isNaN(loaded.throttled.spread));
  assert.equal(loaded.throttled.factor, 1);
});
