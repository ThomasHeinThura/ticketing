import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CALIBRATION_BATCHES,
  CALIBRATION_FACTOR_MAX,
  CALIBRATION_FACTOR_MIN,
  CALIBRATION_MAX_SPREAD,
  PERFORMANCE_REFERENCE,
  resolveJobCalibrationLogged,
} from "./performance-calibration.mjs";

/** The job's calibration is resolved once (global setup) and every worker reads this file. */
export const JOB_CALIBRATION_STATES = Object.freeze([
  "unthrottled",
  "throttled",
]);

/** The per-batch and verdict log lines of one resolved state (kept with the global setup log). */
export function describeJobCalibration(calibration) {
  const { state } = calibration;
  const lines = calibration.batches.map(
    (batch, index) =>
      `G11 calibration job batch ${index + 1} [${state}]: runs (${batch.runs
        .map((value) => value.toFixed(2))
        .join(
          ", ",
        )}); median ${batch.medianMs.toFixed(2)}; spread ${batch.spread.toFixed(3)}`,
  );
  lines.push(
    `G11 calibration job [${state}]: mode ${calibration.mode}; median of batch medians ${calibration.medianMs.toFixed(2)}; max spread ${calibration.spread.toFixed(3)}; R0 ${calibration.referenceMs ?? "unpinned"}; factor ${
      calibration.mode === "calibrated"
        ? calibration.factor.toFixed(3)
        : "1 (not applied)"
    }${calibration.note ? `; note ${calibration.note}` : ""}`,
  );
  return lines;
}

/**
 * Resolves both throttle states exactly once and writes them to `file`. `measureBatch(state)`
 * returns one batch of raw run durations. Throws (fail closed, no file left behind) when
 * resolveJobCalibration throws: spread, factor, R0 pin, or batch shape; none of those bounds
 * is changed here.
 */
export async function calibrateJobOnce({
  file,
  measureBatch,
  log = console.log,
}) {
  rmSync(file, { force: true });
  const calibrations = {};
  for (const state of JOB_CALIBRATION_STATES) {
    const batches = [];
    for (let index = 0; index < CALIBRATION_BATCHES; index += 1)
      batches.push(await measureBatch(state));
    calibrations[state] = resolveJobCalibrationLogged({ batches, state }, log);
    for (const line of describeJobCalibration(calibrations[state])) log(line);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(calibrations));
  return calibrations;
}

const failClosed = (file, why) =>
  new Error(
    `The G11 job calibration file ${file} is ${why}; failing closed. Global setup must resolve it once per job.`,
  );

const finite = (value) => typeof value === "number" && Number.isFinite(value);

/**
 * Reads and re-validates the job calibration for a worker. Anything missing or malformed
 * throws; a worker never calibrates for itself and never runs without a verdict.
 */
export function loadJobCalibrations(file, reference = PERFORMANCE_REFERENCE) {
  if (!file) throw failClosed("(unset)", "not configured");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw failClosed(
      file,
      `missing or not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const out = {};
  for (const state of JOB_CALIBRATION_STATES) {
    const c = parsed?.[state];
    if (!c || typeof c !== "object" || c.state !== state)
      throw failClosed(file, `missing the ${state} calibration`);
    const pin = reference[`${state}Ms`] ?? null;
    if ((pin === null) !== (c.mode === "calibration-only"))
      throw failClosed(file, `inconsistent with the R0 pin (${state})`);
    if (c.mode === "calibration-only") {
      const optional = (v) => v == null || finite(v);
      if (
        c.factor !== 1 ||
        c.referenceMs !== null ||
        !optional(c.medianMs) ||
        !optional(c.spread)
      )
        throw failClosed(file, `malformed (${state} calibration-only)`);
      // JSON turns the NaN of a failed calibration-only summary into null.
      out[state] = {
        ...c,
        medianMs: c.medianMs ?? Number.NaN,
        spread: c.spread ?? Number.NaN,
        batches: Array.isArray(c.batches) ? c.batches : [],
      };
      continue;
    }
    const ok =
      c.mode === "calibrated" &&
      finite(c.factor) &&
      finite(c.referenceMs) &&
      finite(c.medianMs) &&
      finite(c.spread) &&
      c.referenceMs === pin &&
      c.medianMs > 0 &&
      c.spread >= 0 &&
      Array.isArray(c.batches) &&
      c.batches.length === CALIBRATION_BATCHES &&
      c.batches.every(
        (b) =>
          b &&
          Array.isArray(b.runs) &&
          b.runs.every(finite) &&
          finite(b.medianMs) &&
          finite(b.spread),
      );
    if (!ok) throw failClosed(file, `malformed (${state} calibration)`);
    if (
      c.spread > CALIBRATION_MAX_SPREAD ||
      c.factor < CALIBRATION_FACTOR_MIN ||
      c.factor > CALIBRATION_FACTOR_MAX
    )
      throw failClosed(file, `out of bounds (${state} calibration)`);
    out[state] = c;
  }
  return out;
}
