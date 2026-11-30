import { fileURLToPath } from "node:url";
import type { Browser, Page } from "@playwright/test";
import {
  assertCalibrationSourcePinned,
  CALIBRATION_OPTIONS,
  CALIBRATION_SOURCE,
} from "../../../../scripts/ci/lib/performance-calibration.mjs";
import { PERFORMANCE_BASE_URL } from "./g11-performance-fixture";

/** Set by global setup; names the file every worker reads its job calibration from. */
/**
 * Where global setup writes the job's calibration and every worker reads it: outside
 * Playwright's outputDir (which the runner may clear), overwritten at the start of each run.
 */
export const G11_CALIBRATION_FILE = fileURLToPath(
  new URL(
    "../../node_modules/.cache/g11/job-calibration.json",
    import.meta.url,
  ),
);

export async function installFast4gAndCpuThrottle(page: Page) {
  // Leave the current application document before changing the network profile.
  // Chromium reports ERR_NETWORK_CHANGED for asset requests that were in flight
  // on the existing Vite page when emulateNetworkConditions is applied.
  await page.goto("about:blank");
  const session = await page.context().newCDPSession(page);
  await session.send("Network.enable");
  await session.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 150,
    downloadThroughput: 200_000,
    uploadThroughput: 93_750,
    connectionType: "cellular4g",
  });
  await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  return session;
}

/**
 * Runs the pinned calibration workload in a fresh context of the same browser, in the same
 * CPU-throttle state (4x, or none) as the metric it normalises, and returns the per-run
 * durations with warm-up runs already discarded.
 */
export async function measureCalibrationRuns(
  browser: Browser,
  throttled: boolean,
) {
  assertCalibrationSourcePinned();
  const context = await browser.newContext({
    baseURL: PERFORMANCE_BASE_URL,
    viewport: { width: 1280, height: 720 },
  });
  let session:
    | Awaited<ReturnType<typeof installFast4gAndCpuThrottle>>
    | undefined;
  try {
    const page = await context.newPage();
    if (throttled) session = await installFast4gAndCpuThrottle(page);
    else await page.goto("about:blank");
    return await page.evaluate<number[]>(
      `(${CALIBRATION_SOURCE})(${JSON.stringify(CALIBRATION_OPTIONS)})`,
    );
  } finally {
    await session?.detach().catch(() => undefined);
    await context.close();
  }
}
