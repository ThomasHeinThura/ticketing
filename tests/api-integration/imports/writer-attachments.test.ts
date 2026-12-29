import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import {
  importLossTable,
  importRecordLinkTable,
} from "../../../apps/api/src/database/schema-imports";
import {
  commitImportChunk,
  drainImportAttachmentJobs,
  reconcileImportLossIndex,
  resumePendingImportAttachments,
} from "../../../apps/api/src/imports/service";
import {
  type ImportAttachmentJob,
  markMissingImportSourcesStale,
  setImportAttachmentDependencies,
} from "../../../apps/api/src/imports/writer";
import {
  listPendingImportAttachmentJobs,
  settleChunkAttachments,
} from "../../../apps/api/src/imports/writer/attachments";
import { createApp } from "../../../apps/api/src/index";
import { resetTestDatabase } from "../helpers/database";
import {
  commitChunk,
  createRun,
  getReport,
  idempotentJson,
  previewChunk,
  record,
  request,
  writerFixture,
} from "./writer-fixture";

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
]);
const URL_OK = "https://files.source.example.test/a/diagram.png";

let root: string;
// biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
const originalRoot = process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
// biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
const originalDriver = process.env.TASKDESK_STORAGE_DRIVER;

beforeEach(async () => {
  await resetTestDatabase();
  root = await mkdtemp(path.join(tmpdir(), "p6b-attachments-"));
  process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = root;
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
  delete process.env.TASKDESK_STORAGE_DRIVER;
});

afterEach(async () => {
  setImportAttachmentDependencies(null);
  await rm(root, { recursive: true, force: true });
  if (originalRoot === undefined)
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
    delete process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
  else process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = originalRoot;
  if (originalDriver !== undefined)
    process.env.TASKDESK_STORAGE_DRIVER = originalDriver;
});

function attachmentRecord(
  f: Awaited<ReturnType<typeof writerFixture>>,
  sourceId: string,
  attachments: Array<Record<string, unknown>>,
) {
  return record(f, sourceId, { attachments });
}

