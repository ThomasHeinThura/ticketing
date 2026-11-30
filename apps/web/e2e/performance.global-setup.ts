import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type FullConfig } from "@playwright/test";
import { calibrateJobOnce } from "../../../scripts/ci/lib/performance-calibration-file.mjs";
import {
  G11_CALIBRATION_ENV,
  measureCalibrationRuns,
} from "./helpers/g11-calibration-runner";

/**
 * Resolves the G11 speed calibration once per job (not per worker, so a worker restart after a
 * failed test never draws again) and hands the file to every worker. Throws on instability.
 */
export default async function globalSetup(_config: FullConfig) {
  // A fresh directory per run: Playwright may clear its outputDir, and two runs in one
  // checkout must never share or delete each other's calibration.
  const file = path.join(
    mkdtempSync(path.join(os.tmpdir(), "g11-calibration-")),
    "job-calibration.json",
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
  process.env[G11_CALIBRATION_ENV] = file;
}
