/**
 * The per-run worker lease: a superseded worker cannot write after a takeover, while one failed
 * renewal or ownership read does not stop a worker that still owns its lease.
 */
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { unregisterImportAdapter } from "../../../apps/api/src/imports/engine/adapter";
import {
  type RunnerOptions,
  runImportRunJob,
  setImportEngineAutoStart,
} from "../../../apps/api/src/imports/engine/runner";
import { clearFakeFixtures } from "../../../apps/api/src/imports/engine/test-adapter";
import { createApp } from "../../../apps/api/src/index";
import { JobExecutionReservationLostError } from "../../../apps/api/src/scheduler/leader-lock";
import * as leases from "../../../apps/api/src/scheduler/repository";
import { resetTestDatabase } from "../helpers/database";
import {
  call,
  confirmAll,
  dryRunAndExecuteBody,
  engineFixture,
  makeRecords,
  post,
  registerFake,
  runRow,
  setFakeFixture,
  startRun,
} from "./engine-helpers";

beforeEach(async () => {
  await resetTestDatabase();
  setImportEngineAutoStart(false);
  clearFakeFixtures();
  registerFake(10);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  unregisterImportAdapter("import.mcp");
});

const pgError = (code: string) =>
  Object.assign(new Error(`injected ${code}`), { code });
const itemCount = async () =>
  (await db.select().from(schema.workItemTable)).length;
const leaseName = (runId: string) => `import-run:${runId}`;
const leaseOwner = async (runId: string) =>
  (
    await db
      .select({ owner: schema.jobLeaseTable.owner })
      .from(schema.jobLeaseTable)
      .where(eq(schema.jobLeaseTable.name, leaseName(runId)))
  )[0]?.owner;
const takeOver = (runId: string) =>
  db
    .update(schema.jobLeaseTable)
    .set({ owner: "successor" })
    .where(eq(schema.jobLeaseTable.name, leaseName(runId)));

async function executed(id: string) {
  const f = await engineFixture();
  setFakeFixture(id, { records: makeRecords(f.type.key, 30) });
  const { app } = createApp();
  const { run, mapping } = await startRun(app, f, id);
  await confirmAll(app, f.key, run.id, mapping.mappingVersion);
  const dry = await dryRunAndExecuteBody(app, f.key, run.id);
  await call(app, f.key, `/api/imports/${run.id}/execute`, post(dry.body), 202);
  return run;
}

describe("superseded engine worker", () => {
  it.each([
    { stage: "chunk" as const, items: 0, options: {} },
    { stage: "finalize" as const, items: 30, options: {} },
    {
      stage: "pause" as const,
      items: 0,
      options: {
        duringChunk: async () => {
          throw pgError("22P02");
        },
      } satisfies RunnerOptions,
    },
  ])("cannot $stage after a takeover", async ({ stage, items, options }) => {
    const run = await executed(`takeover-${stage}`);
    let before: Awaited<ReturnType<typeof runRow>> | undefined;
    const takeOverAt = async (next: string) => {
      if (next !== stage) return;
      before = await runRow(run.id);
      await takeOver(run.id);
    };
    await expect(
      runImportRunJob(run.id, {
        ...options,
        beforeWriteTx: takeOverAt,
        beforePauseTx: () => takeOverAt("pause"),
      }),
    ).rejects.toBeInstanceOf(JobExecutionReservationLostError);
    expect(before?.state).toBe("running");
    expect(await runRow(run.id)).toMatchObject({
      state: "running",
      pausedReason: null,
      version: before?.version,
    });
    expect(await itemCount()).toBe(items);
    expect(await leaseOwner(run.id)).toBe("successor");
  });

  it("holds the lease through commit and renews it after a long chunk", async () => {
    const run = await executed("held");
    let chunk = 0;
    const outcome = await runImportRunJob(run.id, {
      duringChunk: async (tx) => {
        chunk += 1;
        if (chunk !== 1) return;
        await expect(
          db.transaction(async (other) => {
            await other.execute(sql`SET LOCAL lock_timeout = '250ms'`);
            await leases.claimJobLease(
              leaseName(run.id),
              "successor",
              "1 minute",
              other,
            );
          }),
        ).rejects.toMatchObject({ cause: { code: "55P03" } });
        // Stands in for a chunk that outlives its TTL while the renewal timer waits on the lock.
        await tx.execute(sql`UPDATE job_lease
          SET expires_at = (now() AT TIME ZONE 'UTC') + interval '1 millisecond'
          WHERE name = ${leaseName(run.id)}`);
      },
    });
    expect(outcome).toMatchObject({ status: "completed", chunks: 3 });
    expect(await itemCount()).toBe(30);
  });
});

describe("transient lease failures", () => {
  it("survives one failed renewal while the lease is still owned", async () => {
    const run = await executed("renewal");
    const renew = vi.spyOn(leases, "renewJobLease");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let failed = false;
    const outcome = await runImportRunJob(run.id, {
      beforeWriteTx: async () => {
        if (failed) return;
        failed = true;
        renew.mockRejectedValueOnce(pgError("ECONNRESET"));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(renew).toHaveBeenCalledTimes(1);
      },
    });
    expect(outcome).toMatchObject({ status: "completed", chunks: 3 });
    expect(await itemCount()).toBe(30);
  });

  it("retries a transient failure of the ownership query", async () => {
    const run = await executed("ownership");
    const owns = vi.spyOn(leases, "ownsJobLease");
    let failed = false;
    const outcome = await runImportRunJob(run.id, {
      beforeSnapshot: async () => {
        if (failed) return;
        failed = true;
        owns.mockRejectedValueOnce(pgError("ECONNRESET"));
        throw pgError("ECONNRESET");
      },
    });
    expect(outcome).toMatchObject({ status: "completed", chunks: 3 });
    expect(await itemCount()).toBe(30);
  });
});