describe("import writer: attachments (IM-4, download failure edge case)", () => {
  it("downloads, stores and records an attachment with provenance, staff-visible only", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const download = vi.fn(async () => ({
      ok: true as const,
      bytes: PNG,
      contentType: "image/png",
    }));
    setImportAttachmentDependencies({ download });
    const run = await createRun(app, f, "att-ok");
    const { commit } = await commitChunk(app, f, run.id, "c1", [
      attachmentRecord(f, "A-1", [
        {
          sourceId: "att-1",
          url: URL_OK,
          filename: "diagram.png",
          mimeType: "image/png",
          authorEmail: "gone.author@example.test",
          authorName: "Gone Author",
          createdAt: "2022-02-02T02:02:02.000Z",
        },
      ]),
    ]);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith(
      URL_OK,
      expect.objectContaining({ maxBytes: expect.any(Number) }),
    );
    const targetId = commit.rows[0]?.targetId as string;
    const [attachment] = await db
      .select()
      .from(schema.attachmentTable)
      .where(eq(schema.attachmentTable.workItemId, targetId));
    expect(attachment).toMatchObject({
      state: "ready",
      filename: "diagram.png",
      mimeType: "image/png",
      size: PNG.byteLength,
      customerVisible: false,
    });
    expect(attachment?.createdAt.toISOString()).toBe(
      "2022-02-02T02:02:02.000Z",
    );
    const stored = await readFile(
      path.join(root, attachment?.objectKey as string),
    );
    expect(new Uint8Array(stored)).toEqual(PNG);
    const [placeholder] = await db
      .select()
      .from(schema.personTable)
      .where(eq(schema.personTable.isPlaceholder, true));
    expect(attachment?.uploadedBy).toBe(placeholder?.id);
    const [provenance] = await db
      .select()
      .from(schema.importProvenanceTable)
      .where(
        eq(schema.importProvenanceTable.entityId, attachment?.id as string),
      );
    expect(provenance).toMatchObject({
      entityType: "attachment",
      system: "att-ok",
      externalId: "issue:A-1#attachment:att-1",
      url: URL_OK,
      origin: "imported",
    });
    const activity = await db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.verb, "attachment.added"));
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      visibility: "internal",
      origin: "imported",
    });
    const report = await getReport(app, f, run.id);
    expect(report.chunks[0]?.lossCounts).toBeUndefined();
  });

  it("imports the item and reports a failed download as a loss carrying the source URL", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    setImportAttachmentDependencies({
      download: async () => ({ ok: false as const, code: "failed" as const }),
    });
    const run = await createRun(app, f, "att-fail");
    const { commit } = await commitChunk(app, f, run.id, "c1", [
      record(f, "A-2", {
        comments: [{ sourceId: "c", body: "Comment survives" }],
        attachments: [
          {
            sourceId: "gone",
            url: "https://files.source.example.test/missing.png",
            filename: "missing.png",
          },
        ],
      }),
    ]);
    expect(commit.counts).toMatchObject({ created: 1 });
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);
    expect(await db.select().from(schema.commentTable)).toHaveLength(1);
    const report = await getReport(app, f, run.id);
    expect(report.chunks[0]?.lossCounts).toEqual({
      attachment_download_failed: 1,
    });
    expect(report.chunks[0]?.losses).toEqual([
      expect.objectContaining({
        code: "attachment_download_failed",
        entity: "attachment",
        sourceId: "A-2",
        entitySourceId: "gone",
        sourceUrl: "https://files.source.example.test/missing.png",
      }),
    ]);
  });

  it("reports a refused destination from the real guarded client (SSRF) as a download loss", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "att-ssrf");
    await commitChunk(app, f, run.id, "c1", [
      attachmentRecord(f, "S-1", [
        {
          sourceId: "loop",
          url: "https://127.0.0.1/secret.png",
          filename: "secret.png",
        },
        {
          sourceId: "meta",
          url: "https://169.254.169.254/latest.png",
          filename: "latest.png",
        },
        {
          sourceId: "local",
          url: "https://localhost/x.png",
          filename: "x.png",
        },
      ]),
    ]);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);
    const report = await getReport(app, f, run.id);
    expect(report.chunks[0]?.lossCounts).toEqual({
      attachment_download_failed: 3,
    });
  });

  it("reports oversized, disallowed and mismatching attachments without storing anything", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    await db
      .update(schema.instanceSettingTable)
      .set({ attachmentMaxBytes: 64 });
    const put = vi.fn(async () => {});
    const download = vi.fn(async (url: string) =>
      url.includes("text-as-png")
        ? {
            ok: true as const,
            bytes: new TextEncoder().encode("not a png at all"),
            contentType: null,
          }
        : url.includes("big")
          ? { ok: false as const, code: "too_large" as const }
          : { ok: true as const, bytes: PNG, contentType: "image/png" },
    );
    setImportAttachmentDependencies({ download, put });
    const run = await createRun(app, f, "att-limits");
    await commitChunk(app, f, run.id, "c1", [
      attachmentRecord(f, "L-1", [
        {
          sourceId: "declared-big",
          url: "https://files.source.example.test/big-declared.png",
          filename: "big-declared.png",
          size: 999,
        },
        {
          sourceId: "streamed-big",
          url: "https://files.source.example.test/big.png",
          filename: "big.png",
        },
        {
          sourceId: "exe",
          url: "https://files.source.example.test/run.exe",
          filename: "run.exe",
        },
        {
          sourceId: "mismatch",
          url: "https://files.source.example.test/text-as-png.png",
          filename: "text-as-png.png",
        },
        { sourceId: "fine", url: URL_OK, filename: "fine.png" },
      ]),
    ]);
    const report = await getReport(app, f, run.id);
    expect(report.chunks[0]?.lossCounts).toEqual({
      attachment_too_large: 2,
      attachment_type_not_allowed: 1,
      attachment_content_mismatch: 1,
    });
    // the declared-oversize and disallowed ones were never fetched
    expect(download.mock.calls.map((call) => call[0])).toEqual([
      "https://files.source.example.test/big.png",
      "https://files.source.example.test/text-as-png.png",
      URL_OK,
    ]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(1);
    for (const loss of report.chunks[0]?.losses ?? [])
      expect(loss.sourceUrl).toMatch(
        /^https:\/\/files\.source\.example\.test\//u,
      );
  });

  it("does not download again on a rerun and never duplicates the attachment", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const download = vi.fn(async () => ({
      ok: true as const,
      bytes: PNG,
      contentType: "image/png",
    }));
    setImportAttachmentDependencies({ download });
    const records = () => [
      attachmentRecord(f, "RR-1", [
        { sourceId: "same", url: URL_OK, filename: "diagram.png" },
      ]),
    ];
    const run1 = await createRun(app, f, "att-rerun");
    await commitChunk(app, f, run1.id, "c1", records());
    const run2 = await createRun(app, f, "att-rerun");
    await commitChunk(app, f, run2.id, "c1", records());
    expect(download).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(1);
    expect(
      await db
        .select()
        .from(schema.importProvenanceTable)
        .where(eq(schema.importProvenanceTable.entityType, "attachment")),
    ).toHaveLength(1);
  });

  it("keeps an attachment fresh on a rerun and marks a removed one stale (P6-R1-05)", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    setImportAttachmentDependencies({
      download: vi.fn(async () => ({
        ok: true as const,
        bytes: PNG,
        contentType: "image/png",
      })),
    });
    const both = [
      { sourceId: "keep", url: URL_OK, filename: "keep.png" },
      { sourceId: "drop", url: URL_OK, filename: "drop.png" },
    ];
    const run1 = await createRun(app, f, "att-stale");
    await commitChunk(app, f, run1.id, "c1", [
      attachmentRecord(f, "ST-1", both),
    ]);
    // The source no longer lists "drop"; "keep" is still there (its download is skipped).
    const run2 = await createRun(app, f, "att-stale");
    await commitChunk(app, f, run2.id, "c1", [
      attachmentRecord(f, "ST-1", [both[0] as (typeof both)[number]]),
    ]);
    await db.transaction((tx) =>
      markMissingImportSourcesStale(tx, {
        workspaceId: f.workspace.id,
        pluginId: "import.mcp",
        sourceRef: "att-stale",
        currentRunId: run2.id,
      }),
    );
    const rows = await db
      .select()
      .from(schema.importProvenanceTable)
      .where(eq(schema.importProvenanceTable.entityType, "attachment"));
    const keep = rows.find((row) =>
      row.externalId.endsWith("#attachment:keep"),
    );
    const drop = rows.find((row) =>
      row.externalId.endsWith("#attachment:drop"),
    );
    expect(keep).toMatchObject({ importRunId: run2.id, staleAt: null });
    expect(drop?.staleAt).not.toBeNull();
    expect(drop?.importRunId).toBe(run1.id);
  });

  it("reports a storage failure and removes the stored object when the row cannot be written", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "att-storage");
    const remove = vi.fn(async () => {});
    setImportAttachmentDependencies({
      download: async () => ({
        ok: true as const,
        bytes: PNG,
        contentType: null,
      }),
      put: async () => {
        throw new Error("storage offline");
      },
      remove,
    });
    const job = (workItemId: string): ImportAttachmentJob => ({
      workspaceId: f.workspace.id,
      organisationId: f.workspace.organisationId,
      projectId: f.project.id,
      runId: run.id,
      pluginId: "import.mcp",
      system: "att-storage",
      chunkRowId: randomUUID(),
      workItemId,
      sourceType: "issue",
      sourceId: "ST-1",
      attachment: { sourceId: "a", url: URL_OK, filename: "diagram.png" },
      uploaderPersonId: null,
      attachmentOrganisationId: null,
      attempts: 2, // this pass is the last allowed attempt, so the failure is reported
    });
    const failed = await drainImportAttachmentJobs([job("whatever")]);
    expect(failed.losses).toEqual([
      expect.objectContaining({
        code: "attachment_storage_unavailable",
        sourceUrl: URL_OK,
      }),
    ]);

    // storage works, but the item vanished before the row was written: the object is removed again
    setImportAttachmentDependencies({
      download: async () => ({
        ok: true as const,
        bytes: PNG,
        contentType: null,
      }),
      put: async () => {},
      remove,
    });
    const orphaned = await drainImportAttachmentJobs([job("missing-item")]);
    expect(orphaned.losses).toEqual([
      expect.objectContaining({ code: "attachment_storage_unavailable" }),
    ]);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);
  });

  it("settles cleanly when the run and chunk are deleted during a download (#1529)", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "att-run-gone");
    const put = vi.fn(async (_objectKey: string) => {});
    const remove = vi.fn(async (_objectKey: string) => {});
    setImportAttachmentDependencies({
      download: async () => {
        // Workspace deletion cascades to these rows; record links restrict a lone run delete.
        await db
          .delete(importRecordLinkTable)
          .where(eq(importRecordLinkTable.importRunId, run.id));
        await db
          .delete(schema.importRunTable)
          .where(eq(schema.importRunTable.id, run.id));
        return { ok: true as const, bytes: PNG, contentType: "image/png" };
      },
      put,
      remove,
    });
    const records = [
      attachmentRecord(f, "RG-1", [
        { sourceId: "a", url: URL_OK, filename: "diagram.png" },
      ]),
    ];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const committed = await db.transaction((tx) =>
      commitImportChunk(tx, {
        actor: {
          userId: f.user.id,
          actorType: "api_key",
          apiKeyId: f.fullKey.id,
          apiKey: { id: f.fullKey.id },
          impersonatedBy: null,
        },
        runId: run.id,
        chunkId: "c1",
        expectedVersion: preview.runVersion,
        previewDigest: preview.previewDigest,
        records: records as never,
      }),
    );
    if (committed.kind !== "committed") throw new Error("chunk not committed");
    const jobs = committed.attachmentJobs ?? [];
    expect(jobs).toHaveLength(1);

    const drained = await drainImportAttachmentJobs(jobs);
    expect(drained).toMatchObject({ written: 0, retrying: 0, deferred: 0 });
    expect(drained.losses).toEqual([
      expect.objectContaining({ code: "attachment_storage_unavailable" }),
    ]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(put.mock.calls[0]?.[0]);
    expect(await db.select().from(schema.importChunkTable)).toHaveLength(0);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);
    await expect(
      settleChunkAttachments(
        run.id,
        jobs[0]?.chunkRowId ?? "",
        jobs,
        drained.losses,
      ),
    ).resolves.toEqual([]);
  });

  it("keeps planned attachments durable across a crash between commit and download, then resumes", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const download = vi.fn(async (url: string) =>
      url.includes("broken")
        ? { ok: false as const, code: "failed" as const }
        : { ok: true as const, bytes: PNG, contentType: "image/png" },
    );
    setImportAttachmentDependencies({ download });
    const run = await createRun(app, f, "att-crash");
    const records = [
      attachmentRecord(f, "CR-1", [
        { sourceId: "good", url: URL_OK, filename: "good.png" },
        {
          sourceId: "bad",
          url: "https://files.source.example.test/broken.png",
          filename: "broken.png",
        },
      ]),
    ];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    // the process "dies" right after the commit: no publish, no drain
    const committed = await db.transaction((tx) =>
      commitImportChunk(tx, {
        actor: {
          userId: f.user.id,
          actorType: "api_key",
          apiKeyId: f.fullKey.id,
          apiKey: { id: f.fullKey.id },
          impersonatedBy: null,
        },
        runId: run.id,
        chunkId: "c1",
        expectedVersion: preview.runVersion,
        previewDigest: preview.previewDigest,
        records: records as never,
      }),
    );
    expect(committed.kind).toBe("committed");
    expect(download).not.toHaveBeenCalled();
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);
    let report = await getReport(app, f, run.id);
    expect(report.chunks[0]).toMatchObject({ pendingAttachments: 2 });

    const resumed = await resumePendingImportAttachments(run.id);
    expect(resumed.written).toBe(1);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(1);
    report = await getReport(app, f, run.id);
    expect(
      (report.chunks[0] as Record<string, unknown> | undefined)
        ?.pendingAttachments,
    ).toBeUndefined();
    expect(report.chunks[0]?.lossCounts).toEqual({
      attachment_download_failed: 1,
    });
    // resuming again is a no-op
    expect((await resumePendingImportAttachments(run.id)).written).toBe(0);
    expect(download).toHaveBeenCalledTimes(2);
  });
});

