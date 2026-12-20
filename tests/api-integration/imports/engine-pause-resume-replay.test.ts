import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { unregisterImportAdapter } from "../../../apps/api/src/imports/engine/adapter";
import {
  runImportRun,
  setImportEngineAutoStart,
} from "../../../apps/api/src/imports/engine/runner";
import {
  clearFakeFixtures,
  fakeReads,
} from "../../../apps/api/src/imports/engine/test-adapter";
import { createApp } from "../../../apps/api/src/index";
import { lockInstanceAdminSerialization } from "../../../apps/api/src/instance/users/repository";
import { resetTestDatabase } from "../helpers/database";
import {
  captureBackendPid,
  createLockBarrier,
  waitForLockBlockedBy,
} from "../helpers/postgres-lock-wait";
import {
  call,
  confirmAll,
  dryRunAndExecuteBody,
  engineFixture,
  makeRecords,
  post,
  registerFake,
  req,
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
  unregisterImportAdapter("import.mcp");
  clearFakeFixtures();
});

type F = Awaited<ReturnType<typeof engineFixture>>;
type EngineReceipt = Record<string, unknown> & {
  id: string;
  state: string;
  version: number;
};

async function prepared(f: F, id: string, count: number) {
  const { app } = createApp();
  const { run, mapping } = await startRun(app, f, id);
  await confirmAll(app, f.key, run.id, mapping.mappingVersion);
  const dry = await dryRunAndExecuteBody(app, f.key, run.id);
  expect(dry.report.counts.processed).toBe(count);
  return { app, run, dry };
}

async function executePrepared(
  app: ReturnType<typeof createApp>["app"],
  key: string,
  runId: string,
  body: unknown,
) {
  await call(app, key, `/api/imports/${runId}/execute`, post(body), 202);
  expect(await runRow(runId)).toMatchObject({
    state: "running",
    enginePhase: "executing",
  });
}

async function runAuditFingerprint(runId: string) {
  const rows = await db
    .select({ id: schema.auditLogTable.id })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.entityType, "import_run"),
        eq(schema.auditLogTable.entityId, runId),
      ),
    );
  return rows.map(({ id }) => id).sort();
}

async function runAuditOperationCount(runId: string, operation: string) {
  const rows = await db
    .select({ after: schema.auditLogTable.after })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.entityType, "import_run"),
        eq(schema.auditLogTable.entityId, runId),
      ),
    );
  return rows.filter(
    (row) =>
      typeof row.after === "object" &&
      row.after !== null &&
      (row.after as Record<string, unknown>).operation === operation,
  ).length;
}

async function importEffectFingerprint(runId: string, projectId: string) {
  const row = await runRow(runId);
  const chunks = await db
    .select({
      id: schema.importChunkTable.id,
      sequence: schema.importChunkTable.sequence,
      state: schema.importChunkTable.state,
      sourceCursor: schema.importChunkTable.sourceCursor,
      pendingPublish: schema.importChunkTable.pendingPublish,
      committedAt: schema.importChunkTable.committedAt,
    })
    .from(schema.importChunkTable)
    .where(eq(schema.importChunkTable.importRunId, runId));
  const workItems = await db
    .select({ id: schema.workItemTable.id })
    .from(schema.workItemTable)
    .where(eq(schema.workItemTable.projectId, projectId));
  return {
    run: {
      state: row.state,
      enginePhase: row.enginePhase,
      pausedReason: row.pausedReason ?? null,
      version: row.version,
      stats: row.stats,
      log: row.log,
      sourceCursor: row.sourceCursor,
      lastCommittedChunk: row.lastCommittedChunk,
      updatedAt: row.updatedAt.toISOString(),
    },
    chunks: chunks
      .map((chunk) => ({
        ...chunk,
        committedAt: chunk.committedAt?.toISOString() ?? null,
      }))
      .sort((left, right) => left.sequence - right.sequence),
    workItemIds: workItems.map(({ id }) => id).sort(),
  };
}

