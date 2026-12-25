import { expect, it } from "vitest";
import db from "../../../apps/api/src/database";
import { engineWorkerAlive } from "../../../apps/api/src/imports/engine/store";
import {
  claimJobLease,
  releaseJobLease,
} from "../../../apps/api/src/scheduler/repository";
import { resetTestDatabase } from "../helpers/database";

it("reports only an unexpired engine worker lease", async () => {
  await resetTestDatabase();
  const name = "import-run:lease-test";
  expect(
    await db.transaction((tx) => engineWorkerAlive(tx, "lease-test")),
  ).toBe(false);
  expect(await claimJobLease(name, "worker", "1 minute")).toBe(true);
  expect(
    await db.transaction((tx) => engineWorkerAlive(tx, "lease-test")),
  ).toBe(true);
  await releaseJobLease(name, "worker");
  expect(await claimJobLease(name, "expired", "-1 minute")).toBe(true);
  expect(
    await db.transaction((tx) => engineWorkerAlive(tx, "lease-test")),
  ).toBe(false);
});
