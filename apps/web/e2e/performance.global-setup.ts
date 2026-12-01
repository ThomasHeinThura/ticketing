import { readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { chromium, type FullConfig } from "@playwright/test";
import {
  describeHost,
  PERFORMANCE_REFERENCE,
} from "../../../scripts/ci/lib/performance-calibration.mjs";
import { calibrateJobOnce } from "../../../scripts/ci/lib/performance-calibration-file.mjs";
import {
  G11_CALIBRATION_FILE,
  measureCalibrationRuns,
} from "./helpers/g11-calibration-runner";

function readCpuinfo() {
  try {
    return readFileSync("/proc/cpuinfo", "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Resolves the G11 speed calibration once per job (not per worker, so a worker restart after a
 * failed test never draws again) and hands the file to every worker. Throws on instability.
 * Logs the runner class evidence here, before any measurement, so it survives a fail-closed run.
 */
export default async function globalSetup(_config: FullConfig) {
  const file = G11_CALIBRATION_FILE;
  const host = describeHost({
    cpuinfoText: readCpuinfo(),
    osCpuModel: os.cpus()[0]?.model,
    parallelism: os.availableParallelism(),
  });
  console.log(
    `G11 host: cpu model ${host.cpuModel}; nproc ${String(host.nproc)}`,
  );
  const pinned =
    PERFORMANCE_REFERENCE.unthrottledMs !== null ||
    PERFORMANCE_REFERENCE.throttledMs !== null;
  console.log(
    `G11 calibration reference R0: ${
      pinned
        ? JSON.stringify(PERFORMANCE_REFERENCE)
        : "UNPINNED; calibration-only, metrics are judged raw"
    }`,
  );
  const browser = await chromium.launch();
  try {
    await calibrateJobOnce({
      file,
      measureBatch: (state) =>
        measureCalibrationRuns(browser, state === "throttled"),
    });
  } finally {
    await browser.close();
  }
  // Playwright runs the returned function after the run, so a stale file is never read later.
  return () => rmSync(file, { force: true });
}