async function waitForRunState(runId: string, state: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const row = await runRow(runId);
    if (row.state === state) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for run state ${state}`);
}

describe("engine pause and resume replay authority", () => {
  it("replays a changed pause receipt without duplicate effects, preserves it after legitimate progress, and refuses lost scope authority", async () => {
    const f = await engineFixture();
    setFakeFixture("pause-replay-changed", {
      records: makeRecords(f.type.key, 20),
    });
    const { app, run, dry } = await prepared(f, "pause-replay-changed", 20);
    await executePrepared(app, f.key, run.id, dry.body);
    const runningRow = await runRow(run.id);
    const init = post({}, "pause-changed-replay");
    const path = `/api/imports/${run.id}/pause`;

    const first = await req(app, f.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as EngineReceipt;
    expect(receipt).toMatchObject({
      id: run.id,
      state: "paused",
      pausedReason: "operator",
      version: runningRow.version + 1,
    });
    const pausedRow = await runRow(run.id);
    const auditsAfterWrite = await runAuditFingerprint(run.id);

    const replay = await req(app, f.key, path, init);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(await runRow(run.id)).toMatchObject({
      version: pausedRow.version,
      state: "paused",
      pausedReason: "operator",
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterWrite);

    await call(app, f.key, `/api/imports/${run.id}/resume`, post(), 200);
    expect(await runImportRun(run.id)).toMatchObject({
      status: "completed",
    });
    const completedRow = await runRow(run.id);
    expect(completedRow).toMatchObject({
      state: "completed",
      enginePhase: "completed",
    });
    expect(completedRow.version).toBeGreaterThan(receipt.version);
    const auditsAfterProgress = await runAuditFingerprint(run.id);
    expect(auditsAfterProgress.length).toBeGreaterThan(auditsAfterWrite.length);

    const historical = await req(app, f.key, path, init);
    expect(historical.status, await historical.clone().text()).toBe(200);
    expect(historical.headers.get("idempotent-replayed")).toBe("true");
    expect(await historical.json()).toEqual(receipt);
    expect(await runRow(run.id)).toMatchObject({
      version: completedRow.version,
      state: "completed",
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterProgress);

    await db
      .update(schema.userTable)
      .set({ role: "user" })
      .where(eq(schema.userTable.id, f.user.id));
    const adminDenied = await req(app, f.key, path, init);
    expect(adminDenied.status).toBe(403);
    expect(adminDenied.headers.get("idempotent-replayed")).toBeNull();

    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, f.user.id));
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, f.project.id));
    const projectDenied = await req(app, f.key, path, init);
    expect(projectDenied.status).toBe(404);
    expect(projectDenied.headers.get("idempotent-replayed")).toBeNull();
    expect(await runRow(run.id)).toMatchObject({
      version: completedRow.version,
      state: "completed",
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterProgress);
  });

  it("replays a changed resume receipt without a second mutation or audit and preserves it after completion", async () => {
    const f = await engineFixture();
    setFakeFixture("resume-replay-changed", {
      records: makeRecords(f.type.key, 20),
    });
    const { app, run, dry } = await prepared(f, "resume-replay-changed", 20);
    await executePrepared(app, f.key, run.id, dry.body);
    await call(app, f.key, `/api/imports/${run.id}/pause`, post(), 200);
    const pausedRow = await runRow(run.id);
    const init = post({}, "resume-changed-replay");
    const path = `/api/imports/${run.id}/resume`;

    const first = await req(app, f.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as EngineReceipt;
    expect(receipt).toMatchObject({
      id: run.id,
      state: "running",
      pausedReason: null,
      version: pausedRow.version + 1,
    });
    const runningRow = await runRow(run.id);
    const auditsAfterWrite = await runAuditFingerprint(run.id);

    const replay = await req(app, f.key, path, init);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(await runRow(run.id)).toMatchObject({
      version: runningRow.version,
      state: "running",
      pausedReason: null,
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterWrite);

    expect(await runImportRun(run.id)).toMatchObject({ status: "completed" });
    const completedRow = await runRow(run.id);
    const auditsAfterProgress = await runAuditFingerprint(run.id);
    const historical = await req(app, f.key, path, init);
    expect(historical.status, await historical.clone().text()).toBe(200);
    expect(historical.headers.get("idempotent-replayed")).toBe("true");
    expect(await historical.json()).toEqual(receipt);
    expect(await runRow(run.id)).toMatchObject({
      version: completedRow.version,
      state: "completed",
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterProgress);
  });

  it("persists authorized pause and resume no-op receipts without either call duplicating a mutation or audit", async () => {
    const f = await engineFixture();
    setFakeFixture("run-control-replay-noop", {
      records: makeRecords(f.type.key, 20),
    });
    const { app, run, dry } = await prepared(f, "run-control-replay-noop", 20);
    await executePrepared(app, f.key, run.id, dry.body);
    const runningBefore = await runRow(run.id);
    const auditsBeforeResumeNoop = await runAuditFingerprint(run.id);
    const resumeInit = post({}, "resume-noop-replay");
    const resumePath = `/api/imports/${run.id}/resume`;

    const firstResume = await req(app, f.key, resumePath, resumeInit);
    expect(firstResume.status, await firstResume.clone().text()).toBe(200);
    const resumeReceipt = (await firstResume.json()) as EngineReceipt;
    expect(resumeReceipt).toMatchObject({
      state: "running",
      pausedReason: null,
      version: runningBefore.version,
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsBeforeResumeNoop);
    expect(await runRow(run.id)).toMatchObject({
      version: runningBefore.version,
      state: "running",
    });

    const replayedResume = await req(app, f.key, resumePath, resumeInit);
    expect(replayedResume.status, await replayedResume.clone().text()).toBe(
      200,
    );
    expect(replayedResume.headers.get("idempotent-replayed")).toBe("true");
    expect(await replayedResume.json()).toEqual(resumeReceipt);
    expect(await runAuditFingerprint(run.id)).toEqual(auditsBeforeResumeNoop);
    expect(await runRow(run.id)).toMatchObject({
      version: runningBefore.version,
      state: "running",
    });

    await call(app, f.key, `/api/imports/${run.id}/pause`, post(), 200);
    const pausedBefore = await runRow(run.id);
    const auditsBeforePauseNoop = await runAuditFingerprint(run.id);
    const pauseInit = post({}, "pause-noop-replay");
    const pausePath = `/api/imports/${run.id}/pause`;

    const firstPause = await req(app, f.key, pausePath, pauseInit);
    expect(firstPause.status, await firstPause.clone().text()).toBe(200);
    const pauseReceipt = (await firstPause.json()) as EngineReceipt;
    expect(pauseReceipt).toMatchObject({
      state: "paused",
      pausedReason: "operator",
      version: pausedBefore.version,
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsBeforePauseNoop);
    expect(await runRow(run.id)).toMatchObject({
      version: pausedBefore.version,
      state: "paused",
    });

    const replayedPause = await req(app, f.key, pausePath, pauseInit);
    expect(replayedPause.status, await replayedPause.clone().text()).toBe(200);
    expect(replayedPause.headers.get("idempotent-replayed")).toBe("true");
    expect(await replayedPause.json()).toEqual(pauseReceipt);
    expect(await runAuditFingerprint(run.id)).toEqual(auditsBeforePauseNoop);
    expect(await runRow(run.id)).toMatchObject({
      version: pausedBefore.version,
      state: "paused",
    });
  });

  it("exact resume replay causes no runner, audit or database effects, and a fresh different-key resume restarts the run without a duplicate audit", async () => {
    const f = await engineFixture();
    const records = makeRecords(f.type.key, 20);
    setFakeFixture("resume-replay-no-reexecution", { records });
    const { app, run, dry } = await prepared(
      f,
      "resume-replay-no-reexecution",
      20,
    );
    await executePrepared(app, f.key, run.id, dry.body);
    await call(app, f.key, `/api/imports/${run.id}/pause`, post(), 200);
    const init = post({}, "resume-no-reexecution-replay");
    const path = `/api/imports/${run.id}/resume`;

    const first = await req(app, f.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as EngineReceipt;
    expect(receipt.state).toBe("running");
    expect(await runAuditOperationCount(run.id, "resumed")).toBe(1);
    const auditsAfterResume = await runAuditFingerprint(run.id);
    const effectsAfterResume = await importEffectFingerprint(
      run.id,
      f.project.id,
    );
    const readsAfterResume = fakeReads.length;

    let releaseHold: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    setFakeFixture("resume-replay-no-reexecution", {
      records,
      holdAtCursor: { cursor: null, until: hold },
    });

    setImportEngineAutoStart(true);
    try {
      const replay = await req(app, f.key, path, init);
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(await replay.json()).toEqual(receipt);

      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(fakeReads).toHaveLength(readsAfterResume);
      expect(await importEffectFingerprint(run.id, f.project.id)).toEqual(
        effectsAfterResume,
      );
      expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterResume);

      // Production restart for a run left `running` with no worker: an explicitly fresh
      // resume under a different key. The run is already running, so it is a state no-op
      // with no second mutation or audit; its post-commit kick starts the runner.
      releaseHold();
      const fresh = await req(
        app,
        f.key,
        path,
        post({}, "resume-fresh-restart"),
      );
      expect(fresh.status, await fresh.clone().text()).toBe(200);
      expect(fresh.headers.get("idempotent-replayed")).toBeNull();
      const freshReceipt = (await fresh.json()) as EngineReceipt;
      expect(freshReceipt).toMatchObject({
        id: run.id,
        state: "running",
        version: receipt.version,
      });

      const completedRow = await waitForRunState(run.id, "completed");
      expect(completedRow).toMatchObject({ enginePhase: "completed" });
      expect(fakeReads.length).toBeGreaterThan(readsAfterResume);
      expect(await runAuditOperationCount(run.id, "resumed")).toBe(1);
    } finally {
      releaseHold();
      setImportEngineAutoStart(false);
    }
  });

  it("waits for an in-flight administrator change before serving a parked control receipt", async () => {
    const f = await engineFixture();
    setFakeFixture("pause-replay-admin-race", {
      records: makeRecords(f.type.key, 20),
    });
    const { app, run, dry } = await prepared(f, "pause-replay-admin-race", 20);
    await executePrepared(app, f.key, run.id, dry.body);
    const init = post({}, "pause-admin-race-replay");
    const path = `/api/imports/${run.id}/pause`;
    expect((await req(app, f.key, path, init)).status).toBe(200);
    const auditsAfterWrite = await runAuditFingerprint(run.id);

    const barrier = createLockBarrier();
    const demotion = db.transaction(async (tx) => {
      await lockInstanceAdminSerialization(tx);
      await tx
        .update(schema.userTable)
        .set({ role: "user" })
        .where(eq(schema.userTable.id, f.user.id));
      barrier.setBackendPid(await captureBackendPid(tx));
      barrier.park();
      await barrier.releaseGate;
    });
    await barrier.parked;

    const replayPromise = req(app, f.key, path, init);
    try {
      await waitForLockBlockedBy(barrier.getBackendPid());
      barrier.release();
      const [replay] = await Promise.all([replayPromise, demotion]);
      expect(replay.status).toBe(403);
      expect(replay.headers.get("idempotent-replayed")).toBeNull();
    } finally {
      barrier.release();
    }
    expect(await runRow(run.id)).toMatchObject({
      state: "paused",
      pausedReason: "operator",
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterWrite);
  });
});
