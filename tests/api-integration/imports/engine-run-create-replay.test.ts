import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { importRunTable } from "../../../apps/api/src/database/schema-imports";
import { unregisterImportAdapter } from "../../../apps/api/src/imports/engine/adapter";
import { clearFakeFixtures } from "../../../apps/api/src/imports/engine/test-adapter";
import { createApp } from "../../../apps/api/src/index";
import { resetTestDatabase } from "../helpers/database";
import {
  call,
  engineFixture,
  makeRecords,
  post,
  registerFake,
  req,
  runSetupStep,
  setFakeFixture,
} from "./engine-helpers";

beforeEach(async () => {
  await resetTestDatabase();
  clearFakeFixtures();
  registerFake(2);
});

afterEach(() => {
  unregisterImportAdapter("import.mcp");
  clearFakeFixtures();
});

type CreateRunReceipt = Record<string, unknown> & { id: string };

async function engineRunCount() {
  return (await db.select({ id: importRunTable.id }).from(importRunTable))
    .length;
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

describe("engine run creation replay authority", () => {
  it("replays creation without duplicate effects while allowing legitimate progress and refusing lost scope authority", async () => {
    const f = await engineFixture();
    setFakeFixture("engine-run-replay", {
      records: makeRecords(f.type.key, 2),
    });
    const { app } = createApp();
    const source = await call<{ id: string }>(
      app,
      f.key,
      "/api/import-sources",
      post({
        workspaceId: f.workspace.id,
        pluginId: "import.mcp",
        name: "engine-run-replay-source",
        config: { fixture: "engine-run-replay" },
        credential: "fixture-secret-credential",
      }),
      200,
    );
    const init = post({
      projectId: f.project.id,
      sourceRef: "engine-run-replay",
    });

    const first = await req(
      app,
      f.key,
      `/api/import-sources/${source.id}/runs`,
      init,
    );
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as CreateRunReceipt;
    expect(receipt).toMatchObject({
      workspaceId: f.workspace.id,
      projectId: f.project.id,
      pluginId: "import.mcp",
      sourceRef: "engine-run-replay",
      sourceConnectionId: source.id,
      state: "queued",
      phase: "created",
    });
    expect(await engineRunCount()).toBe(1);
    const creationAudits = await runAuditFingerprint(receipt.id);
    expect(creationAudits).toHaveLength(1);

    const replay = await req(
      app,
      f.key,
      `/api/import-sources/${source.id}/runs`,
      init,
    );
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(await engineRunCount()).toBe(1);
    expect(await runAuditFingerprint(receipt.id)).toEqual(creationAudits);

    const progressed = await runSetupStep(app, f.key, receipt.id, "discover");
    expect(progressed).toMatchObject({
      phase: "discovered",
      job: { status: "completed" },
    });
    const progressedAudits = await runAuditFingerprint(receipt.id);
    expect(progressedAudits.length).toBeGreaterThan(creationAudits.length);

    const afterProgress = await req(
      app,
      f.key,
      `/api/import-sources/${source.id}/runs`,
      init,
    );
    expect(afterProgress.status, await afterProgress.clone().text()).toBe(200);
    expect(afterProgress.headers.get("idempotent-replayed")).toBe("true");
    expect(await afterProgress.json()).toEqual(receipt);
    expect(await engineRunCount()).toBe(1);
    expect(await runAuditFingerprint(receipt.id)).toEqual(progressedAudits);

    await db
      .update(schema.userTable)
      .set({ role: "user" })
      .where(eq(schema.userTable.id, f.user.id));
    const adminDenied = await req(
      app,
      f.key,
      `/api/import-sources/${source.id}/runs`,
      init,
    );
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
    const projectDenied = await req(
      app,
      f.key,
      `/api/import-sources/${source.id}/runs`,
      init,
    );
    expect(projectDenied.status).toBe(404);
    expect(projectDenied.headers.get("idempotent-replayed")).toBeNull();

    expect(await engineRunCount()).toBe(1);
    expect(await runAuditFingerprint(receipt.id)).toEqual(progressedAudits);
  });
});
