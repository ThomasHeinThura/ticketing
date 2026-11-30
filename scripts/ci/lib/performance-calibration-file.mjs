import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CALIBRATION_BATCHES,
  CALIBRATION_FACTOR_MAX,
  CALIBRATION_FACTOR_MIN,
  CALIBRATION_MAX_SPREAD,
  resolveJobCalibrationLogged,
} from "./performance-calibration.mjs";

/** The job's calibration is resolved once (global setup) and every worker reads this file. */
export const JOB_CALIBRATION_STATES = Object.freeze([
  "unthrottled",
  "throttled",
]);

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
export function loadJobCalibrations(file) {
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
    if (c.mode === "calibration-only") {
      if (c.factor !== 1 || c.referenceMs !== null)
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
      Array.isArray(c.batches) &&
      c.batches.length === CALIBRATION_BATCHES;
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
