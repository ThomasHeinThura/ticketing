import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { createApp } from "../../../apps/api/src/index";
import { resetTestDatabase } from "../helpers/database";
import {
  commitChunk,
  createRun,
  idempotentJson,
  previewChunk,
  record,
  request,
  writerFixture,
} from "./writer-fixture";

beforeEach(async () => {
  await resetTestDatabase();
});

describe("import records replay authority", () => {
  it("revalidates the admin and live target before returning a parked receipt", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-target");
    const records = [record(f, "R1")];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const init = idempotentJson("POST", {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    });
    const path = `/api/imports/${run.id}/records`;
    const first = await request(app, f.fullKey.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const result = (await first.json()) as {
      rows: Array<{ targetId: string }>;
    };
    const target = result.rows[0];
    if (!target) throw new Error("Missing committed target");
    const repeated = await request(app, f.fullKey.key, path, init);
    expect(repeated.status).toBe(200);
    expect(repeated.headers.get("idempotent-replayed")).toBe("true");
    expect(await repeated.json()).toEqual(result);
    const auditBefore = await db.select().from(schema.auditLogTable);
    const outboxBefore = await db.select().from(schema.outboxTable);
    const changed = {
      ...init,
      body: JSON.stringify({
        chunkId: "other",
        expectedVersion: preview.runVersion,
        previewDigest: preview.previewDigest,
        records,
      }),
    };
    expect((await request(app, f.fullKey.key, path, changed)).status).toBe(422);
    await db
      .update(schema.userTable)
      .set({ role: "user" })
      .where(eq(schema.userTable.id, f.user.id));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(403);
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, f.user.id));
    await db
      .update(schema.workItemTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.workItemTable.id, target.targetId));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(404);
    await db
      .update(schema.workItemTable)
      .set({ archivedAt: null })
      .where(eq(schema.workItemTable.id, target.targetId));
    expect(await db.select().from(schema.workItemTable)).toHaveLength(1);
    const auditAfter = await db.select().from(schema.auditLogTable);
    const newAudits = auditAfter.filter(
      (row) => !auditBefore.some((previous) => previous.id === row.id),
    );
    expect(newAudits).toHaveLength(3);
    expect(
      newAudits.map(({ action, entityType, entityId }) => ({
        action,
        entityType,
        entityId,
      })),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        action: "mcp.request",
        entityType: "api_key",
        entityId: f.fullKey.id,
      })),
    );
    expect(auditAfter.filter((row) => row.action !== "mcp.request")).toEqual(
      auditBefore.filter((row) => row.action !== "mcp.request"),
    );
    expect(await db.select().from(schema.outboxTable)).toHaveLength(
      outboxBefore.length,
    );
  });

  it("does not write when a committed retry has lost its source link", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-missing-link");
    const records = [record(f, "R1")];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const init = idempotentJson("POST", {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    });
    const path = `/api/imports/${run.id}/records`;
    const first = await request(app, f.fullKey.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const result = (await first.json()) as {
      rows: Array<{ targetId: string }>;
    };
    const target = result.rows[0];
    if (!target) throw new Error("Missing committed target");
    const auditBefore = await db.select().from(schema.auditLogTable);
    const outboxBefore = await db.select().from(schema.outboxTable);
    await db
      .delete(schema.importRecordLinkTable)
      .where(eq(schema.importRecordLinkTable.targetId, target.targetId));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(409);
    expect(await db.select().from(schema.workItemTable)).toHaveLength(1);
    const auditAfter = await db.select().from(schema.auditLogTable);
    const newAudits = auditAfter.filter(
      (row) => !auditBefore.some((previous) => previous.id === row.id),
    );
    expect(newAudits).toHaveLength(1);
    expect(newAudits[0]).toMatchObject({
      action: "mcp.request",
      entityType: "api_key",
      entityId: f.fullKey.id,
    });
    expect(auditAfter.filter((row) => row.action !== "mcp.request")).toEqual(
      auditBefore.filter((row) => row.action !== "mcp.request"),
    );
    expect(await db.select().from(schema.outboxTable)).toHaveLength(
      outboxBefore.length,
    );
  });

  it("requires current update authority for both parked and committed chunk retries", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const source = "receipt-update";
    await commitChunk(app, f, (await createRun(app, f, source)).id, "c0", [
      record(f, "R1"),
    ]);
    const run = await createRun(app, f, source);
    const records = [record(f, "R1", {}, "Updated title")];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const body = {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    };
    const init = idempotentJson("POST", body);
    const path = `/api/imports/${run.id}/records`;
    const first = await request(app, f.fullKey.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(
      ((await first.json()) as { rows: Array<{ outcome: string }> }).rows[0]
        ?.outcome,
    ).toBe("update");
    const [key] = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    if (!key?.permissions) throw new Error("Missing API key permissions");
    const permissions = JSON.parse(key.permissions) as Record<string, string[]>;
    if (!permissions.work_item)
      throw new Error("Missing work item permissions");
    permissions.work_item = permissions.work_item.filter(
      (action) => action !== "update",
    );
    await db
      .update(schema.apikeyTable)
      .set({ permissions: JSON.stringify(permissions) })
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(403);
    expect(
      (await request(app, f.fullKey.key, path, idempotentJson("POST", body)))
        .status,
    ).toBe(403);
    expect(await db.select().from(schema.workItemTable)).toHaveLength(1);
  });

  it("retains explicit-null date permission facts across a fresh-key retry", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-null-date");
    const records = [
      record(f, "R1", {
        item: { typeId: f.type.id, title: "Imported R1", startDate: null },
      }),
    ];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const body = {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    };
    const path = `/api/imports/${run.id}/records`;
    const first = await request(
      app,
      f.fullKey.key,
      path,
      idempotentJson("POST", body),
    );
    expect(first.status, await first.clone().text()).toBe(200);
    const [key] = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    if (!key?.permissions) throw new Error("Missing API key permissions");
    const permissions = JSON.parse(key.permissions) as Record<string, string[]>;
    permissions.work_item =
      permissions.work_item?.filter((action) => action !== "update") ?? [];
    await db
      .update(schema.apikeyTable)
      .set({ permissions: JSON.stringify(permissions) })
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    const retryRecords = [record(f, "R1")];
    expect(
      (
        await request(
          app,
          f.fullKey.key,
          path,
          idempotentJson("POST", { ...body, records: retryRecords }),
        )
      ).status,
    ).toBe(403);
  });

  it("uses the assignee resolved at commit when checking create replay authority", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-assignee");
    const records = [record(f, "R1", { assigneeEmail: f.user.email })];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const body = {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    };
    const path = `/api/imports/${run.id}/records`;
    expect(
      (await request(app, f.fullKey.key, path, idempotentJson("POST", body)))
        .status,
    ).toBe(200);
    const [key] = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    if (!key?.permissions) throw new Error("Missing API key permissions");
    const permissions = JSON.parse(key.permissions) as Record<string, string[]>;
    permissions.work_item =
      permissions.work_item?.filter(
        (action) => action !== "assign" && action !== "update",
      ) ?? [];
    await db
      .update(schema.apikeyTable)
      .set({ permissions: JSON.stringify(permissions) })
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    expect(
      (await request(app, f.fullKey.key, path, idempotentJson("POST", body)))
        .status,
    ).toBe(403);
  });

  it("does not treat a project default assignee as an explicit import assignment", async () => {
    const f = await writerFixture();
    await db
      .update(schema.projectTable)
      .set({ defaultAssigneeId: f.person.id })
      .where(eq(schema.projectTable.id, f.project.id));
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-project-default");
    const records = [record(f, "R1")];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const init = idempotentJson("POST", {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    });
    const path = `/api/imports/${run.id}/records`;
    const [key] = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    if (!key?.permissions) throw new Error("Missing API key permissions");
    const permissions = JSON.parse(key.permissions) as Record<string, string[]>;
    permissions.work_item =
      permissions.work_item?.filter((action) => action !== "update") ?? [];
    await db
      .update(schema.apikeyTable)
      .set({ permissions: JSON.stringify(permissions) })
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    const first = await request(app, f.fullKey.key, path, init);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      rows: Array<{ targetId: string }>;
    };
    const firstRow = firstBody.rows[0];
    if (!firstRow) throw new Error("Missing committed target");
    const [created] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, firstRow.targetId));
    expect(created?.assigneeId).toBe(f.person.id);
    await commitChunk(app, f, run.id, "c2", [record(f, "R2")]);
    const freshKey = idempotentJson("POST", JSON.parse(init.body as string));
    expect((await request(app, f.fullKey.key, path, freshKey)).status).toBe(
      200,
    );
    expect((await request(app, f.fullKey.key, path, freshKey)).status).toBe(
      200,
    );
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(200);
  });

  it("rejects a committed receipt with inconsistent stored counts", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-counts");
    const records = [record(f, "R1")];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const init = idempotentJson("POST", {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    });
    const path = `/api/imports/${run.id}/records`;
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(200);
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.importRunId, run.id));
    if (!chunk) throw new Error("Missing committed import chunk");
    const report = chunk.report as Record<string, unknown>;
    const counts = report.counts as Record<string, number>;
    await db
      .update(schema.importChunkTable)
      .set({
        report: {
          ...report,
          counts: { ...counts, created: 0 },
        },
      })
      .where(eq(schema.importChunkTable.id, chunk.id));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(409);
  });

  it("rejects stored rejected rows with writer-impossible fields or codes", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-invalid-reject-row");
    const records = [record(f, "R1")];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const init = idempotentJson("POST", {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    });
    const path = `/api/imports/${run.id}/records`;
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(200);
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.importRunId, run.id));
    if (!chunk) throw new Error("Missing committed import chunk");
    const report = chunk.report as Record<string, unknown>;
    const rows = report.rows as Array<Record<string, unknown>>;
    const rejectWithKey = {
      ...rows[0],
      outcome: "reject",
      code: "invalid_target_record",
      key: "WI-FAKE",
      targetId: "workitem-fake",
    };
    await db
      .update(schema.importChunkTable)
      .set({ report: { ...report, rows: [rejectWithKey] } })
      .where(eq(schema.importChunkTable.id, chunk.id));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(409);
    const rejectWithUnknownCode = {
      ...rejectWithKey,
      key: undefined,
      code: "not-a-writer-rejection",
    };
    await db
      .update(schema.importChunkTable)
      .set({ report: { ...report, rows: [rejectWithUnknownCode] } })
      .where(eq(schema.importChunkTable.id, chunk.id));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(409);
  });

  it("accepts attributable legacy receipts only with authority for plausible creates", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-legacy");
    const records = [record(f, "R1")];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const body = {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    };
    const path = `/api/imports/${run.id}/records`;
    expect(
      (await request(app, f.fullKey.key, path, idempotentJson("POST", body)))
        .status,
    ).toBe(200);
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.importRunId, run.id));
    if (!chunk) throw new Error("Missing committed import chunk");
    const report = chunk.report as Record<string, unknown>;
    const {
      authorization: _authorization,
      runVersion: _runVersion,
      ...legacyReport
    } = report;
    await db
      .update(schema.importChunkTable)
      .set({ report: legacyReport })
      .where(eq(schema.importChunkTable.id, chunk.id));
    expect(
      (await request(app, f.fullKey.key, path, idempotentJson("POST", body)))
        .status,
    ).toBe(200);
    const [key] = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    if (!key?.permissions) throw new Error("Missing API key permissions");
    const permissions = JSON.parse(key.permissions) as Record<string, string[]>;
    permissions.work_item =
      permissions.work_item?.filter((action) => action !== "update") ?? [];
    await db
      .update(schema.apikeyTable)
      .set({ permissions: JSON.stringify(permissions) })
      .where(eq(schema.apikeyTable.id, f.fullKey.id));
    expect(
      (await request(app, f.fullKey.key, path, idempotentJson("POST", body)))
        .status,
    ).toBe(403);
  });

  it("keeps writer loss facts stable across attachment report updates and both replay paths", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "receipt-writer-loss");
    const records = [record(f, "R1", { assigneeEmail: "missing@example.com" })];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const init = idempotentJson("POST", {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    });
    const path = `/api/imports/${run.id}/records`;
    const first = await request(app, f.fullKey.key, path, init);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      lossCounts?: Record<string, number>;
    };
    expect(firstBody.lossCounts?.assignee_unmatched).toBeGreaterThan(0);
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.importRunId, run.id));
    if (!chunk) throw new Error("Missing committed import chunk");
    const report = chunk.report as Record<string, unknown>;
    const mutableLossCounts = report.lossCounts as Record<string, number>;
    await db
      .update(schema.importChunkTable)
      .set({
        report: {
          ...report,
          lossCounts: {
            ...mutableLossCounts,
            assignee_unmatched: (mutableLossCounts.assignee_unmatched ?? 0) + 1,
          },
        },
      })
      .where(eq(schema.importChunkTable.id, chunk.id));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(200);
    const fresh = idempotentJson("POST", JSON.parse(init.body as string));
    expect((await request(app, f.fullKey.key, path, fresh)).status).toBe(200);
    expect((await request(app, f.fullKey.key, path, fresh)).status).toBe(200);
  });

  it("accepts named assignees on create, skip, update and reject outcomes", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const source = "receipt-named-outcomes";
    const assignee = f.person.id;
    await commitChunk(app, f, (await createRun(app, f, source)).id, "c0", [
      record(f, "skip", {
        item: {
          typeId: f.type.id,
          title: "Imported skip",
          assigneeId: assignee,
        },
      }),
      record(f, "update", {
        item: { typeId: f.type.id, title: "Before", assigneeId: assignee },
      }),
    ]);
    const run = await createRun(app, f, source);
    const records = [
      record(f, "skip", {
        item: {
          typeId: f.type.id,
          title: "Imported skip",
          assigneeId: assignee,
        },
      }),
      record(f, "update", {
        item: { typeId: f.type.id, title: "After", assigneeId: assignee },
      }),
      record(f, "reject", {
        item: {
          typeId: "missing-type",
          title: "Rejected",
          assigneeId: assignee,
        },
      }),
      record(f, "create", {
        item: { typeId: f.type.id, title: "Created", assigneeId: assignee },
      }),
    ];
    const preview = await previewChunk(app, f, run.id, "c1", records);
    const body = {
      chunkId: "c1",
      expectedVersion: preview.runVersion,
      previewDigest: preview.previewDigest,
      records,
    };
    const path = `/api/imports/${run.id}/records`;
    const init = idempotentJson("POST", body);
    const response = await request(app, f.fullKey.key, path, init);
    expect(response.status).toBe(200);
    expect(
      (
        (await response.json()) as { rows: Array<{ outcome: string }> }
      ).rows.map((row) => row.outcome),
    ).toEqual(["skip", "update", "reject", "create"]);
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.importRunId, run.id));
    if (!chunk) throw new Error("Missing committed import chunk");
    const report = chunk.report as Record<string, unknown>;
    const {
      authorization: _authorization,
      runVersion: _runVersion,
      writerLossCounts: _writerLossCounts,
      ...legacyReport
    } = report;
    await db
      .update(schema.importChunkTable)
      .set({ report: legacyReport })
      .where(eq(schema.importChunkTable.id, chunk.id));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(200);
    expect(
      (await request(app, f.fullKey.key, path, idempotentJson("POST", body)))
        .status,
    ).toBe(200);
  });
});
