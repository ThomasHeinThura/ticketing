import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { idempotencyKeyTable } from "../../../apps/api/src/database/schema";
import { createApp } from "../../../apps/api/src/index";
import { resetTestDatabase } from "../helpers/database";
import { idempotentJson, request, writerFixture } from "./writer-fixture";

beforeEach(async () => resetTestDatabase());

async function auditFingerprint() {
  const rows = await db
    .select({
      id: schema.auditLogTable.id,
      action: schema.auditLogTable.action,
    })
    .from(schema.auditLogTable);
  return rows
    .filter(({ action }) => action !== "mcp.request")
    .map(({ id }) => id)
    .sort();
}

async function outboxFingerprint() {
  const rows = await db
    .select({ eventId: schema.outboxTable.eventId })
    .from(schema.outboxTable);
  return rows.map(({ eventId }) => eventId).sort();
}

type CreateReceipt = Record<string, unknown> & { id: string; version: number };

function idempotencyKey(init: RequestInit) {
  const key = new Headers(init.headers).get("Idempotency-Key");
  if (!key) throw new Error("idempotency key missing");
  return key;
}

async function replaceStoredReceipt(
  apiKeyId: string,
  key: string,
  receipt: unknown,
) {
  const updated = await db
    .update(idempotencyKeyTable)
    .set({ responseBody: receipt })
    .where(
      and(
        eq(idempotencyKeyTable.actorType, "api_key"),
        eq(idempotencyKeyTable.actorId, apiKeyId),
        eq(idempotencyKeyTable.key, key),
      ),
    )
    .returning({ id: idempotencyKeyTable.id });
  expect(updated).toHaveLength(1);
}

describe("import creation replay authority", () => {
  it("rechecks live authority and destination binding while preserving a valid receipt", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const body = {
      workspaceId: f.workspace.id,
      projectId: f.project.id,
      pluginId: "import.mcp",
      sourceRef: "create-replay",
    };
    const init = idempotentJson("POST", body);
    const first = await request(app, f.fullKey.key, "/api/imports", init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as CreateReceipt;

    const repeated = await request(app, f.fullKey.key, "/api/imports", init);
    expect(repeated.status, await repeated.clone().text()).toBe(200);
    expect(repeated.headers.get("idempotent-replayed")).toBe("true");
    expect(await repeated.json()).toEqual(receipt);
    expect(await db.select().from(schema.importRunTable)).toHaveLength(1);

    await db
      .update(schema.importRunTable)
      .set({ state: "paused", version: receipt.version + 1 })
      .where(eq(schema.importRunTable.id, receipt.id));
    const afterRunProgress = await request(
      app,
      f.fullKey.key,
      "/api/imports",
      init,
    );
    expect(afterRunProgress.status, await afterRunProgress.clone().text()).toBe(
      200,
    );
    expect(afterRunProgress.headers.get("idempotent-replayed")).toBe("true");
    expect(await afterRunProgress.json()).toEqual(receipt);

    const audits = await auditFingerprint();
    const outbox = await outboxFingerprint();
    await db
      .update(schema.userTable)
      .set({ role: "user" })
      .where(eq(schema.userTable.id, f.user.id));
    expect(
      (await request(app, f.fullKey.key, "/api/imports", init)).status,
    ).toBe(403);

    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, f.user.id));
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, f.project.id));
    expect(
      (await request(app, f.fullKey.key, "/api/imports", init)).status,
    ).toBe(404);

    expect(await db.select().from(schema.importRunTable)).toHaveLength(1);
    expect(await auditFingerprint()).toEqual(audits);
    expect(await outboxFingerprint()).toEqual(outbox);
  });

  it("fails closed for a malformed stored receipt without consuming the reservation", async () => {
    const f = await writerFixture();
    const { app } = createApp();
    const body = {
      workspaceId: f.workspace.id,
      projectId: f.project.id,
      pluginId: "import.mcp",
      sourceRef: "malformed-create-replay",
    };
    const init = idempotentJson("POST", body);
    const first = await request(app, f.fullKey.key, "/api/imports", init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as CreateReceipt;
    const key = idempotencyKey(init);
    const audits = await auditFingerprint();
    const outbox = await outboxFingerprint();

    await replaceStoredReceipt(f.fullKey.id, key, {
      ...receipt,
      state: "completed",
      stats: { created: 999 },
      log: [{ code: "forged", at: receipt.createdAt }],
      version: 99,
      nextCursor: "forged-cursor",
      lastCommittedChunk: 7,
    });
    const denied = await request(app, f.fullKey.key, "/api/imports", init);
    expect(denied.status, await denied.clone().text()).toBe(409);
    expect(await denied.text()).toContain("Import retry result is unavailable");
    expect(await db.select().from(schema.importRunTable)).toHaveLength(1);

    await replaceStoredReceipt(f.fullKey.id, key, receipt);
    const restored = await request(app, f.fullKey.key, "/api/imports", init);
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect(restored.headers.get("idempotent-replayed")).toBe("true");
    expect(await restored.json()).toEqual(receipt);
    expect(await db.select().from(schema.importRunTable)).toHaveLength(1);
    expect(await auditFingerprint()).toEqual(audits);
    expect(await outboxFingerprint()).toEqual(outbox);
  });
});
