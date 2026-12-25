/**
 * The per-run worker lease: a superseded worker cannot write after a takeover, while one failed
 * renewal or ownership read does not stop a worker that still owns its lease.
 */
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { importLossTable } from "../../../apps/api/src/database/schema-imports";
import { unregisterImportAdapter } from "../../../apps/api/src/imports/engine/adapter";
import {
  type RunnerOptions,
  runImportRunJob,
  setImportEngineAutoStart,
} from "../../../apps/api/src/imports/engine/runner";
import { clearFakeFixtures } from "../../../apps/api/src/imports/engine/test-adapter";
import { setImportAttachmentDependencies } from "../../../apps/api/src/imports/writer";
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
  setImportAttachmentDependencies(null);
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

async function executed(
  id: string,
  records = (typeKey: string) => makeRecords(typeKey, 30),
) {
  const f = await engineFixture();
  setFakeFixture(id, { records: records(f.type.key) });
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

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
]);
const stored = { ok: true as const, bytes: PNG, contentType: "image/png" };
const lost = { ok: false as const, code: "failed" as const };

function gate() {
  let release!: (value: typeof stored | typeof lost) => void;
  const promise = new Promise<typeof stored | typeof lost>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("superseded engine worker: attachment recovery", () => {
  it.each([
    { late: "a loss", first: lost, second: stored, files: 1, losses: 0 },
    { late: "the file", first: stored, second: lost, files: 0, losses: 1 },
  ])(
    "cannot record $late while its successor is still downloading",
    async ({ first, second, files, losses }) => {
      const run = await executed("attachment-takeover", (typeKey) =>
        makeRecords(typeKey, 1).map((record) => ({
          ...record,
          attachments: [
            {
              sourceId: "a1",
              url: "https://files.source.example.test/a.png",
              filename: "a.png",
            },
          ],
        })),
      );
      const paused = [gate(), gate()] as const;
      const download = vi.fn(
        () => paused[download.mock.calls.length === 1 ? 0 : 1].promise,
      );
      const remove = vi.fn(async () => {});
      setImportAttachmentDependencies({
        download,
        put: async () => {},
        remove,
      });
      const pendingAttachments = async () =>
        (await db.select().from(schema.importChunkTable))[0]?.report
          .pendingAttachments ?? [];
      const outcomes = async () => ({
        files: (await db.select().from(schema.attachmentTable)).length,
        losses: (await db.select().from(importLossTable)).length,
      });

      const superseded = runImportRunJob(run.id);
      superseded.catch(() => {});
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1), 30_000);
      const stalled = await leaseOwner(run.id);
      // The first worker stalls past its lease and a second one claims it.
      await db.execute(sql`UPDATE job_lease
        SET expires_at = (now() AT TIME ZONE 'UTC') - interval '1 second'
        WHERE name = ${leaseName(run.id)}`);
      const successor = runImportRunJob(run.id);
      successor.catch(() => {});
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2), 30_000);
      expect(await leaseOwner(run.id)).not.toBe(stalled);

      paused[0].release(first);
      await expect(superseded).rejects.toBeInstanceOf(
        JobExecutionReservationLostError,
      );
      expect(await outcomes()).toEqual({ files: 0, losses: 0 });
      expect(await pendingAttachments()).toHaveLength(1);

      paused[1].release(second);
      await expect(successor).resolves.toMatchObject({ status: "completed" });
      expect(await outcomes()).toEqual({ files, losses });
      expect(await pendingAttachments()).toHaveLength(0);
      expect(await runRow(run.id)).toMatchObject({
        state: "completed",
        pausedReason: null,
      });
    },
  );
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
