import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { revalidateImportLinksReplay } from "../../../apps/api/src/imports/links";
import { createApp } from "../../../apps/api/src/index";
import { resetTestDatabase } from "../helpers/database";
import {
  commitChunk,
  createRun,
  idempotentJson,
  record,
  request,
  writerFixture,
} from "./writer-fixture";

beforeEach(async () => resetTestDatabase());

describe("import links replay authority", () => {
  it("rechecks admin authority and returns an unchanged receipt without side effects", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "link-replay");
    const { commit } = await commitChunk(app, f, run.id, "c1", [
      record(f, "R1"),
    ]);
    const targetId = commit.rows[0]?.targetId;
    if (!targetId) throw new Error("Missing imported target");
    const path = `/api/imports/${run.id}/links`;
    const body = {
      links: [
        {
          sourceType: "external",
          sourceId: "R1",
          targetType: "work_item",
          targetId,
        },
      ],
    };
    const init = idempotentJson("POST", body);
    const first = await request(app, f.fullKey.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = await first.json();
    const repeated = await request(app, f.fullKey.key, path, init);
    expect(repeated.status).toBe(200);
    expect(repeated.headers.get("idempotent-replayed")).toBe("true");
    expect(await repeated.json()).toEqual(receipt);
    const audits = await db.select().from(schema.auditLogTable);
    const outbox = await db.select().from(schema.outboxTable);
    await db
      .update(schema.userTable)
      .set({ role: "user" })
      .where(eq(schema.userTable.id, f.user.id));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(403);
    expect(
      (await db.select().from(schema.auditLogTable)).filter(
        ({ action }) => action !== "mcp.request",
      ),
    ).toEqual(audits.filter(({ action }) => action !== "mcp.request"));
    expect(await db.select().from(schema.outboxTable)).toEqual(outbox);
  });

  it("refuses a replay when its persisted source mapping is gone", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "link-replay-missing");
    const { commit } = await commitChunk(app, f, run.id, "c1", [
      record(f, "R1"),
    ]);
    const targetId = commit.rows[0]?.targetId;
    if (!targetId) throw new Error("Missing imported target");
    const path = `/api/imports/${run.id}/links`;
    const init = idempotentJson("POST", {
      links: [
        {
          sourceType: "external",
          sourceId: "R1",
          targetType: "work_item",
          targetId,
        },
      ],
    });
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(200);
    const audits = await db.select().from(schema.auditLogTable);
    const outbox = await db.select().from(schema.outboxTable);
    await db
      .delete(schema.importRecordLinkTable)
      .where(eq(schema.importRecordLinkTable.sourceId, "R1"));
    expect((await request(app, f.fullKey.key, path, init)).status).toBe(409);
    expect(await db.select().from(schema.workItemTable)).toHaveLength(1);
    expect(await db.select().from(schema.outboxTable)).toEqual(outbox);
    expect(
      (await db.select().from(schema.auditLogTable)).filter(
        ({ action }) => action !== "mcp.request",
      ),
    ).toEqual(audits.filter(({ action }) => action !== "mcp.request"));
  });

  it("preserves duplicate response entries and accepts later source hash changes", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const run = await createRun(app, f, "link-replay-duplicates");
    const { commit } = await commitChunk(app, f, run.id, "c1", [
      record(f, "R1"),
    ]);
    const targetId = commit.rows[0]?.targetId;
    if (!targetId) throw new Error("Missing imported target");
    const path = `/api/imports/${run.id}/links`;
    const entry = {
      sourceType: "external",
      sourceId: "R1",
      targetType: "work_item" as const,
      targetId,
      sourceHash: "a".repeat(64),
    };
    const init = idempotentJson("POST", { links: [entry, entry] });
    const first = await request(app, f.fullKey.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(((await first.json()) as { links: unknown[] }).links).toHaveLength(
      2,
    );
    await db
      .update(schema.importRecordLinkTable)
      .set({ sourceHash: "b".repeat(64) })
      .where(eq(schema.importRecordLinkTable.sourceId, "R1"));
    const replay = await request(app, f.fullKey.key, path, init);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(((await replay.json()) as { links: unknown[] }).links).toHaveLength(
      2,
    );
  });

  it("returns a controlled conflict for malformed cached receipts", async () => {
    const context = {
      req: {
        json: async () => ({
          links: [
            {
              sourceType: "external",
              sourceId: "R1",
              targetType: "work_item",
              targetId: "id",
            },
          ],
        }),
        param: () => "run-id",
      },
    } as never;
    for (const malformed of [
      { runId: "run-id", links: [null] },
      {
        runId: "run-id",
        links: [
          {
            sourceType: "external",
            sourceId: "R1",
            targetType: "work_item",
            targetId: "id",
            extra: true,
          },
        ],
      },
      { runId: "run-id", links: [], extra: true },
    ]) {
      await expect(
        revalidateImportLinksReplay(context, malformed),
      ).rejects.toBeInstanceOf(HTTPException);
    }
  });
});