describe("import writer: transient attachment failures (#896)", () => {
  const transient = {
    ok: false as const,
    code: "failed" as const,
    retryable: true,
  };
  const terminal = { ok: false as const, code: "failed" as const };
  const lossRows = () => db.select().from(importLossTable);
  const chunkOf = async (
    app: ReturnType<typeof createApp>["app"],
    f: Awaited<ReturnType<typeof writerFixture>>,
    runId: string,
  ) => (await getReport(app, f, runId)).chunks[0] as Record<string, unknown>;

  async function commitOne(
    download: NonNullable<
      Parameters<typeof setImportAttachmentDependencies>[0]
    >["download"],
    name: string,
  ) {
    const f = await writerFixture();
    const { app } = createApp();
    setImportAttachmentDependencies({ download });
    const run = await createRun(app, f, name);
    await commitChunk(app, f, run.id, "c1", [
      attachmentRecord(f, "T-1", [
        { sourceId: "a", url: URL_OK, filename: "diagram.png" },
      ]),
    ]);
    return { f, app, run };
  }

  it("retries a transient failure within the records route and ends as a written attachment with no loss", async () => {
    let calls = 0;
    const download = vi.fn(async () =>
      ++calls === 1
        ? transient
        : { ok: true as const, bytes: PNG, contentType: "image/png" },
    );
    // Only the route runs: no manual resume, no engine finalize.
    const { f, app, run } = await commitOne(download, "att-retry");
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(1);
    const chunk = await chunkOf(app, f, run.id);
    expect(chunk.pendingAttachments).toBeUndefined();
    expect(chunk.lossCounts ?? {}).toEqual({});
    expect(await lossRows()).toHaveLength(0);
    expect(download).toHaveBeenCalledTimes(2);
    // a replay finds nothing pending and creates no second copy
    expect((await resumePendingImportAttachments(run.id)).written).toBe(0);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(1);
    expect(download).toHaveBeenCalledTimes(2);
  });

  it("turns exhausted retries into exactly one terminal loss, never left pending", async () => {
    const download = vi.fn(async () => transient);
    const { f, app, run } = await commitOne(download, "att-exhaust");
    expect(download).toHaveBeenCalledTimes(3);
    const chunk = await chunkOf(app, f, run.id);
    expect(chunk.pendingAttachments).toBeUndefined();
    expect(chunk.lossCounts).toEqual({ attachment_download_failed: 1 });
    expect(await lossRows()).toHaveLength(1);
    await resumePendingImportAttachments(run.id);
    expect(download).toHaveBeenCalledTimes(3);
    expect(await lossRows()).toHaveLength(1);
  });

  it("does not retry a terminal failure", async () => {
    const download = vi.fn(async () => terminal);
    const { f, app, run } = await commitOne(download, "att-terminal");
    expect(download).toHaveBeenCalledTimes(1);
    expect((await chunkOf(app, f, run.id)).lossCounts).toEqual({
      attachment_download_failed: 1,
    });
  });

  it("finishes pending attachments when the committed chunk is replayed through the route after a crash", async () => {
    const download = vi.fn(async () => ({
      ok: true as const,
      bytes: PNG,
      contentType: "image/png",
    }));
    const f = await writerFixture();
    const { app } = createApp();
    setImportAttachmentDependencies({ download });
    const run = await createRun(app, f, "att-replay");
    const records = [
      attachmentRecord(f, "RP-1", [
        { sourceId: "a", url: URL_OK, filename: "diagram.png" },
      ]),
    ];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    await db.transaction((tx) =>
      commitImportChunk(tx, {
        actor: {
          userId: f.user.id,
          actorType: "api_key",
          apiKeyId: f.fullKey.id,
          apiKey: { id: f.fullKey.id },
          impersonatedBy: null,
        },
        runId: run.id,
        chunkId: "c1",
        expectedVersion: preview.runVersion,
        previewDigest: preview.previewDigest,
        records: records as never,
      }),
    ); // the process dies here: nothing drained
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);
    // the client's retry of the same chunk
    const replay = await request(
      app,
      f.fullKey.key,
      `/api/imports/${run.id}/records`,
      idempotentJson("POST", {
        chunkId: "c1",
        expectedVersion: preview.runVersion,
        records,
        previewDigest: preview.previewDigest,
      }),
    );
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(1);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("reconciles a loss-index write that failed after the chunk report was saved", async () => {
    const download = vi.fn(async () => terminal);
    const { run } = await commitOne(download, "att-reconcile");
    expect(await lossRows()).toHaveLength(1);
    await db.delete(importLossTable); // the index insert "failed"
    await reconcileImportLossIndex(run.id);
    expect(await lossRows()).toHaveLength(1);
    await reconcileImportLossIndex(run.id); // idempotent
    expect(await lossRows()).toHaveLength(1);
  });

  async function commitWithoutDrain(
    app: ReturnType<typeof createApp>["app"],
    f: Awaited<ReturnType<typeof writerFixture>>,
    name: string,
    files = [{ sourceId: "a", url: URL_OK, filename: "diagram.png" }],
  ) {
    const run = await createRun(app, f, name);
    const records = [attachmentRecord(f, "OV-1", files)];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    await db.transaction((tx) =>
      commitImportChunk(tx, {
        actor: {
          userId: f.user.id,
          actorType: "api_key",
          apiKeyId: f.fullKey.id,
          apiKey: { id: f.fullKey.id },
          impersonatedBy: null,
        },
        runId: run.id,
        chunkId: "c1",
        expectedVersion: preview.runVersion,
        previewDigest: preview.previewDigest,
        records: records as never,
      }),
    ); // the process dies here: nothing drained
    return { run, records, preview };
  }

  it("copies nothing while imports are off and keeps the job for when they are on again", async () => {
    const download = vi.fn(async () => ({
      ok: true as const,
      bytes: PNG,
      contentType: "image/png",
    }));
    const f = await writerFixture();
    const { app } = createApp();
    setImportAttachmentDependencies({ download });
    const { run } = await commitWithoutDrain(app, f, "att-imports-off");
    const setImports = async (enabled: boolean) => {
      await db
        .insert(schema.instanceFeatureFlagTable)
        .values({ featureKey: "feature.import", enabled })
        .onConflictDoUpdate({
          target: schema.instanceFeatureFlagTable.featureKey,
          set: { enabled },
        });
    };
    await setImports(false);
    expect(await resumePendingImportAttachments(run.id)).toEqual({
      written: 0,
      losses: [],
      deferred: true,
    });
    expect(download).not.toHaveBeenCalled();
    expect(await listPendingImportAttachmentJobs(run.id)).toHaveLength(1);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);

    await setImports(true);
    expect((await resumePendingImportAttachments(run.id)).written).toBe(1);
    expect(await listPendingImportAttachmentJobs(run.id)).toHaveLength(0);
  });

  it("cleans up and defers the in-flight file when imports are turned off during a copy", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const download = vi.fn(async () => {
      await db
        .insert(schema.instanceFeatureFlagTable)
        .values({ featureKey: "feature.import", enabled: false })
        .onConflictDoNothing();
      return { ok: true as const, bytes: PNG, contentType: "image/png" };
    });
    const remove = vi.fn(async () => {});
    setImportAttachmentDependencies({ download, remove });
    const { run } = await commitWithoutDrain(app, f, "att-off-mid-copy", [
      { sourceId: "a", url: URL_OK, filename: "first.png" },
      { sourceId: "b", url: URL_OK, filename: "second.png" },
    ]);
    expect(await resumePendingImportAttachments(run.id)).toEqual({
      written: 0,
      losses: [],
      deferred: true,
    });
    expect(download).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);
    const waiting = await listPendingImportAttachmentJobs(run.id);
    expect(waiting).toHaveLength(2);
    // Waiting is not a failed attempt.
    expect(waiting.every((job) => (job.attempts ?? 0) === 0)).toBe(true);
  });

  it("counts a loss once when an overlapping replay settles a job another pass already settled", async () => {
    const download = vi.fn(async () => terminal);
    const f = await writerFixture();
    const { app } = createApp();
    setImportAttachmentDependencies({ download });
    const { run } = await commitWithoutDrain(app, f, "att-overlap");
    const jobs = await listPendingImportAttachmentJobs(run.id);
    expect(jobs).toHaveLength(1);
    await drainImportAttachmentJobs(jobs); // both passes read the same pending job
    await drainImportAttachmentJobs(jobs); // the slower one settles after the first
    expect((await chunkOf(app, f, run.id)).lossCounts).toEqual({
      attachment_download_failed: 1,
    });
    expect(await lossRows()).toHaveLength(1);
  });

  it("indexes no loss when an overlapping replay stored the attachment before the slower one failed", async () => {
    const stored = { ok: true as const, bytes: PNG, contentType: "image/png" };
    const f = await writerFixture();
    const { app } = createApp();
    const { run } = await commitWithoutDrain(app, f, "att-overlap-stored");
    const jobs = await listPendingImportAttachmentJobs(run.id);
    expect(jobs).toHaveLength(1);
    let slow = true;
    setImportAttachmentDependencies({
      download: async () => {
        if (!slow) return stored;
        slow = false; // the faster pass stores the attachment while this one is still downloading
        await drainImportAttachmentJobs(jobs);
        return terminal;
      },
    });
    await drainImportAttachmentJobs(jobs);
    expect(await listPendingImportAttachmentJobs(run.id)).toHaveLength(0);
    expect((await chunkOf(app, f, run.id)).lossCounts ?? {}).toEqual({});
    expect(await lossRows()).toHaveLength(0);
  });

  it("stores nothing when an overlapping replay recorded the loss before the slower one downloaded", async () => {
    const stored = { ok: true as const, bytes: PNG, contentType: "image/png" };
    const f = await writerFixture();
    const { app } = createApp();
    const { run } = await commitWithoutDrain(app, f, "att-overlap-lost");
    const jobs = await listPendingImportAttachmentJobs(run.id);
    let slow = true;
    const remove = vi.fn(async () => {});
    setImportAttachmentDependencies({
      put: async () => {},
      remove,
      download: async () => {
        if (!slow) return terminal;
        slow = false; // the faster pass records the loss while this one is still downloading
        await drainImportAttachmentJobs(jobs);
        return stored;
      },
    });
    expect((await drainImportAttachmentJobs(jobs)).written).toBe(0);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.attachmentTable)).toHaveLength(0);
    expect((await chunkOf(app, f, run.id)).lossCounts).toEqual({
      attachment_download_failed: 1,
    });
    expect(await lossRows()).toHaveLength(1);
  });

  it("rolls settlement back when the loss-index insert fails, even with the report full, and a replay recovers", async () => {
    const download = vi.fn(async () => terminal);
    const f = await writerFixture();
    const { app } = createApp();
    setImportAttachmentDependencies({ download });
    const { run, records, preview } = await commitWithoutDrain(
      app,
      f,
      "att-atomic",
    );
    const filler = Array.from({ length: 1000 }, (_, i) => ({
      code: "attachment_download_failed",
      sourceType: "external_issue",
      sourceId: `FULL-${i}`,
      entity: "attachment",
      entitySourceId: "x",
    }));
    const [chunk] = await db.select().from(schema.importChunkTable);
    await db
      .update(schema.importChunkTable)
      .set({ report: { ...chunk?.report, losses: filler } })
      .where(eq(schema.importChunkTable.id, chunk?.id ?? ""));
    await db.execute(sql`create function fail_loss_index() returns trigger
      language plpgsql as $$ begin raise exception 'loss index down'; end $$`);
    await db.execute(
      sql`create trigger fail_loss_index before insert on import_loss
        for each row execute function fail_loss_index()`,
    );
    try {
      await expect(resumePendingImportAttachments(run.id)).rejects.toThrow();
    } finally {
      await db.execute(sql`drop trigger fail_loss_index on import_loss`);
      await db.execute(sql`drop function fail_loss_index()`);
    }
    // nothing was cleared: the job is still pending and no loss was counted
    expect(await listPendingImportAttachmentJobs(run.id)).toHaveLength(1);
    expect(await lossRows()).toHaveLength(0);
    expect((await chunkOf(app, f, run.id)).lossCounts ?? {}).toEqual({});
    const replay = await request(
      app,
      f.fullKey.key,
      `/api/imports/${run.id}/records`,
      idempotentJson("POST", {
        chunkId: "c1",
        expectedVersion: preview.runVersion,
        records,
        previewDigest: preview.previewDigest,
      }),
    );
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await listPendingImportAttachmentJobs(run.id)).toHaveLength(0);
    expect(await lossRows()).toHaveLength(1);
  });
});
