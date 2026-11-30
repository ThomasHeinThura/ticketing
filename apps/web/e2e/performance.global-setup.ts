import { chromium, type FullConfig } from "@playwright/test";
import { calibrateJobOnce } from "../../../scripts/ci/lib/performance-calibration-file.mjs";
import {
  G11_CALIBRATION_FILE,
  measureCalibrationRuns,
} from "./helpers/g11-calibration-runner";

/**
 * Resolves the G11 speed calibration once per job (not per worker, so a worker restart after a
 * failed test never draws again) and hands the file to every worker. Throws on instability.
 */
export default async function globalSetup(_config: FullConfig) {
  const file = G11_CALIBRATION_FILE;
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
}
