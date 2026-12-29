/**
 * DB-BACKED INTEGRATION TEST — DO NOT RUN against the live native PostgreSQL on port 62870
 * (`taskdesk_browser_journey_1022_test` is Thomas's live data despite the `_test` suffix).
 *
 * Run this on a fresh scratch database (scratch PostgreSQL 62871 or Testcontainers) with the
 * usual `tests/api-integration` environment; never reuse a shared or live database.
 *
 * Covers PR 1 lane B: startDate <= dueDate across create/update/import writers (merged-pair under
 * row lock, omitted vs explicitly cleared null, equality valid), informational title-collision
 * warnings at preview, explicit records-run finish lifecycle, and the workflow invariant that
 * `completed` sets resolved_at while `cancelled` keeps it NULL.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPersonalApiKey } from "../../../apps/api/src/api-key/service";
import { presignAttachment } from "../../../apps/api/src/attachment/controllers/presign-attachment";
import { lockAttachmentRestoreParent } from "../../../apps/api/src/attachment/repository";
import { appendAuditLog } from "../../../apps/api/src/audit/audit-writer";
import { AUDIT_CHAIN_LOCK_KEY } from "../../../apps/api/src/audit/lock";
import { verifyAuditChain } from "../../../apps/api/src/audit/verify-audit-chain";
import db, { schema } from "../../../apps/api/src/database";
import { importLossTable } from "../../../apps/api/src/database/schema-imports";
import { appendAuditSavepoint } from "../../../apps/api/src/events/audit-savepoint";
import { unregisterImportAdapter } from "../../../apps/api/src/imports/engine/adapter";
import {
  runImportRun,
  setImportEngineAutoStart,
} from "../../../apps/api/src/imports/engine/runner";
import { clearFakeFixtures } from "../../../apps/api/src/imports/engine/test-adapter";
import { cleanupExpiredImportChunks } from "../../../apps/api/src/imports/expiry-cleanup";
import { appendImportAudit } from "../../../apps/api/src/imports/service";
import { setImportAttachmentDependencies } from "../../../apps/api/src/imports/writer";
import { processImportAttachmentJobs } from "../../../apps/api/src/imports/writer/attachments";
import { createApp } from "../../../apps/api/src/index";
import { rankPortalBacklog } from "../../../apps/api/src/intake/portal-backlog";
import { replyToPortalRequest } from "../../../apps/api/src/intake/portal-requests";
import { loadAttachmentDeletionTarget } from "../../../apps/api/src/pending-action/attachment-deletion-target";
import { BULK_WORK_ITEM_DELETION_ROUTE } from "../../../apps/api/src/pending-action/bulk-work-item-deletion-target";
import { loadCommentDeletionTarget } from "../../../apps/api/src/pending-action/comment-deletion-target";
import { loadRelationDeletionTarget } from "../../../apps/api/src/pending-action/relation-deletion-target";
import { evaluateActionRequiredAccess } from "../../../apps/api/src/pending-action/required-access";
import { createPendingAction } from "../../../apps/api/src/pending-action/service";
import { loadWorkItemDeletionTarget } from "../../../apps/api/src/pending-action/work-item-deletion-target";
import { resolveIdentity } from "../../../apps/api/src/permissions/resolve-identity";
import { rebalancePositionPartition } from "../../../apps/api/src/scheduler/position-rebalance";
import { scanWorkItemSla } from "../../../apps/api/src/scheduler/sla-scan";
import { processWorkItemReminder } from "../../../apps/api/src/scheduler/work-item-reminders";
import { loadWorkItemTarget } from "../../../apps/api/src/time-tracking/repository";
import { archiveWorkItem } from "../../../apps/api/src/work-item/controllers/archive-work-item";
import { bulkWorkItems } from "../../../apps/api/src/work-item/controllers/bulk-work-items";
import createComment from "../../../apps/api/src/work-item/controllers/create-comment";
import createWorkItem from "../../../apps/api/src/work-item/controllers/create-work-item";
import { deleteCommentInTransaction } from "../../../apps/api/src/work-item/controllers/delete-comment";
import { deleteWorkItemInTransaction } from "../../../apps/api/src/work-item/controllers/delete-work-item";
import detachWorkItemParent from "../../../apps/api/src/work-item/controllers/detach-work-item-parent";
import { moveWorkItem } from "../../../apps/api/src/work-item/controllers/move-work-item";
import rankWorkItem from "../../../apps/api/src/work-item/controllers/rank-work-item";
import setWorkItemParent from "../../../apps/api/src/work-item/controllers/set-work-item-parent";
import updateComment from "../../../apps/api/src/work-item/controllers/update-comment";
import updateWorkItem from "../../../apps/api/src/work-item/controllers/update-work-item";
import { watchWorkItem } from "../../../apps/api/src/work-item/controllers/watch-work-item";
import { withCreationTransaction } from "../../../apps/api/src/work-item/create-preparation";
import { WORK_ITEM_HIERARCHY_LOCK_NAMESPACE } from "../../../apps/api/src/work-item/hierarchy-lock";
import {
  createWorkItemRelation,
  deleteWorkItemRelationInTransaction,
} from "../../../apps/api/src/work-item-relation/service";
import { deleteWorkspaceRoleDependents } from "../../../apps/api/src/workspace/controllers/delete-workspace-role-dependents";
import { withConfiguredAgentAuthority } from "../helpers/agent-authority";
import {
  addCustomer,
  buildTenant,
  portalRequest,
} from "../helpers/approval-fixtures";
import {
  mockAnonymousSession,
  mockAuthenticatedSession,
} from "../helpers/auth";
import { resetTestDatabase } from "../helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantWorkItemProjectAccess,
  requireRow,
} from "../helpers/fixtures";
import {
  createLinkedSubmission,
  enableIntake,
} from "../helpers/portal-backlog";
import { addMember } from "../helpers/reach-world";
import {
  enableSecurityConfirmation,
  seedMockedSessionForStepUp,
} from "../helpers/step-up";
import { ensureCreationWorkflow } from "../helpers/workflow";
import {
  confirmAll,
  dryRunAndExecuteBody,
  call as engineCall,
  post as enginePost,
  makeRecords,
  registerFake,
  setFakeFixture,
  startRun,
} from "./engine-helpers";

type App = ReturnType<typeof createApp>["app"];
const jsonHeaders = { "content-type": "application/json" };

beforeEach(async () => {
  await resetTestDatabase();
  await enableSecurityConfirmation();
});

afterEach(() => {
  setImportAttachmentDependencies(null);
  unregisterImportAdapter("import.mcp");
  clearFakeFixtures();
  setImportEngineAutoStart(false);
});

async function world() {
  const { user, workspace } = await createWorkspaceMember({ role: "owner" });
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, user.id));
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  await grantWorkItemProjectAccess(user.id, project.id);
  const type = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: workspace.id,
        key: `lifecycle-${randomUUID()}`,
        name: "Lifecycle task",
        category: "delivery",
      })
      .returning(),
    "type",
  );
  const backlogTemplate = requireRow(
    await db
      .insert(schema.stateTemplateTable)
      .values({
        workspaceId: workspace.id,
        key: `lifecycle-backlog-${randomUUID()}`,
        name: "Backlog",
        group: "backlog",
      })
      .returning(),
    "backlog template",
  );
  requireRow(
    await db
      .insert(schema.stateTable)
      .values({
        projectId: project.id,
        stateTemplateId: backlogTemplate.id,
        isDefault: true,
      })
      .returning(),
    "backlog state",
  );
  await ensureCreationWorkflow({
    workspaceId: workspace.id,
    projectId: project.id,
    typeId: type.id,
  });
  await db
    .insert(schema.instanceFeatureFlagTable)
    .values({ featureKey: "feature.mcp", enabled: true })
    .onConflictDoUpdate({
      target: schema.instanceFeatureFlagTable.featureKey,
      set: { enabled: true },
    });
  const key = await createPersonalApiKey(
    { userId: user.id },
    {
      name: "lifecycle integration key",
      capabilities: [
        "instance:admin",
        "work_item:create",
        "work_item:read",
        "work_item:update",
      ],
      isMcp: true,
    },
  );
  mockAuthenticatedSession(user);
  return { user, workspace, project, type, key, ...createApp() };
}

function apiKeyRequest(app: App, key: string, path: string, init: RequestInit) {
  mockAnonymousSession();
  const headers = new Headers(init.headers);
  headers.set("x-api-key", key);
  const configured = withConfiguredAgentAuthority(path, { ...init, headers });
  return app.request(configured.input, configured.init);
}

const post = (body: unknown, key = randomUUID()) =>
  ({
    method: "POST",
    headers: { ...jsonHeaders, "Idempotency-Key": key },
    body: JSON.stringify(body),
  }) satisfies RequestInit;

async function createItem(
  app: App,
  projectId: string,
  typeId: string,
  extra: Record<string, unknown> = {},
) {
  const response = await app.request(`/api/projects/${projectId}/work-items`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ typeId, title: "Lifecycle item", ...extra }),
  });
  return response;
}

const START = "2025-03-01T00:00:00.000Z";
const DUE = "2025-03-05T00:00:00.000Z";

describe("work-item date pair validation (startDate <= dueDate)", () => {
  it("rejects create with startDate after dueDate with a field-specific 422", async () => {
    const { app, project, type } = await world();
    const response = await createItem(app, project.id, type.id, {
      startDate: DUE,
      dueDate: START,
    });
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("startDate");
  });

  it("accepts equality and null endpoints on create", async () => {
    const { app, project, type } = await world();
    for (const extra of [
      { startDate: START, dueDate: START },
      { startDate: null, dueDate: DUE },
      { startDate: START, dueDate: null },
      { startDate: null, dueDate: null },
    ]) {
      const response = await createItem(app, project.id, type.id, extra);
      expect(response.status, await response.clone().text()).toBeLessThan(300);
    }
  });

  it("still edits other fields of an item whose dates were stored reversed", async () => {
    const { app, project, type } = await world();
    const created = await createItem(app, project.id, type.id);
    const item = (await created.json()) as { key: string; version: number };
    await db
      .update(schema.workItemTable)
      .set({ startDate: new Date(DUE), dueDate: new Date(START) })
      .where(eq(schema.workItemTable.key, item.key));
    const patch = (body: Record<string, unknown>, version: number) =>
      app.request(`/api/work-items/${item.key}`, {
        method: "PATCH",
        headers: { ...jsonHeaders, "if-match": `"${version}"` },
        body: JSON.stringify(body),
      });
    const renamed = await patch({ title: "Renamed" }, item.version);
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const { version } = (await renamed.json()) as { version: number };
    expect((await patch({ startDate: DUE }, version)).status).toBe(422);
    expect((await patch({ dueDate: DUE }, version)).status).toBe(200);
  });

  it("validates the merged pair under lock on update and distinguishes omitted vs cleared null", async () => {
    const { app, project, type } = await world();
    const created = await createItem(app, project.id, type.id, {
      startDate: START,
      dueDate: DUE,
    });
    expect(created.status).toBeLessThan(300);
    const item = (await created.json()) as { key: string; version: number };

    // Crossing patch: moving startDate past the persisted dueDate must 422.
    const crossing = await app.request(`/api/work-items/${item.key}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, "if-match": `"${item.version}"` },
      body: JSON.stringify({ startDate: "2025-03-06T00:00:00.000Z" }),
    });
    expect(crossing.status).toBe(422);

    // Omitted endpoints preserve the pair; a valid single-endpoint patch succeeds.
    const ok = await app.request(`/api/work-items/${item.key}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, "if-match": `"${item.version}"` },
      body: JSON.stringify({ startDate: "2025-03-02T00:00:00.000Z" }),
    });
    expect(ok.status, await ok.clone().text()).toBeLessThan(300);
    const patched = (await ok.json()) as { version: number };

    // Explicit null clears dueDate; a formerly invalid startDate is then acceptable.
    const cleared = await app.request(`/api/work-items/${item.key}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, "if-match": `"${patched.version}"` },
      body: JSON.stringify({ dueDate: null }),
    });
    expect(cleared.status, await cleared.clone().text()).toBeLessThan(300);
    const afterClear = (await cleared.json()) as { version: number };
    const repush = await app.request(`/api/work-items/${item.key}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, "if-match": `"${afterClear.version}"` },
      body: JSON.stringify({ startDate: "2025-03-06T00:00:00.000Z" }),
    });
    expect(repush.status, await repush.clone().text()).toBeLessThan(300);
  });
});

describe("records import lifecycle", () => {
  async function runFixture() {
    const w = await world();
    const sourceRef = `lifecycle-${randomUUID()}`;
    const created = await apiKeyRequest(
      w.app,
      w.key.key,
      "/api/imports",
      post({
        workspaceId: w.workspace.id,
        projectId: w.project.id,
        pluginId: "import.mcp",
        sourceRef,
      }),
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const run = (await created.json()) as { id: string; version: number };
    return { ...w, run, sourceRef };
  }

  const records = (typeId: string, rows: Array<Record<string, unknown>>) =>
    rows.map((row, index) => ({
      sourceType: "issue",
      sourceId: `src-${index + 1}`,
      item: { typeId, title: `Imported ${index + 1}`, ...row },
    }));

  type RunWorld = Awaited<ReturnType<typeof runFixture>>;

  const importRecord = (
    typeId: string,
    sourceId: string,
    extra: Record<string, unknown> = {},
    title = `Imported ${sourceId}`,
  ) => ({
    sourceType: "issue",
    sourceId,
    item: { typeId, title },
    ...extra,
  });

  async function addCompatibleProject(w: RunWorld) {
    const { project } = await createProjectFixture({
      workspaceId: w.workspace.id,
    });
    await grantWorkItemProjectAccess(w.user.id, project.id);
    const states = await db
      .select()
      .from(schema.stateTable)
      .where(eq(schema.stateTable.projectId, w.project.id));
    const defaultState = states.find((state) => state.isDefault);
    if (!defaultState) throw new Error("default state fixture missing");
    await db.insert(schema.stateTable).values({
      projectId: project.id,
      stateTemplateId: defaultState.stateTemplateId,
      isDefault: true,
    });
    await ensureCreationWorkflow({
      workspaceId: w.workspace.id,
      projectId: project.id,
      typeId: w.type.id,
    });
    return project;
  }

  async function createSiblingRun(w: RunWorld, projectId: string) {
    const created = await apiKeyRequest(
      w.app,
      w.key.key,
      "/api/imports",
      post({
        workspaceId: w.workspace.id,
        projectId,
        pluginId: "import.mcp",
        sourceRef: w.sourceRef,
      }),
    );
    expect(created.status, await created.clone().text()).toBe(200);
    return (await created.json()) as { id: string };
  }

  async function currentRun(w: RunWorld, runId = w.run.id) {
    const response = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${runId}`,
      { method: "GET" },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as { version: number; state: string };
  }

  async function commitRecords(
    w: RunWorld,
    chunkId: string,
    rows: unknown[],
    runId = w.run.id,
  ) {
    const before = await currentRun(w, runId);
    const preview = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${runId}/dry-run`,
      post({ chunkId, expectedVersion: before.version, records: rows }),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    const previewJson = (await preview.json()) as {
      previewDigest: string;
      runVersion: number;
    };
    const commit = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${runId}/records`,
      post({
        chunkId,
        expectedVersion: previewJson.runVersion,
        previewDigest: previewJson.previewDigest,
        records: rows,
      }),
    );
    expect([200, 202], await commit.clone().text()).toContain(commit.status);
    return (await commit.json()) as {
      kind?: string;
      runVersion: number;
      rows?: Array<{ targetId?: string; key?: string; outcome: string }>;
    };
  }

  async function finishRun(w: RunWorld, runId = w.run.id) {
    const before = await currentRun(w, runId);
    const finish = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${runId}/finish`,
      post({ expectedVersion: before.version }),
    );
    expect(finish.status, await finish.clone().text()).toBe(200);
    return (await finish.json()) as { state: string; version: number };
  }

  async function insertExpiredWarningChunk(
    w: RunWorld,
    input: {
      chunkId: string;
      sequence: number;
      expiresAt: Date;
      warnings: unknown[];
    },
  ) {
    await db.insert(schema.importChunkTable).values({
      importRunId: w.run.id,
      chunkId: input.chunkId,
      sequence: input.sequence,
      state: "previewed",
      expectedRunVersion: 1,
      inputDigest: "c".repeat(64),
      inputPayload: null,
      report: {
        counts: {
          created: 0,
          updated: 0,
          skipped: 0,
          rejected: 0,
          processed: 1,
        },
        rows: [],
        warnings: input.warnings,
      },
      recordCount: 1,
      expiresAt: input.expiresAt,
    });
  }

  it("preview rejects invalid date pairs with invalid_date_pair without blocking valid rows", async () => {
    const { app, key, type, run } = await runFixture();
    const body = {
      chunkId: "chunk-1",
      expectedVersion: 1,
      records: records(type.id, [
        { startDate: DUE, dueDate: START, title: "Invalid pair" },
        { startDate: START, dueDate: DUE, title: "Valid pair" },
        { startDate: START, dueDate: START, title: "Equal pair" },
      ]),
    };
    const preview = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/dry-run`,
      post(body),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    const report = (await preview.json()) as {
      rows: Array<{ outcome: string; code?: string }>;
      previewDigest: string;
    };
    expect(report.rows[0]).toMatchObject({
      outcome: "reject",
      code: "invalid_date_pair",
    });
    expect(report.rows[1]?.outcome).toBe("create");
    expect(report.rows[2]?.outcome).toBe("create");

    // Commit: valid rows write, the invalid row is a reject, nothing crashes.
    const commit = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/records`,
      post({
        ...body,
        expectedVersion: 2,
        previewDigest: report.previewDigest,
      }),
    );
    expect(commit.status, await commit.clone().text()).toBe(200);
    const committed = (await commit.json()) as {
      rows: Array<{ outcome: string; code?: string }>;
    };
    expect(committed.rows[0]?.outcome).toBe("reject");
    expect(committed.rows[1]?.outcome).toBe("create");
  });

  it("emits informational title-collision warnings at preview without changing outcomes", async () => {
    const { app, key, type, run } = await runFixture();
    const body = {
      chunkId: "chunk-1",
      expectedVersion: 1,
      records: records(type.id, [
        { title: "Recurring group" },
        { title: "  recurring   GROUP " },
        { title: "Distinct" },
      ]),
    };
    // Give the two colliding rows distinct source ids (the production case).
    const colliding = body.records[1];
    if (!colliding) throw new Error("fixture row missing");
    colliding.sourceId = "src-collide-2";
    const preview = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/dry-run`,
      post(body),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    const report = (await preview.json()) as {
      rows: Array<{ outcome: string }>;
      warnings?: Array<{ code: string; severity: string }>;
    };
    const collision = report.warnings?.find(
      (w) => w.code === "title_collision",
    );
    expect(collision).toBeDefined();
    expect(collision?.severity).toBe("info");
    // Never blocking: every row keeps its ordinary outcome.
    expect(report.rows.every((row) => row.outcome === "create")).toBe(true);
  });

  it("matches NFKC fullwidth and collapsed-whitespace existing titles at preview", async () => {
    const w = await runFixture();
    mockAuthenticatedSession(w.user);
    const existing = await createItem(w.app, w.project.id, w.type.id, {
      title: "Ｈｅｌｌｏ　 　Ｗｏｒｌｄ",
    });
    expect(existing.status, await existing.clone().text()).toBeLessThan(300);

    const preview = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/dry-run`,
      post({
        chunkId: "nfkc-collision-chunk",
        expectedVersion: 1,
        records: [importRecord(w.type.id, "nfkc-source", {}, "hello world")],
      }),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    const report = (await preview.json()) as {
      warnings?: Array<{
        code: string;
        normalizedTitle: string;
        existingTargetCount: number;
      }>;
    };
    expect(report.warnings).toEqual([
      expect.objectContaining({
        code: "title_collision",
        normalizedTitle: "hello world",
        existingTargetCount: 1,
      }),
    ]);
  });

  it("matches a fullwidth title bounded by leading and trailing tabs at preview", async () => {
    const w = await runFixture();
    mockAuthenticatedSession(w.user);
    const existing = await createItem(w.app, w.project.id, w.type.id, {
      title: "\tＨｅｌｌｏ　 　Ｗｏｒｌｄ\t",
    });
    expect(existing.status, await existing.clone().text()).toBeLessThan(300);

    const preview = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/dry-run`,
      post({
        chunkId: "tab-nfkc-collision-chunk",
        expectedVersion: 1,
        records: [
          importRecord(w.type.id, "tab-nfkc-source", {}, "hello world"),
        ],
      }),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    const report = (await preview.json()) as {
      warnings?: Array<{
        code: string;
        normalizedTitle: string;
        existingTargetCount: number;
      }>;
    };
    expect(report.warnings).toEqual([
      expect.objectContaining({
        code: "title_collision",
        normalizedTitle: "hello world",
        existingTargetCount: 1,
      }),
    ]);
  });

  it("withdraws finish eligibility when the mapping profile changed", async () => {
    const w = await runFixture();
    await commitRecords(w, "profiled", [importRecord(w.type.id, "profiled")]);
    const [run] = await db
      .select()
      .from(schema.importRunTable)
      .where(eq(schema.importRunTable.id, w.run.id));
    if (!run) throw new Error("missing run");
    const [profile] = await db
      .insert(schema.importMappingProfileTable)
      .values({
        workspaceId: run.workspaceId,
        pluginId: run.pluginId,
        sourceRef: run.sourceRef,
        name: "finish-eligibility",
        mapping: { version: 1, mode: "canonical" },
      })
      .returning();
    if (!profile) throw new Error("missing profile");
    await db
      .update(schema.importRunTable)
      .set({
        profileId: profile.id,
        stats: { ...run.stats, profileVersion: profile.version },
      })
      .where(eq(schema.importRunTable.id, run.id));
    const eligible = async () => {
      const response = await apiKeyRequest(
        w.app,
        w.key.key,
        `/api/imports/${w.run.id}`,
        { method: "GET" },
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { finishEligible: boolean })
        .finishEligible;
    };
    expect(await eligible()).toBe(true);
    await db
      .update(schema.importMappingProfileTable)
      .set({ version: profile.version + 1 })
      .where(eq(schema.importMappingProfileTable.id, profile.id));
    expect(await eligible()).toBe(false);
  });

  it("reports finish eligibility only for contiguous settled committed chunks", async () => {
    const w = await runFixture();
    const eligible = async () => {
      const response = await apiKeyRequest(
        w.app,
        w.key.key,
        `/api/imports/${w.run.id}`,
        { method: "GET" },
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { finishEligible: boolean })
        .finishEligible;
    };
    expect(await eligible()).toBe(false);
    await commitRecords(w, "eligible", [importRecord(w.type.id, "eligible")]);
    expect(await eligible()).toBe(true);
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.importRunId, w.run.id));
    if (!chunk) throw new Error("missing committed chunk");
    await db
      .update(schema.importChunkTable)
      .set({
        report: { ...chunk.report, pendingAttachments: [{ id: "pending" }] },
      })
      .where(eq(schema.importChunkTable.id, chunk.id));
    expect(await eligible()).toBe(false);
    await db
      .update(schema.importChunkTable)
      .set({ report: chunk.report })
      .where(eq(schema.importChunkTable.id, chunk.id));
    await db
      .update(schema.importRunTable)
      .set({ lastCommittedChunk: 5 })
      .where(eq(schema.importRunTable.id, w.run.id));
    expect(await eligible()).toBe(false);
    await db
      .update(schema.importRunTable)
      .set({ lastCommittedChunk: chunk.sequence })
      .where(eq(schema.importRunTable.id, w.run.id));
    await insertExpiredWarningChunk(w, {
      chunkId: "live",
      sequence: chunk.sequence + 1,
      expiresAt: new Date(Date.now() + 60_000),
      warnings: [],
    });
    expect(await eligible()).toBe(false);
  });

  it("finish completes the run atomically, replays by idempotency key and bars later commits", async () => {
    const { app, key, type, run } = await runFixture();
    const body = {
      chunkId: "chunk-1",
      expectedVersion: 1,
      records: records(type.id, [{ title: "Only row" }]),
    };
    const preview = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/dry-run`,
      post(body),
    );
    const previewJson = (await preview.json()) as { previewDigest: string };
    const commit = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/records`,
      post({
        ...body,
        expectedVersion: 2,
        previewDigest: previewJson.previewDigest,
      }),
    );
    expect(commit.status, await commit.clone().text()).toBe(200);
    const committed = (await commit.json()) as { runVersion: number };

    // Wrong expected version conflicts.
    const conflict = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/finish`,
      post({ expectedVersion: 1 }),
    );
    expect(conflict.status).toBe(409);

    // Correct finish transitions to completed with a run_finished log entry.
    const finishKey = randomUUID();
    const finish = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/finish`,
      post({ expectedVersion: committed.runVersion }, finishKey),
    );
    expect(finish.status, await finish.clone().text()).toBe(200);
    const finished = (await finish.json()) as {
      state: string;
      version: number;
      log: Array<{ code: string }>;
    };
    expect(finished.state).toBe("completed");
    expect(finished.version).toBe(committed.runVersion + 1);
    expect(finished.log.some((entry) => entry.code === "run_finished")).toBe(
      true,
    );

    // Same idempotency key replays the identical receipt instead of re-finishing.
    const replay = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/finish`,
      post({ expectedVersion: committed.runVersion }, finishKey),
    );
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBeTruthy();
    const replayed = (await replay.json()) as { version: number };
    expect(replayed).toEqual(finished);

    // A second chunk can never commit on a finished run.
    const late = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/records`,
      post({
        chunkId: "chunk-2",
        expectedVersion: finished.version,
        previewDigest: "0".repeat(64),
        records: records(type.id, [{ title: "Late row" }]),
      }),
    );
    expect(late.status).toBe(409);

    // Finishing twice without the replay key conflicts: the run is no longer running.
    const refinish = await apiKeyRequest(
      app,
      key.key,
      `/api/imports/${run.id}/finish`,
      post({ expectedVersion: finished.version }),
    );
    expect(refinish.status).toBe(409);
  });

  it("re-imports a title onto an item whose dates were stored reversed", async () => {
    const w = await runFixture();
    const first = await commitRecords(w, "reversed-1", [
      importRecord(w.type.id, "reversed-row"),
    ]);
    const targetId = first.rows?.[0]?.targetId;
    if (!targetId) throw new Error("expected an imported item");
    await db
      .update(schema.workItemTable)
      .set({ startDate: new Date(DUE), dueDate: new Date(START) })
      .where(eq(schema.workItemTable.id, targetId));
    const second = await commitRecords(w, "reversed-2", [
      importRecord(w.type.id, "reversed-row", {
        item: { typeId: w.type.id, title: "Renamed by import" },
      }),
    ]);
    expect(second.rows?.[0]?.outcome).toBe("update");
    const [item] = await db
      .select({ title: schema.workItemTable.title })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, targetId));
    expect(item?.title).toBe("Renamed by import");
  });

  it("rolls the finish back when its retry receipt cannot be stored", async () => {
    const w = await runFixture();
    const committed = await commitRecords(w, "receipt-chunk", [
      importRecord(w.type.id, "receipt-row"),
    ]);
    const finishKey = randomUUID();
    const finish = () =>
      apiKeyRequest(
        w.app,
        w.key.key,
        `/api/imports/${w.run.id}/finish`,
        post({ expectedVersion: committed.runVersion }, finishKey),
      );
    await db.execute(sql`
      CREATE FUNCTION refuse_receipt() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'receipt storage failed'; END $$`);
    await db.execute(sql`
      CREATE TRIGGER refuse_receipt BEFORE UPDATE ON idempotency_key
      FOR EACH ROW WHEN (NEW.state = 'done') EXECUTE FUNCTION refuse_receipt()`);
    try {
      expect((await finish()).status).toBeGreaterThanOrEqual(500);
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_receipt ON idempotency_key`);
      await db.execute(sql`DROP FUNCTION refuse_receipt()`);
    }
    const [run] = await db
      .select({ state: schema.importRunTable.state })
      .from(schema.importRunTable)
      .where(eq(schema.importRunTable.id, w.run.id));
    expect(run?.state).toBe("running");
  });

  it("finishing one concurrent run leaves a sibling run's deferred provenance and losses untouched", async () => {
    const w = await runFixture();
    const siblingProject = await addCompatibleProject(w);
    const siblingRun = await createSiblingRun(w, siblingProject.id);

    const first = await commitRecords(w, "run-a-deferred", [
      importRecord(w.type.id, "run-a-child", {
        parent: { sourceType: "issue", sourceId: "run-a-missing-parent" },
      }),
    ]);
    const sibling = await commitRecords(
      w,
      "run-b-deferred",
      [
        importRecord(w.type.id, "run-b-child", {
          parent: { sourceType: "issue", sourceId: "run-b-missing-parent" },
        }),
      ],
      siblingRun.id,
    );
    const firstTarget = first.rows?.[0]?.targetId;
    const siblingTarget = sibling.rows?.[0]?.targetId;
    if (!firstTarget || !siblingTarget)
      throw new Error("deferred import targets missing");

    await finishRun(w, w.run.id);

    const [firstProvenance] = await db
      .select()
      .from(schema.importProvenanceTable)
      .where(eq(schema.importProvenanceTable.entityId, firstTarget))
      .limit(1);
    const [siblingProvenance] = await db
      .select()
      .from(schema.importProvenanceTable)
      .where(eq(schema.importProvenanceTable.entityId, siblingTarget))
      .limit(1);
    expect(firstProvenance?.importRunId).toBe(w.run.id);
    expect(firstProvenance?.deferredLinks).toBeNull();
    expect(siblingProvenance?.importRunId).toBe(siblingRun.id);
    expect(siblingProvenance?.projectId).toBe(siblingProject.id);
    expect(siblingProvenance?.deferredLinks).toMatchObject({
      parent: { sourceType: "issue", sourceId: "run-b-missing-parent" },
    });
    const firstLosses = await db
      .select()
      .from(importLossTable)
      .where(eq(importLossTable.importRunId, w.run.id));
    const siblingLosses = await db
      .select()
      .from(importLossTable)
      .where(eq(importLossTable.importRunId, siblingRun.id));
    expect(firstLosses.some((loss) => loss.code === "parent_unavailable")).toBe(
      true,
    );
    expect(siblingLosses).toHaveLength(0);
  });

  it("finish refuses a deferred relation whose source moved to another project", async () => {
    const w = await runFixture();
    const sourceCommit = await commitRecords(w, "moved-source-chunk", [
      importRecord(w.type.id, "moved-source", {
        relations: [
          {
            type: "relates",
            target: { sourceType: "issue", sourceId: "moved-target" },
          },
        ],
      }),
    ]);
    const sourceItemId = sourceCommit.rows?.[0]?.targetId;
    const sourceKey = sourceCommit.rows?.[0]?.key;
    if (!sourceItemId || !sourceKey) throw new Error("moved source missing");
    const [beforeMoveProvenance] = await db
      .select()
      .from(schema.importProvenanceTable)
      .where(eq(schema.importProvenanceTable.entityId, sourceItemId))
      .limit(1);
    expect(beforeMoveProvenance?.deferredLinks).toMatchObject({
      relations: [
        {
          type: "relates",
          target: { sourceType: "issue", sourceId: "moved-target" },
        },
      ],
    });

    const destinationProject = await addCompatibleProject(w);
    const [sourceBeforeMove] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, sourceItemId))
      .limit(1);
    if (!sourceBeforeMove) throw new Error("source work item missing");
    const move = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/v2/work-items/${sourceKey}/move`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders,
          "Idempotency-Key": randomUUID(),
          "if-match": `"${sourceBeforeMove.version}"`,
        },
        body: JSON.stringify({
          targetProjectId: destinationProject.id,
          moveChildren: false,
        }),
      },
    );
    expect(move.status, await move.clone().text()).toBe(200);
    const [movedSource] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, sourceItemId))
      .limit(1);
    expect(movedSource?.projectId).toBe(destinationProject.id);

    const destinationRun = await createSiblingRun(w, destinationProject.id);
    await commitRecords(
      w,
      "moved-target-chunk",
      [importRecord(w.type.id, "moved-target")],
      destinationRun.id,
    );
    const finished = await finishRun(w, w.run.id);
    expect(finished.state).toBe("completed");

    const relationsOnMovedItem = await db
      .select()
      .from(schema.workItemRelationTable)
      .where(eq(schema.workItemRelationTable.sourceId, sourceItemId));
    expect(relationsOnMovedItem).toHaveLength(0);
    const [afterFinishProvenance] = await db
      .select()
      .from(schema.importProvenanceTable)
      .where(eq(schema.importProvenanceTable.entityId, sourceItemId))
      .limit(1);
    expect(afterFinishProvenance?.importRunId).toBe(w.run.id);
    expect(afterFinishProvenance?.deferredLinks).toBeNull();
    const losses = await db
      .select()
      .from(importLossTable)
      .where(eq(importLossTable.importRunId, w.run.id));
    expect(losses).toEqual([
      expect.objectContaining({
        code: "relation_invalid",
        sourceType: "issue",
        sourceId: "moved-source",
        detailCode: "relation",
      }),
    ]);
  });

  it("rejected finishes do not recover attachments or mutate attempts and losses", async () => {
    const w = await runFixture();
    const download = vi.fn(async () => ({
      ok: false as const,
      code: "failed" as const,
      retryable: true,
    }));
    setImportAttachmentDependencies({ download });
    await commitRecords(w, "attachment-chunk", [
      importRecord(w.type.id, "attachment-source", {
        attachments: [
          {
            sourceId: "attachment-1",
            url: "https://files.source.example.test/attachment-1.png",
            filename: "attachment-1.png",
            mimeType: "image/png",
          },
        ],
      }),
    ]);
    const target = requireRow(
      await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.projectId, w.project.id))
        .limit(1),
      "attachment target",
    );
    let [attachmentChunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.chunkId, "attachment-chunk"))
      .limit(1);
    if (!attachmentChunk) throw new Error("attachment chunk missing");
    const pendingJob = {
      workspaceId: w.workspace.id,
      organisationId: "attachment-fixture-organisation",
      projectId: w.project.id,
      runId: w.run.id,
      pluginId: "import.mcp",
      system: w.sourceRef,
      chunkRowId: attachmentChunk.id,
      workItemId: target.id,
      sourceType: "issue",
      sourceId: "attachment-source",
      attachment: {
        sourceId: "attachment-1",
        url: "https://files.source.example.test/attachment-1.png",
        filename: "attachment-1.png",
        mimeType: "image/png",
      },
      uploaderPersonId: null,
      attachmentOrganisationId: null,
      attempts: 1,
    };
    await db
      .update(schema.importChunkTable)
      .set({
        report: {
          ...attachmentChunk.report,
          pendingAttachments: [pendingJob],
        },
      })
      .where(eq(schema.importChunkTable.id, attachmentChunk.id));

    const approvalRows = Array.from({ length: 51 }, (_, index) =>
      importRecord(w.type.id, `approval-${index + 1}`),
    );
    const approvalCommit = await commitRecords(
      w,
      "approval-chunk",
      approvalRows,
    );
    expect(approvalCommit.kind).toBe("pending_approval");

    [attachmentChunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.id, attachmentChunk.id))
      .limit(1);
    if (!attachmentChunk) throw new Error("attachment chunk missing");
    const reportBefore = attachmentChunk.report;
    const lossesBefore = await db
      .select()
      .from(importLossTable)
      .where(eq(importLossTable.importRunId, w.run.id));
    const downloadCallsBefore = download.mock.calls.length;
    const beforeFinish = await currentRun(w);

    const wrongVersion = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/finish`,
      post({ expectedVersion: beforeFinish.version - 1 }),
    );
    expect(wrongVersion.status).toBe(409);
    const liveApproval = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/finish`,
      post({ expectedVersion: beforeFinish.version }),
    );
    expect(liveApproval.status).toBe(409);

    const [approvalChunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.chunkId, "approval-chunk"))
      .limit(1);
    if (!approvalChunk?.pendingActionId)
      throw new Error("pending approval missing");
    await db
      .update(schema.pendingActionTable)
      .set({ state: "denied", decidedAt: new Date() })
      .where(eq(schema.pendingActionTable.id, approvalChunk.pendingActionId));
    const unresolvedAttachments = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/finish`,
      post({ expectedVersion: beforeFinish.version }),
    );
    expect(unresolvedAttachments.status).toBe(409);

    const [chunkAfter] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.id, attachmentChunk.id))
      .limit(1);
    const lossesAfter = await db
      .select()
      .from(importLossTable)
      .where(eq(importLossTable.importRunId, w.run.id));
    expect(download).toHaveBeenCalledTimes(downloadCallsBefore);
    expect(chunkAfter?.report).toEqual(reportBefore);
    expect(lossesAfter).toEqual(lossesBefore);
  });

  it("finish succeeds after its large-chunk approval is denied", async () => {
    const w = await runFixture();
    const rows = Array.from({ length: 51 }, (_, index) =>
      importRecord(w.type.id, `denied-approval-${index + 1}`),
    );
    const committed = await commitRecords(w, "denied-approval-chunk", rows);
    expect(committed.kind).toBe("pending_approval");
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.chunkId, "denied-approval-chunk"))
      .limit(1);
    if (!chunk?.pendingActionId) throw new Error("pending approval missing");
    await db
      .update(schema.pendingActionTable)
      .set({ state: "denied", decidedAt: new Date() })
      .where(eq(schema.pendingActionTable.id, chunk.pendingActionId));

    const finished = await finishRun(w);
    expect(finished.state).toBe("completed");
  });

  it("finish succeeds when its pending approval is past expiry", async () => {
    const w = await runFixture();
    const rows = Array.from({ length: 51 }, (_, index) =>
      importRecord(w.type.id, `expired-approval-${index + 1}`),
    );
    const committed = await commitRecords(w, "expired-approval-chunk", rows);
    expect(committed.kind).toBe("pending_approval");
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.chunkId, "expired-approval-chunk"))
      .limit(1);
    if (!chunk?.pendingActionId) throw new Error("pending approval missing");
    await db
      .update(schema.pendingActionTable)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.pendingActionTable.id, chunk.pendingActionId));

    const finished = await finishRun(w);
    expect(finished.state).toBe("completed");
  });

  it("finish succeeds when a terminal approval link is absent from the chunk", async () => {
    const w = await runFixture();
    const rows = Array.from({ length: 51 }, (_, index) =>
      importRecord(w.type.id, `absent-approval-${index + 1}`),
    );
    const committed = await commitRecords(w, "absent-approval-chunk", rows);
    expect(committed.kind).toBe("pending_approval");
    await db
      .update(schema.importChunkTable)
      .set({ pendingActionId: null })
      .where(eq(schema.importChunkTable.chunkId, "absent-approval-chunk"));

    const finished = await finishRun(w);
    expect(finished.state).toBe("completed");
  });

  it("rejects direct link writes after the run has finished", async () => {
    const w = await runFixture();
    const committed = await commitRecords(w, "link-target-chunk", [
      importRecord(w.type.id, "link-target"),
    ]);
    const targetId = committed.rows?.[0]?.targetId;
    if (!targetId) throw new Error("link target missing");
    await finishRun(w);

    const response = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/links`,
      post({
        links: [
          {
            sourceType: "issue",
            sourceId: "late-link-source",
            targetType: "work_item",
            targetId,
          },
        ],
      }),
    );
    expect(response.status).toBe(409);

    const approvalResponse = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/links`,
      post({
        links: Array.from({ length: 51 }, (_, index) => ({
          sourceType: "issue",
          sourceId: `late-approval-link-${index + 1}`,
          targetType: "work_item",
          targetId,
        })),
      }),
    );
    expect(approvalResponse.status).toBe(409);
  });

  it("expired preview cleanup strips identifying warning fields", async () => {
    const w = await runFixture();
    await insertExpiredWarningChunk(w, {
      chunkId: "expired-warning-preview",
      sequence: 0,
      expiresAt: new Date(Date.now() - 60_000),
      warnings: [
        {
          code: "title_collision",
          severity: "info",
          importedRecordCount: 1,
          existingTargetCount: 2,
          normalizedTitle: "private collision title",
          sourceRefs: ["private-source-reference"],
        },
      ],
    });

    expect(await cleanupExpiredImportChunks()).toBe(1);
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.chunkId, "expired-warning-preview"))
      .limit(1);
    const warnings = (chunk?.report as { warnings?: unknown } | undefined)
      ?.warnings;
    expect(warnings).toEqual([
      {
        code: "title_collision",
        severity: "info",
        importedRecordCount: 1,
        existingTargetCount: 2,
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain("private collision title");
    expect(JSON.stringify(warnings)).not.toContain("private-source-reference");
  });

  it("does not let scrubbed warning summaries fill a later cleanup batch", async () => {
    const w = await runFixture();
    const summary = {
      code: "title_collision",
      severity: "info",
      importedRecordCount: 1,
      existingTargetCount: 1,
    };
    await insertExpiredWarningChunk(w, {
      chunkId: "already-scrubbed-warning-preview",
      sequence: 0,
      expiresAt: new Date(Date.now() - 120_000),
      warnings: [summary],
    });
    await insertExpiredWarningChunk(w, {
      chunkId: "newer-sensitive-warning-preview",
      sequence: 1,
      expiresAt: new Date(Date.now() - 60_000),
      warnings: [
        {
          ...summary,
          normalizedTitle: "newer private collision title",
          sourceRefs: ["newer-private-source-reference"],
        },
      ],
    });

    expect(await cleanupExpiredImportChunks(1)).toBe(1);
    const [chunk] = await db
      .select()
      .from(schema.importChunkTable)
      .where(
        eq(schema.importChunkTable.chunkId, "newer-sensitive-warning-preview"),
      )
      .limit(1);
    const warnings = (chunk?.report as { warnings?: unknown } | undefined)
      ?.warnings;
    expect(warnings).toEqual([summary]);
    expect(JSON.stringify(warnings)).not.toContain(
      "newer private collision title",
    );
    expect(JSON.stringify(warnings)).not.toContain(
      "newer-private-source-reference",
    );
  });

  it("acquires the project hierarchy advisory lock before work_item row locks on records updates with relations", async () => {
    const w = await runFixture();
    const initial = await commitRecords(w, "lock-order-seed", [
      importRecord(w.type.id, "lock-item-a", {}, "Item A"),
      importRecord(w.type.id, "lock-target", {}, "Target"),
      importRecord(w.type.id, "lock-parent", {}, "Parent"),
    ]);
    const itemA = initial.rows?.[0];
    const target = initial.rows?.[1];
    const parent = initial.rows?.[2];
    if (!itemA?.targetId || !itemA.key || !target?.targetId || !parent?.key)
      throw new Error("lock order fixture items missing");

    const updateRecords = [
      importRecord(
        w.type.id,
        "lock-item-a",
        {
          relations: [
            {
              type: "relates",
              target: { sourceType: "issue", sourceId: "lock-target" },
            },
          ],
        },
        "Item A updated",
      ),
    ];
    const before = await currentRun(w);
    const preview = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/dry-run`,
      post({
        chunkId: "lock-order-update",
        expectedVersion: before.version,
        records: updateRecords,
      }),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    const previewJson = (await preview.json()) as {
      previewDigest: string;
      runVersion: number;
    };

    const locker = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    const probe = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    await locker.connect();
    await probe.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
        w.project.id,
      ]);

      const commitPromise = apiKeyRequest(
        w.app,
        w.key.key,
        `/api/imports/${w.run.id}/records`,
        post({
          chunkId: "lock-order-update",
          expectedVersion: previewJson.runVersion,
          previewDigest: previewJson.previewDigest,
          records: updateRecords,
        }),
      );

      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await probe.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND NOT granted",
          [WORK_ITEM_HIERARCHY_LOCK_NAMESPACE],
        );
        if ((result.rows[0]?.n ?? 0) >= 1) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);

      // Must succeed NOWAIT: the blocked records chunk cannot hold the project row lock
      // or item A's row lock before acquiring the project hierarchy advisory lock.
      const lockedProject = await locker.query<{ id: string }>(
        "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
        [w.project.id],
      );
      expect(lockedProject.rows).toEqual([{ id: w.project.id }]);
      const lockedRow = await locker.query<{ id: string }>(
        "SELECT id FROM work_item WHERE id = $1 FOR UPDATE NOWAIT",
        [itemA.targetId],
      );
      expect(lockedRow.rows).toEqual([{ id: itemA.targetId }]);

      await locker.query("COMMIT");
      const commitRes = await commitPromise;
      expect(commitRes.status, await commitRes.clone().text()).toBe(200);
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
      await probe.end();
    }

    const [updatedItem] = await db
      .select({ title: schema.workItemTable.title })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, itemA.targetId))
      .limit(1);
    expect(updatedItem?.title).toBe("Item A updated");
    const relations = await db
      .select()
      .from(schema.workItemRelationTable)
      .where(eq(schema.workItemRelationTable.sourceId, itemA.targetId));
    expect(relations).toEqual([
      expect.objectContaining({
        sourceId: itemA.targetId,
        targetId: target.targetId,
        type: "relates",
      }),
    ]);

    // Overlapping native reparent + records update with relation must finish without deadlock.
    const overlapRecords = [
      importRecord(
        w.type.id,
        "lock-item-a",
        {
          relations: [
            {
              type: "relates",
              target: { sourceType: "issue", sourceId: "lock-target" },
            },
          ],
        },
        "Item A overlapped",
      ),
    ];
    const [reparentResult, overlapCommit] = await Promise.all([
      setWorkItemParent(
        itemA.key,
        w.workspace.id,
        parent.key,
        w.user.id,
        "person",
      ),
      commitRecords(w, "lock-order-overlap", overlapRecords),
    ]);
    expect(reparentResult.parentId).toBe(parent.targetId);
    expect(overlapCommit.rows?.[0]?.outcome).toBe("update");

    // Overlapping native move INTO w.project.id + records chunk on w.project.id must not deadlock.
    const sourceProject = await addCompatibleProject(w);
    mockAuthenticatedSession(w.user);
    const createdMoveSource = await createItem(
      w.app,
      sourceProject.id,
      w.type.id,
      { title: "Incoming move item" },
    );
    expect(
      createdMoveSource.status,
      await createdMoveSource.clone().text(),
    ).toBeLessThan(300);
    const moveSource = (await createdMoveSource.json()) as {
      id: string;
      key: string;
      version: number;
    };
    const moveOverlapRecords = [
      importRecord(w.type.id, "lock-item-a", {}, "Item A after move overlap"),
    ];
    const beforeMoveOverlap = await currentRun(w);
    const moveOverlapPreview = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/dry-run`,
      post({
        chunkId: "lock-order-move-overlap",
        expectedVersion: beforeMoveOverlap.version,
        records: moveOverlapRecords,
      }),
    );
    expect(
      moveOverlapPreview.status,
      await moveOverlapPreview.clone().text(),
    ).toBe(200);
    const moveOverlapPreviewJson = (await moveOverlapPreview.json()) as {
      previewDigest: string;
      runVersion: number;
    };
    const [moveRes, moveOverlapCommit] = await Promise.all([
      apiKeyRequest(
        w.app,
        w.key.key,
        `/api/v2/work-items/${moveSource.key}/move`,
        {
          method: "POST",
          headers: {
            ...jsonHeaders,
            "Idempotency-Key": randomUUID(),
            "if-match": `"${moveSource.version}"`,
          },
          body: JSON.stringify({
            targetProjectId: w.project.id,
            moveChildren: false,
          }),
        },
      ),
      apiKeyRequest(
        w.app,
        w.key.key,
        `/api/imports/${w.run.id}/records`,
        post({
          chunkId: "lock-order-move-overlap",
          expectedVersion: moveOverlapPreviewJson.runVersion,
          previewDigest: moveOverlapPreviewJson.previewDigest,
          records: moveOverlapRecords,
        }),
      ),
    ]);
    expect(moveRes.status, await moveRes.clone().text()).toBe(200);
    expect(
      moveOverlapCommit.status,
      await moveOverlapCommit.clone().text(),
    ).toBe(200);
    const [movedIntoProject] = await db
      .select({ projectId: schema.workItemTable.projectId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, moveSource.id))
      .limit(1);
    expect(movedIntoProject?.projectId).toBe(w.project.id);
  });

  it("finish acquires the project hierarchy advisory lock before the project row lock", async () => {
    const w = await runFixture();
    await commitRecords(w, "finish-lock-seed", [
      importRecord(w.type.id, "finish-lock-item"),
    ]);
    const before = await currentRun(w);

    const locker = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    const probe = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    await locker.connect();
    await probe.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
        w.project.id,
      ]);

      const finishPromise = apiKeyRequest(
        w.app,
        w.key.key,
        `/api/imports/${w.run.id}/finish`,
        post({ expectedVersion: before.version }),
      );

      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await probe.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND NOT granted",
          [WORK_ITEM_HIERARCHY_LOCK_NAMESPACE],
        );
        if ((result.rows[0]?.n ?? 0) >= 1) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);

      const lockedProject = await locker.query<{ id: string }>(
        "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
        [w.project.id],
      );
      expect(lockedProject.rows).toEqual([{ id: w.project.id }]);

      await locker.query("COMMIT");
      const finishRes = await finishPromise;
      expect(finishRes.status, await finishRes.clone().text()).toBe(200);
      const finished = (await finishRes.json()) as { state: string };
      expect(finished.state).toBe("completed");
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
      await probe.end();
    }
  });

  it("indexes all moved-source deferred relation losses beyond MAX_REPORTED_LOSSES when targets arrive in a later chunk", async () => {
    const w = await runFixture();
    const sourceCount = 26;
    const targetCount = 40;
    const targetIds = Array.from(
      { length: targetCount },
      (_, index) => `many-target-${index + 1}`,
    );
    const sourceRecords = Array.from({ length: sourceCount }, (_, index) =>
      importRecord(w.type.id, `many-moved-${index + 1}`, {
        relations: targetIds.map((targetId) => ({
          type: "relates",
          target: { sourceType: "issue", sourceId: targetId },
        })),
      }),
    );

    const sourceCommit = await commitRecords(
      w,
      "many-moved-sources",
      sourceRecords,
    );
    const sourceRows = sourceCommit.rows ?? [];
    expect(sourceRows).toHaveLength(sourceCount);

    const destinationProject = await addCompatibleProject(w);
    // apiKeyRequest switches the session mock to anonymous; restore session auth for the 26 moves
    // so they do not trip the per-API-key 5/min bulk rate limit.
    mockAuthenticatedSession(w.user);
    for (const row of sourceRows) {
      if (!row.targetId || !row.key) throw new Error("source row missing");
      const [beforeMove] = await db
        .select({ version: schema.workItemTable.version })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, row.targetId))
        .limit(1);
      if (!beforeMove) throw new Error("source work item missing");
      const move = await w.app.request(`/api/v2/work-items/${row.key}/move`, {
        method: "POST",
        headers: {
          ...jsonHeaders,
          "Idempotency-Key": randomUUID(),
          "if-match": `"${beforeMove.version}"`,
        },
        body: JSON.stringify({
          targetProjectId: destinationProject.id,
          moveChildren: false,
        }),
      });
      expect(move.status, await move.clone().text()).toBe(200);
    }

    // Targets arrive in an ordinary chunk on the same run: 26 * 40 = 1,040 losses (> 1,000 cap).
    await commitRecords(
      w,
      "many-targets-arrive",
      targetIds.map((targetId) => importRecord(w.type.id, targetId)),
    );

    for (const row of sourceRows) {
      if (!row.targetId) throw new Error("source targetId missing");
      const [prov] = await db
        .select({ deferredLinks: schema.importProvenanceTable.deferredLinks })
        .from(schema.importProvenanceTable)
        .where(eq(schema.importProvenanceTable.entityId, row.targetId))
        .limit(1);
      expect(prov?.deferredLinks).toBeNull();
    }

    const dbLosses = await db
      .select()
      .from(importLossTable)
      .where(eq(importLossTable.importRunId, w.run.id));
    expect(dbLosses).toHaveLength(sourceCount);
    expect(new Set(dbLosses.map((loss) => loss.sourceId)).size).toBe(
      sourceCount,
    );
    expect(dbLosses.every((loss) => loss.code === "relation_invalid")).toBe(
      true,
    );

    const [targetChunk] = await db
      .select({ report: schema.importChunkTable.report })
      .from(schema.importChunkTable)
      .where(
        and(
          eq(schema.importChunkTable.importRunId, w.run.id),
          eq(schema.importChunkTable.chunkId, "many-targets-arrive"),
        ),
      )
      .limit(1);
    const reportLosses = (
      targetChunk?.report as
        | { losses?: Array<{ sourceId: string }> }
        | undefined
    )?.losses;
    expect(reportLosses).toHaveLength(1000);
    expect(new Set(reportLosses?.map((loss) => loss.sourceId)).size).toBe(25);

    const finished = await finishRun(w);
    expect(finished.state).toBe("completed");
    const finishAudits = await db
      .select({ after: schema.auditLogTable.after })
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, w.run.id));
    const completedAudit = finishAudits.find(
      (entry) =>
        (entry.after as { operation?: string } | null)?.operation ===
        "completed",
    );
    expect(completedAudit?.after).toMatchObject({
      operation: "completed",
      lossCounts: { relation_invalid: sourceCount },
    });
  });

  async function obtainPendingActionStepUpToken(
    w: Pick<RunWorld, "app" | "user">,
    pendingActionId: string,
  ) {
    await seedMockedSessionForStepUp(w.user.id, "p4-test-password");
    const [user] = await db
      .select()
      .from(schema.userTable)
      .where(eq(schema.userTable.id, w.user.id));
    mockAuthenticatedSession({ ...(user as object), role: "admin" } as never);
    const send = (path: string, body: unknown) => {
      const req = withConfiguredAgentAuthority(path, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
      return w.app.request(req.input, req.init);
    };
    const challenge = await send("/api/me/step-up/challenges", {
      kind: "pending_action",
      pendingActionId,
    });
    expect(challenge.status, await challenge.clone().text()).toBe(200);
    const issued = (await challenge.json()) as {
      challengeId: string;
      nonce: string;
    };
    const proof = await send("/api/me/step-up", {
      kind: "pending_action",
      pendingActionId,
      challengeId: issued.challengeId,
      nonce: issued.nonce,
      method: "password",
      password: "p4-test-password",
    });
    expect(proof.status, await proof.clone().text()).toBe(200);
    return ((await proof.json()) as { token: string }).token;
  }

  function approveRecordsPendingAction(
    app: App,
    pendingActionId: string,
    token: string,
    typedCount: string,
  ) {
    const req = withConfiguredAgentAuthority(
      `/api/me/pending-actions/${pendingActionId}/approve`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders,
          "x-taskdesk-step-up-token": token,
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({ typedCount }),
      },
    );
    return app.request(req.input, req.init);
  }

  it("records approval acquires the hierarchy lock before project FOR SHARE and step-up audit", async () => {
    const w = await runFixture();
    const largeRecords = Array.from({ length: 51 }, (_, index) =>
      importRecord(w.type.id, `approved-lock-${index + 1}`),
    );
    const requested = await commitRecords(
      w,
      "approved-lock-chunk",
      largeRecords,
    );
    expect(requested.kind).toBe("pending_approval");
    const pendingActionId = (
      requested as unknown as { pendingActionId: string }
    ).pendingActionId;
    expect(pendingActionId).toBeTruthy();

    const stepUpToken = await obtainPendingActionStepUpToken(
      w,
      pendingActionId,
    );
    const locker = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    const probe = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    await locker.connect();
    await probe.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
        w.project.id,
      ]);

      const approvePromise = approveRecordsPendingAction(
        w.app,
        pendingActionId,
        stepUpToken,
        "51",
      );

      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await probe.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND NOT granted",
          [WORK_ITEM_HIERARCHY_LOCK_NAMESPACE],
        );
        if ((result.rows[0]?.n ?? 0) >= 1) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);

      // Must succeed NOWAIT: approval cannot hold project FOR SHARE before HIER.
      const lockedProject = await locker.query<{ id: string }>(
        "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
        [w.project.id],
      );
      expect(lockedProject.rows).toEqual([{ id: w.project.id }]);

      // Must acquire cleanly: step-up audit cannot lock the audit chain before HIER.
      const auditLock = await locker.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock($1) AS acquired",
        [AUDIT_CHAIN_LOCK_KEY],
      );
      expect(auditLock.rows[0]?.acquired).toBe(true);

      await locker.query("COMMIT");
      const approved = await approvePromise;
      expect(approved.status, await approved.clone().text()).toBe(200);
      expect(await approved.json()).toMatchObject({ state: "executed" });
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
      await probe.end();
    }

    const items = await db
      .select({ id: schema.workItemTable.id })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, w.project.id));
    expect(items).toHaveLength(51);
  });

  it("records approval defers auth.step_up_consumed until after project FOR UPDATE and runs concurrently with native archive", async () => {
    const w = await runFixture();
    const largeRecords = Array.from({ length: 51 }, (_, index) =>
      importRecord(w.type.id, `archive-lock-${index + 1}`),
    );
    const requested = await commitRecords(
      w,
      "archive-lock-chunk",
      largeRecords,
    );
    expect(requested.kind).toBe("pending_approval");
    const pendingActionId = (
      requested as unknown as { pendingActionId: string }
    ).pendingActionId;
    const stepUpToken = await obtainPendingActionStepUpToken(
      w,
      pendingActionId,
    );

    const locker = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    const probe = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    await locker.connect();
    await probe.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM project WHERE id = $1 FOR SHARE", [
        w.project.id,
      ]);

      const approvePromise = approveRecordsPendingAction(
        w.app,
        pendingActionId,
        stepUpToken,
        "51",
      );

      let waitingOnProjectUpgrade = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await probe.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype IN ('transactionid', 'tuple') AND NOT granted AND pid <> pg_backend_pid()",
        );
        if ((result.rows[0]?.n ?? 0) >= 1) {
          waitingOnProjectUpgrade = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waitingOnProjectUpgrade).toBe(true);

      // Must acquire cleanly: auth.step_up_consumed cannot lock AUDIT_CHAIN_LOCK_KEY before
      // prepareWorkItemCreation finishes upgrading project to FOR UPDATE.
      const auditLock = await locker.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock($1) AS acquired",
        [AUDIT_CHAIN_LOCK_KEY],
      );
      expect(auditLock.rows[0]?.acquired).toBe(true);

      await locker.query("COMMIT");
      const approved = await approvePromise;
      expect(approved.status, await approved.clone().text()).toBe(200);
      expect(await approved.json()).toMatchObject({ state: "executed" });
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
      await probe.end();
    }

    const firstStepUpAudits = await db
      .select({ action: schema.auditLogTable.action })
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.entityId, pendingActionId),
          eq(schema.auditLogTable.action, "auth.step_up_consumed"),
        ),
      );
    expect(firstStepUpAudits).toHaveLength(1);

    // Concurrent native archive of a live item in the same project + step-up records approval.
    mockAuthenticatedSession(w.user);
    const createdLive = await createItem(w.app, w.project.id, w.type.id, {
      title: "Archive overlap target",
    });
    expect(createdLive.status, await createdLive.clone().text()).toBeLessThan(
      300,
    );
    const liveItem = (await createdLive.json()) as { id: string; key: string };

    const overlapRecords = Array.from({ length: 51 }, (_, index) =>
      importRecord(w.type.id, `archive-overlap-${index + 1}`),
    );
    const overlapRequested = await commitRecords(
      w,
      "archive-overlap-chunk",
      overlapRecords,
    );
    expect(overlapRequested.kind).toBe("pending_approval");
    const overlapPendingId = (
      overlapRequested as unknown as { pendingActionId: string }
    ).pendingActionId;
    const overlapToken = await obtainPendingActionStepUpToken(
      w,
      overlapPendingId,
    );

    const [approvedOverlap] = await Promise.all([
      approveRecordsPendingAction(w.app, overlapPendingId, overlapToken, "51"),
      archiveWorkItem(liveItem.key, w.workspace.id, w.user.id, "person"),
    ]);
    expect(approvedOverlap.status, await approvedOverlap.clone().text()).toBe(
      200,
    );
    expect(await approvedOverlap.json()).toMatchObject({ state: "executed" });
    const [archivedRow] = await db
      .select({ archivedAt: schema.workItemTable.archivedAt })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, liveItem.id))
      .limit(1);
    expect(archivedRow?.archivedAt).not.toBeNull();
    const overlapStepUpAudits = await db
      .select({ action: schema.auditLogTable.action })
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.entityId, overlapPendingId),
          eq(schema.auditLogTable.action, "auth.step_up_consumed"),
        ),
      );
    expect(overlapStepUpAudits).toHaveLength(1);
  });

  it("engine locks apikey before hierarchy and runs concurrently with records approval on the same key and project", async () => {
    const w = await runFixture();
    setImportEngineAutoStart(false);
    registerFake(50);

    const prepareEngineRun = async (fixtureId: string) => {
      setFakeFixture(fixtureId, {
        records: makeRecords(w.type.key, 3, { prefix: fixtureId }),
      });
      const started = await startRun(
        w.app,
        { key: w.key.key, workspace: w.workspace, project: w.project },
        fixtureId,
      );
      await confirmAll(
        w.app,
        w.key.key,
        started.run.id,
        started.mapping.mappingVersion,
      );
      const dry = await dryRunAndExecuteBody(w.app, w.key.key, started.run.id);
      await engineCall(
        w.app,
        w.key.key,
        `/api/imports/${started.run.id}/execute`,
        enginePost(dry.body),
        202,
      );
      return started.run;
    };

    const engineRun1 = await prepareEngineRun("eng-lock-1");
    const locker = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    const probe = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    await locker.connect();
    await probe.connect();
    const stagesSeen: Array<"chunk" | "finalize"> = [];
    const stageChecks: Array<{
      stage: "chunk" | "finalize";
      waitingOnKey: boolean;
      hierarchyAcquired: boolean;
    }> = [];
    const activeProbes: Promise<void>[] = [];
    try {
      const engineOutcome1 = await runImportRun(engineRun1.id, {
        beforeWriteTx: async (stage) => {
          const previous = activeProbes.at(-1);
          if (previous) await previous;
          stagesSeen.push(stage);
          await locker.query("BEGIN");
          await locker.query("SELECT id FROM apikey WHERE id = $1 FOR UPDATE", [
            w.key.id,
          ]);
          activeProbes.push(
            (async () => {
              let waitingOnKey = false;
              for (let attempt = 0; attempt < 100; attempt += 1) {
                const result = await probe.query<{ n: number }>(
                  "SELECT count(*)::int AS n FROM pg_locks WHERE locktype IN ('transactionid', 'tuple') AND NOT granted AND pid <> pg_backend_pid()",
                );
                if ((result.rows[0]?.n ?? 0) >= 1) {
                  waitingOnKey = true;
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, 25));
              }
              // Must acquire cleanly: both chunk and finalize write transactions must check apikey
              // before acquiring WORK_ITEM_HIERARCHY_LOCK_NAMESPACE.
              const hierarchyLock = await locker.query<{ acquired: boolean }>(
                "SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS acquired",
                [WORK_ITEM_HIERARCHY_LOCK_NAMESPACE, w.project.id],
              );
              stageChecks.push({
                stage,
                waitingOnKey,
                hierarchyAcquired: hierarchyLock.rows[0]?.acquired === true,
              });
              await locker.query("COMMIT");
            })(),
          );
        },
      });
      await Promise.all(activeProbes);
      expect(engineOutcome1).toMatchObject({ status: "completed" });
      expect(stagesSeen).toEqual(["chunk", "finalize"]);
      expect(stageChecks).toEqual([
        { stage: "chunk", waitingOnKey: true, hierarchyAcquired: true },
        { stage: "finalize", waitingOnKey: true, hierarchyAcquired: true },
      ]);
    } finally {
      await Promise.allSettled(activeProbes);
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
      await probe.end();
    }

    // Concurrent records approval + engine execution on the same MCP key and project.
    const largeRecords = Array.from({ length: 51 }, (_, index) =>
      importRecord(w.type.id, `concurrent-approved-${index + 1}`),
    );
    const requested = await commitRecords(
      w,
      "concurrent-approved-chunk",
      largeRecords,
    );
    expect(requested.kind).toBe("pending_approval");
    const pendingActionId = (
      requested as unknown as { pendingActionId: string }
    ).pendingActionId;
    const engineRun2 = await prepareEngineRun("eng-lock-2");
    const stepUpToken = await obtainPendingActionStepUpToken(
      w,
      pendingActionId,
    );

    const [approved, engineOutcome] = await Promise.all([
      approveRecordsPendingAction(w.app, pendingActionId, stepUpToken, "51"),
      runImportRun(engineRun2.id),
    ]);
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect(await approved.json()).toMatchObject({ state: "executed" });
    expect(engineOutcome).toMatchObject({ status: "completed" });
  });
  /** `locker` holds barriers in an open transaction; `probe` observes in autocommit. */
  async function withBarrier(
    run: (locker: Client, probe: Client) => Promise<void>,
  ) {
    const connectionString = process.env.TASKDESK_DATABASE_URL;
    const locker = new Client({ connectionString });
    const probe = new Client({ connectionString });
    await locker.connect();
    await probe.connect();
    try {
      await locker.query("BEGIN");
      await run(locker, probe);
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
      await probe.end();
    }
  }

  async function waitForLockWaiters(
    locker: Client,
    probe: Client,
    count: number,
  ) {
    const holder = await locker.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    await expect
      .poll(
        async () =>
          (
            await probe.query<{ n: number }>(
              "WITH RECURSIVE blocked(pid) AS (SELECT $1::int UNION SELECT activity.pid FROM pg_stat_activity activity JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))) SELECT (count(*) - 1)::int AS n FROM blocked",
              [holder.rows[0]?.pid],
            )
          ).rows[0]?.n,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(count);
  }

  async function auditChainIsFree(probe: Client) {
    const result = await probe.query<{ free: boolean }>(
      "SELECT pg_try_advisory_xact_lock($1) AS free",
      [AUDIT_CHAIN_LOCK_KEY],
    );
    return result.rows[0]?.free;
  }

  async function previewChunk(w: RunWorld, chunkId: string, rows: unknown[]) {
    const before = await currentRun(w);
    const preview = await apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/dry-run`,
      post({ chunkId, expectedVersion: before.version, records: rows }),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    const json = (await preview.json()) as {
      previewDigest: string;
      runVersion: number;
      rows: Array<{ outcome: string }>;
    };
    return {
      outcomes: json.rows.map((row) => row.outcome),
      commit: async () =>
        apiKeyRequest(
          w.app,
          w.key.key,
          `/api/imports/${w.run.id}/records`,
          post({
            chunkId,
            expectedVersion: json.runVersion,
            previewDigest: json.previewDigest,
            records: rows,
          }),
        ),
    };
  }

  async function seedItems(w: RunWorld, sourceIds: string[]) {
    const committed = await commitRecords(
      w,
      `seed-${sourceIds.join("-")}`,
      sourceIds.map((sourceId) => importRecord(w.type.id, sourceId)),
    );
    return sourceIds.map((_, index) => {
      const row = committed.rows?.[index];
      if (!row?.targetId || !row.key) throw new Error("seed row missing");
      return { id: row.targetId, key: row.key };
    });
  }

  async function itemRow(id: string) {
    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, id));
    return requireRow([row], "work item");
  }

  it("#1529: a linked update racing native archive on the same item does not deadlock", async () => {
    const w = await runFixture();
    const [x] = await seedItems(w, ["race-x"]);
    if (!x) throw new Error("seed missing");
    const { commit } = await previewChunk(w, "race-update", [
      importRecord(w.type.id, "race-x", {}, "Updated by import"),
    ]);

    await withBarrier(async (locker, probe) => {
      // Stops the import after it holds the project exclusively, before it locks the item.
      await locker.query(
        "SELECT id FROM work_item_type WHERE id = $1 FOR UPDATE",
        [w.type.id],
      );
      const committing = commit();
      await waitForLockWaiters(locker, probe, 1);
      const archiving = archiveWorkItem(
        x.key,
        w.workspace.id,
        w.user.id,
        "person",
      );
      await waitForLockWaiters(locker, probe, 2);
      await locker.query("COMMIT");
      const [committed] = await Promise.all([committing, archiving]);
      expect(committed.status, await committed.clone().text()).toBe(200);
    });

    const item = await itemRow(x.id);
    expect(item.title).toBe("Updated by import");
    expect(item.archivedAt).not.toBeNull();
  });

  /** Commits `chunk` while archiving `archived`, with the import paused at `linkedId`'s link row. */
  async function commitAgainstArchive(
    w: RunWorld,
    commit: () => Promise<Response>,
    linkedId: string,
    archived: { key: string },
  ) {
    await withBarrier(async (locker, probe) => {
      await locker.query(
        "SELECT id FROM import_record_link WHERE source_id = $1 FOR UPDATE",
        [linkedId],
      );
      const committing = commit();
      await waitForLockWaiters(locker, probe, 1);
      expect(await auditChainIsFree(probe)).toBe(true);
      const archiving = archiveWorkItem(
        archived.key,
        w.workspace.id,
        w.user.id,
        "person",
      );
      await waitForLockWaiters(locker, probe, 2);
      await locker.query("COMMIT");
      const [committed] = await Promise.all([committing, archiving]);
      expect(committed.status, await committed.clone().text()).toBe(200);
    });
  }

  it("#1529: a chunk that skips before it updates does not deadlock archive of the skipped item", async () => {
    const w = await runFixture();
    const [x, y] = await seedItems(w, ["mix-x", "mix-y"]);
    if (!x || !y) throw new Error("seed missing");
    // The relation makes the skipped record share-lock item X before any project upgrade.
    const { commit, outcomes } = await previewChunk(w, "mix-chunk", [
      importRecord(w.type.id, "mix-x", {
        relations: [
          {
            type: "relates",
            target: { sourceType: "issue", sourceId: "mix-y" },
          },
        ],
      }),
      importRecord(w.type.id, "mix-y", {}, "Y updated"),
    ]);
    expect(outcomes).toEqual(["skip", "update"]);

    await commitAgainstArchive(w, commit, "mix-y", x);

    expect((await itemRow(x.id)).archivedAt).not.toBeNull();
    expect((await itemRow(y.id)).title).toBe("Y updated");
  });

  it("#1529: per-record audits run after the last row lock of the chunk", async () => {
    const w = await runFixture();
    const [y] = await seedItems(w, ["audit-y"]);
    if (!y) throw new Error("seed missing");
    const [person] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, w.user.id));
    const created = importRecord(w.type.id, "audit-z");
    const { commit, outcomes } = await previewChunk(w, "audit-chunk", [
      { ...created, item: { ...created.item, assigneeId: person?.id } },
      importRecord(w.type.id, "audit-y", {}, "Y updated"),
    ]);
    expect(outcomes).toEqual(["create", "update"]);

    await commitAgainstArchive(w, commit, "audit-y", y);

    const audits = await db
      .select({
        action: schema.auditLogTable.action,
        entityId: schema.auditLogTable.entityId,
      })
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.projectId, w.project.id))
      .orderBy(schema.auditLogTable.seq);
    const actions = audits.map((entry) => entry.action);
    expect(actions.filter((a) => a === "work_item.assigned")).toHaveLength(1);
    // The import's update, then the archive that waited for it.
    expect(audits.filter((entry) => entry.entityId === y.id)).toHaveLength(2);
    expect(actions.indexOf("work_item.assigned")).toBeLessThan(
      actions.lastIndexOf("import.run"),
    );
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  const linkEntries = (targetId: string, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      sourceType: "link",
      sourceId: `link-${index + 1}`,
      targetType: "work_item" as const,
      targetId,
    }));

  const requestLinks = (w: RunWorld, links: ReturnType<typeof linkEntries>) =>
    apiKeyRequest(
      w.app,
      w.key.key,
      `/api/imports/${w.run.id}/links`,
      post({ links }),
    );

  /**
   * Holds the hierarchy lock until `start` waits for it, then probes the locks native delete/move
   * take next (project, item, audit chain): the waiting import must hold none of them.
   */
  async function probeNativeDeleteLocksWhileImportWaits(
    w: RunWorld,
    itemId: string,
    start: () => Promise<Response>,
  ) {
    let response: Response | undefined;
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
        w.project.id,
      ]);
      const pending = start();
      await waitForLockWaiters(locker, probe, 1);
      await locker.query(
        "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
        [w.project.id],
      );
      await locker.query(
        "SELECT id FROM work_item WHERE id = $1 FOR UPDATE NOWAIT",
        [itemId],
      );
      expect(await auditChainIsFree(probe)).toBe(true);
      await locker.query("COMMIT");
      response = await pending;
    });
    if (!response) throw new Error("no response");
    return response;
  }

  it("#1529: link writes and step-up link approval take the hierarchy lock before item and audit locks", async () => {
    const w = await runFixture();
    const [x] = await seedItems(w, ["linked-x"]);
    if (!x) throw new Error("seed missing");

    const direct = await probeNativeDeleteLocksWhileImportWaits(w, x.id, () =>
      Promise.resolve(
        requestLinks(w, [
          {
            sourceType: "link",
            sourceId: "direct-1",
            targetType: "work_item",
            targetId: x.id,
          },
        ]),
      ),
    );
    expect(direct.status, await direct.clone().text()).toBe(200);

    const requested = await requestLinks(w, linkEntries(x.id, 51));
    expect(requested.status, await requested.clone().text()).toBe(202);
    const { pendingActionId } = (await requested.json()) as {
      pendingActionId: string;
    };
    const token = await obtainPendingActionStepUpToken(w, pendingActionId);
    const approved = await probeNativeDeleteLocksWhileImportWaits(w, x.id, () =>
      Promise.resolve(
        approveRecordsPendingAction(w.app, pendingActionId, token, "51"),
      ),
    );
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect(await approved.json()).toMatchObject({ state: "executed" });
  });

  it("#1529: a >50 link request takes the lifecycle lock before the API key lock", async () => {
    const w = await runFixture();
    const [x] = await seedItems(w, ["revoke-x"]);
    if (!x) throw new Error("seed missing");

    await withBarrier(async (locker, probe) => {
      // Revocation order: lifecycle, then the key FOR UPDATE.
      await locker.query(
        "SELECT pg_advisory_xact_lock(hashtext('taskdesk:pending-action-lifecycle'), hashtext('global'))",
      );
      const requesting = Promise.resolve(
        requestLinks(w, linkEntries(x.id, 51)),
      );
      await waitForLockWaiters(locker, probe, 1);
      await locker.query(
        "SELECT id FROM apikey WHERE id = $1 FOR UPDATE NOWAIT",
        [w.key.id],
      );
      await locker.query("COMMIT");
      const requested = await requesting;
      expect(requested.status, await requested.clone().text()).toBe(202);
    });
  });

  const createByKey = (w: RunWorld) =>
    createWorkItem({
      workspaceId: w.workspace.id,
      projectId: w.project.id,
      typeId: w.type.id,
      title: "Created by API key",
      actorId: w.user.id,
      actorType: "api_key",
      authorization: { userId: w.user.id, apiKey: { id: w.key.id } },
    });

  it("#1529: a later labeled record waits for the label family before the project", async () => {
    const w = await runFixture();
    const run = await currentRun(w);
    const first = importRecord(w.type.id, "mixed-first");
    const second = importRecord(w.type.id, "mixed-labeled");
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        4007,
        `${w.workspace.id}:`,
      ]);
      const preview = apiKeyRequest(
        w.app,
        w.key.key,
        `/api/imports/${w.run.id}/dry-run`,
        post({
          chunkId: "mixed-labels",
          expectedVersion: run.version,
          records: [
            first,
            { ...second, item: { ...second.item, labelIds: [] } },
          ],
        }),
      );
      await waitForLockWaiters(locker, probe, 1);
      await locker.query(
        "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
        [w.project.id],
      );
      await locker.query("COMMIT");
      const response = await preview;
      expect(response.status, await response.clone().text()).toBe(200);
    });
  });

  it("#1529: labeled import and native labeled creation finish together", async () => {
    const w = await runFixture();
    const record = importRecord(w.type.id, "labeled-race");
    const { commit } = await previewChunk(w, "labeled-race", [
      { ...record, item: { ...record.item, labelIds: [] } },
    ]);
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM project WHERE id = $1 FOR UPDATE", [
        w.project.id,
      ]);
      const importing = commit();
      await waitForLockWaiters(locker, probe, 1);
      const creating = createWorkItem({
        workspaceId: w.workspace.id,
        projectId: w.project.id,
        typeId: w.type.id,
        title: "Labeled native",
        labelIds: [],
        actorId: w.user.id,
        actorType: "api_key",
        authorization: { userId: w.user.id, apiKey: { id: w.key.id } },
      });
      await waitForLockWaiters(locker, probe, 2);
      await locker.query("COMMIT");
      const [response, created] = await Promise.all([importing, creating]);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(created.projectId).toBe(w.project.id);
    });
  });

  it("#1529: native creation waits for workspace before locking its API key", async () => {
    const w = await runFixture();
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM workspace WHERE id = $1 FOR UPDATE", [
        w.workspace.id,
      ]);
      const creating = createByKey(w);
      await waitForLockWaiters(locker, probe, 1);
      await locker.query(
        "SELECT id FROM apikey WHERE id = $1 FOR UPDATE NOWAIT",
        [w.key.id],
      );
      await locker.query("COMMIT");
      await expect(creating).resolves.toMatchObject({
        projectId: w.project.id,
      });
    });
  });

  it("#1529: API-key work-item creation locks the key before the project", async () => {
    const w = await runFixture();
    await withBarrier(async (locker, probe) => {
      // Account revocation and approvals hold the key first and lock the project later.
      await locker.query("SELECT id FROM apikey WHERE id = $1 FOR UPDATE", [
        w.key.id,
      ]);
      const creating = createByKey(w);
      await waitForLockWaiters(locker, probe, 1);
      await locker.query(
        "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
        [w.project.id],
      );
      await locker.query("COMMIT");
      await expect(creating).resolves.toMatchObject({
        projectId: w.project.id,
      });
    });
  });

  it("#1529: API-key creation completes while an import approval holding the same key is in flight", async () => {
    const w = await runFixture();
    const requested = await commitRecords(
      w,
      "key-race-chunk",
      Array.from({ length: 51 }, (_, index) =>
        importRecord(w.type.id, `key-race-${index + 1}`),
      ),
    );
    const { pendingActionId } = requested as unknown as {
      pendingActionId: string;
    };
    const token = await obtainPendingActionStepUpToken(w, pendingActionId);

    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
        w.project.id,
      ]);
      const approving = Promise.resolve(
        approveRecordsPendingAction(w.app, pendingActionId, token, "51"),
      );
      await waitForLockWaiters(locker, probe, 1);
      await expect(createByKey(w)).resolves.toMatchObject({
        projectId: w.project.id,
      });
      await locker.query("COMMIT");
      const approved = await approving;
      expect(approved.status, await approved.clone().text()).toBe(200);
    });
  }, 20_000);

  it("#1529: an API-key deletion request racing creation with the same key does not deadlock", async () => {
    const w = await runFixture();
    const [x] = await seedItems(w, ["delete-request-x"]);
    if (!x) throw new Error("seed missing");
    const [person] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, w.user.id));
    const key = await createPersonalApiKey(
      { userId: w.user.id },
      {
        name: "delete request key",
        capabilities: [
          "work_item:create",
          "work_item:read",
          "work_item:delete",
        ],
        isMcp: true,
      },
    );

    await withBarrier(async (locker, probe) => {
      // Stops creation after it share-locked the key, before it locks the project.
      await locker.query("SELECT id FROM project WHERE id = $1 FOR UPDATE", [
        w.project.id,
      ]);
      const creating = createByKey({ ...w, key });
      await waitForLockWaiters(locker, probe, 1);
      const requesting = createPendingAction({
        requesterPersonId: requireRow([person], "person").id,
        credentialType: "api_key",
        credentialId: key.id,
        origin: "mcp",
        action: "delete",
        routeKey: "DELETE /api/work-items/{key}",
        targetType: "work_item",
        targetIds: [x.key],
        workspaceId: w.workspace.id,
        actorId: w.user.id,
        actorType: "api_key",
      });
      await waitForLockWaiters(locker, probe, 2);
      await locker.query("COMMIT");
      const request = await requesting;
      expect(request.pendingActionId).toBeTruthy();
      await expect(creating).resolves.toMatchObject({
        projectId: w.project.id,
      });
    });
  }, 20_000);
  it("#1529: PATCH racing a linked import update on the same item conflicts cleanly", async () => {
    const w = await runFixture();
    const [x] = await seedItems(w, ["patch-x"]);
    if (!x) throw new Error("seed missing");
    const { version } = await itemRow(x.id);
    const { commit } = await previewChunk(w, "patch-chunk", [
      importRecord(w.type.id, "patch-x", {}, "Updated by import"),
    ]);

    await withBarrier(async (locker, probe) => {
      // Stops the import after it holds the project exclusively, before it locks the item.
      await locker.query(
        "SELECT id FROM work_item_type WHERE id = $1 FOR UPDATE",
        [w.type.id],
      );
      const committing = commit();
      await waitForLockWaiters(locker, probe, 1);
      const patching = patchTitle(w, x.key, version);
      await waitForLockWaiters(locker, probe, 2);
      await locker.query("COMMIT");
      const [committed, patched] = await Promise.all([committing, patching]);
      expect(committed.status, await committed.clone().text()).toBe(200);
      expect(patched.status, await patched.clone().text()).toBe(409);
      expect(await patched.json()).toMatchObject({
        assertedVersion: version,
        currentVersion: version + 1,
      });
    });

    expect((await itemRow(x.id)).title).toBe("Updated by import");
  });

  const patchTitle = (w: RunWorld, key: string, version: number) =>
    Promise.resolve(
      apiKeyRequest(w.app, w.key.key, `/api/work-items/${key}`, {
        method: "PATCH",
        headers: { ...jsonHeaders, "if-match": `"${version}"` },
        body: JSON.stringify({ title: "Patched natively" }),
      }),
    );

  it("#1529: a skipped record's relation in a writing chunk does not deadlock PATCH of the related item", async () => {
    const w = await runFixture();
    const [x, y, z] = await seedItems(w, ["skip-x", "skip-y", "skip-z"]);
    if (!x || !y || !z) throw new Error("seed missing");
    const { version } = await itemRow(y.id);
    const { commit, outcomes } = await previewChunk(w, "skip-relation-chunk", [
      importRecord(w.type.id, "skip-x", {
        relations: [
          {
            type: "relates",
            target: { sourceType: "issue", sourceId: "skip-y" },
          },
        ],
      }),
      // Another row writes, so the chunk takes the project's exclusive lock first.
      importRecord(w.type.id, "skip-z", {}, "Z updated"),
    ]);
    expect(outcomes).toEqual(["skip", "update"]);

    await withBarrier(async (locker, probe) => {
      await locker.query(
        "SELECT id FROM import_record_link WHERE source_id = 'skip-x' FOR UPDATE",
      );
      const committing = commit();
      await waitForLockWaiters(locker, probe, 1);
      const patching = patchTitle(w, y.key, version);
      await waitForLockWaiters(locker, probe, 2);
      await locker.query("COMMIT");
      const [committed, patched] = await Promise.all([committing, patching]);
      expect(committed.status, await committed.clone().text()).toBe(200);
      expect(patched.status, await patched.clone().text()).toBe(200);
    });

    expect(await db.select().from(schema.workItemRelationTable)).toHaveLength(
      1,
    );
    expect((await itemRow(y.id)).title).toBe("Patched natively");
  });

  const commentBody = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }],
  };

  /** Items `x` (child of `y`, related to it, with a comment and a file) for the lock-order guard. */
  async function lockOrderFixture() {
    const w = await runFixture();
    const [x, y] = await seedItems(w, ["order-x", "order-y"]);
    if (!x || !y) throw new Error("seed missing");
    const ws = w.workspace.id;
    await setWorkItemParent(x.key, ws, y.key, w.user.id, "person");
    const relation = await createWorkItemRelation({
      key: x.key,
      targetKey: y.key,
      type: "relates",
      workspaceId: ws,
      actorId: w.user.id,
      actorType: "person",
      authorize: async () => {},
    });
    const comment = await createComment(x.id, ws, w.user.id, "person", {
      body: commentBody,
      visibility: "internal",
    });
    const attachment = requireRow(
      await db
        .insert(schema.attachmentTable)
        .values({
          workspaceId: ws,
          workItemId: x.id,
          objectKey: "lock-order/file.txt",
          filename: "file.txt",
          mimeType: "text/plain",
          size: 1,
          state: "ready",
        })
        .returning(),
      "attachment",
    );
    const identity = await resolveIdentity({
      userId: w.user.id,
      credential: "session",
    });
    if (!identity) throw new Error("identity missing");
    // An assignee and a pinned SLA version, so the reminder and SLA writers reach their locks.
    const calendar = requireRow(
      await db
        .insert(schema.serviceCalendarTable)
        .values({
          workspaceId: ws,
          name: "Always",
          timezone: "UTC",
          windows: {},
          holidays: [],
        })
        .returning(),
      "calendar",
    );
    const policy = requireRow(
      await db
        .insert(schema.slaPolicyTable)
        .values({ workspaceId: ws, name: "Lock order" })
        .returning(),
      "policy",
    );
    const slaVersion = requireRow(
      await db
        .insert(schema.slaPolicyVersionTable)
        .values({
          workspaceId: ws,
          policyId: policy.id,
          calendarId: calendar.id,
          number: 1,
          atRiskThresholdPct: 75,
        })
        .returning(),
      "sla version",
    );
    await db
      .update(schema.slaPolicyVersionTable)
      .set({ effectiveFrom: new Date(0) })
      .where(eq(schema.slaPolicyVersionTable.id, slaVersion.id));
    await db
      .update(schema.workItemTable)
      .set({
        assigneeId: identity.personId,
        dueDate: new Date("2030-01-01T00:00:00.000Z"),
        slaPolicyVersionId: slaVersion.id,
      })
      .where(eq(schema.workItemTable.id, x.id));
    const { project: target } = await createProjectFixture({ workspaceId: ws });
    return { w, ws, x, y, relation, comment, attachment, identity, target };
  }

  type LockOrder = Awaited<ReturnType<typeof lockOrderFixture>>;
  const writers: Array<[string, (f: LockOrder) => Promise<unknown>]> = [
    [
      "update",
      async (f) =>
        updateWorkItem(
          f.x.key,
          f.ws,
          (await itemRow(f.x.id)).version,
          f.w.user.id,
          "person",
          { title: "Native" },
        ),
    ],
    ["rank", (f) => rankWorkItem(f.x.key, f.ws, { beforeId: f.y.id })],
    [
      "create comment",
      (f) =>
        createComment(f.x.id, f.ws, f.w.user.id, "person", {
          body: commentBody,
          visibility: "internal",
        }),
    ],
    [
      "update comment",
      (f) => updateComment(f.comment.id, f.ws, f.w.user.id, commentBody),
    ],
    [
      "delete comment",
      (f) =>
        db.transaction((tx) =>
          deleteCommentInTransaction(tx, f.comment.id, f.ws, f.w.user.id),
        ),
    ],
    [
      "set parent",
      (f) => setWorkItemParent(f.x.key, f.ws, f.y.key, f.w.user.id, "person"),
    ],
    [
      "detach parent",
      (f) => detachWorkItemParent(f.x.key, f.ws, f.w.user.id, "person"),
    ],
    ["watch", (f) => watchWorkItem(f.x.key, f.ws, f.w.user.id)],
    [
      "bulk priority",
      async (f) => {
        const result = await bulkWorkItems(
          f.ws,
          f.w.user.id,
          "person",
          [f.x.key],
          { operation: "set_priority", priority: "high" },
          async () => "ok",
        );
        expect(result.succeeded).toEqual([f.x.key]);
      },
    ],
    [
      "delete",
      (f) =>
        db.transaction((tx) =>
          deleteWorkItemInTransaction(tx, f.x.key, f.ws, f.w.user.id, "person"),
        ),
    ],
    [
      // The target lacks a matching state, so the move is refused after it has taken its locks.
      "move",
      async (f) => {
        await expect(
          moveWorkItem({
            key: f.x.key,
            workspaceId: f.ws,
            authorisedSourceProjectId: f.w.project.id,
            target: {
              id: f.target.id,
              workspaceId: f.ws,
              organisationId: f.target.organisationId,
            },
            moveChildren: false,
            assertedVersion: (await itemRow(f.x.id)).version,
            actorId: f.w.user.id,
            actorType: "person",
          }),
        ).rejects.toMatchObject({ status: 422 });
      },
    ],
    [
      "relation create",
      (f) =>
        createWorkItemRelation({
          key: f.y.key,
          targetKey: f.x.key,
          type: "blocks",
          workspaceId: f.ws,
          actorId: f.w.user.id,
          actorType: "person",
          authorize: async () => {},
        }),
    ],
    [
      "relation delete",
      (f) =>
        db.transaction((tx) =>
          deleteWorkItemRelationInTransaction(tx, {
            relationId: f.relation.id,
            key: f.x.key,
            workspaceId: f.ws,
            actorId: f.w.user.id,
            actorType: "person",
            authorize: async () => {},
          }),
        ),
    ],
    [
      "work-item deletion target",
      (f) => db.transaction((tx) => loadWorkItemDeletionTarget(tx, f.x.key)),
    ],
    [
      "comment deletion target",
      (f) =>
        db.transaction((tx) => loadCommentDeletionTarget(tx, f.comment.id)),
    ],
    [
      "attachment deletion target",
      (f) =>
        db.transaction((tx) =>
          loadAttachmentDeletionTarget(tx, f.attachment.id),
        ),
    ],
    [
      "relation deletion target",
      (f) =>
        db.transaction((tx) => loadRelationDeletionTarget(tx, f.relation.id)),
    ],
    [
      "attachment restore",
      (f) =>
        db.transaction((tx) =>
          lockAttachmentRestoreParent(tx, { attachmentId: f.attachment.id }),
        ),
    ],
    [
      "time entry target",
      (f) =>
        db.transaction((tx) =>
          loadWorkItemTarget(tx, f.identity, f.ws, f.x.id, true),
        ),
    ],
    ["sla scan", (f) => scanWorkItemSla(f.x.id)],
    [
      "due reminder",
      async (f) => {
        const row = await itemRow(f.x.id);
        await processWorkItemReminder(
          {
            id: row.id,
            key: row.key,
            title: row.title,
            assigneeId: row.assigneeId,
            userId: f.w.user.id,
            dueDate: row.dueDate,
            projectId: row.projectId,
            leadTimeMinutes: null,
          },
          "configured_before",
          new Date(),
        );
      },
    ],
    [
      "position rebalance",
      async (f) => {
        const row = await itemRow(f.x.id);
        await rebalancePositionPartition({
          workspaceId: f.ws,
          projectId: row.projectId,
          stateId: row.stateId,
        });
      },
    ],
  ];

  // The shared rule behind #1529: a path that locks a work item takes its project lock first.
  it.each(writers)(
    "#1529: %s holds no item lock while it waits for the project",
    async (_name, write) => {
      const f = await lockOrderFixture();
      await holdsNoItemLockWhileWaiting(f.w.project.id, [f.w.project.id], () =>
        write(f),
      );
    },
    20_000,
  );

  /** The shared #1529 rule: a writer that waits for a held project holds no item lock. */
  async function holdsNoItemLockWhileWaiting(
    heldProjectId: string,
    itemProjectIds: string[],
    write: () => Promise<unknown>,
  ) {
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM project WHERE id = $1 FOR UPDATE", [
        heldProjectId,
      ]);
      const writing = write();
      writing.catch(() => {});
      await waitForLockWaiters(locker, probe, 1);
      await locker.query(
        "SELECT id FROM work_item WHERE project_id = ANY($1) FOR UPDATE NOWAIT",
        [itemProjectIds],
      );
      await locker.query("COMMIT");
      await writing;
    });
  }

  it("#1529: two-project bulk deletion holds no item lock while it waits for a later target's project", async () => {
    const w = await runFixture();
    const other = await addCompatibleProject(w);
    mockAuthenticatedSession(w.user);
    const projectIds = [w.project.id, other.id];
    const targets: Array<{ key: string; projectId: string }> = [];
    for (const projectId of projectIds) {
      const created = await createItem(w.app, projectId, w.type.id);
      expect(created.status, await created.clone().text()).toBe(200);
      const { key } = (await created.json()) as { key: string };
      targets.push({ key, projectId });
    }
    // Targets load in key order: hold the project of the last one.
    targets.sort((a, b) => (a.key < b.key ? -1 : 1));
    await seedMockedSessionForStepUp(w.user.id);
    const person = await personOf(w.user.id);

    await holdsNoItemLockWhileWaiting(
      requireRow(targets.slice(1), "later target").projectId,
      projectIds,
      () =>
        createPendingAction({
          requesterPersonId: person.id,
          credentialType: "session",
          credentialId: `session-${w.user.id}`,
          origin: "web",
          action: "bulk_delete",
          routeKey: BULK_WORK_ITEM_DELETION_ROUTE,
          targetType: "work_item",
          targetIds: targets.map((target) => target.key),
          workspaceId: w.workspace.id,
          actorId: w.user.id,
          actorType: "person",
        }),
    );
  }, 20_000);

  // Not a `writers` row: that fixture publishes an SLA version, which workspace deletion refuses.
  it("#1529: workspace deletion holds no item lock while it waits for the project", async () => {
    const w = await runFixture();
    const [x, y] = await seedItems(w, ["purge-x", "purge-y"]);
    if (!x || !y) throw new Error("seed missing");
    await setWorkItemParent(x.key, w.workspace.id, y.key, w.user.id, "person");
    await holdsNoItemLockWhileWaiting(w.project.id, [w.project.id], () =>
      db.transaction((tx) =>
        deleteWorkspaceRoleDependents(tx, [w.workspace.id]),
      ),
    );
  }, 20_000);

  async function portalFixture() {
    const tenant = await buildTenant("portal-lock-order");
    const customer = await addCustomer(tenant);
    await enableIntake(tenant);
    const target = requireRow(
      await db
        .update(schema.workItemTable)
        .set({
          requesterId: customer.person.id,
          customerVisibility: "organisation",
        })
        .where(eq(schema.workItemTable.key, tenant.key))
        .returning(),
      "portal target",
    );
    mockAuthenticatedSession(tenant.requester.user);
    const created = await createItem(
      tenant.app,
      tenant.project.id,
      tenant.type.id,
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const neighbor = (await created.json()) as { id: string };
    await db
      .update(schema.workItemTable)
      .set({ customerVisibility: "organisation", position: "2" })
      .where(eq(schema.workItemTable.id, neighbor.id));
    for (const workItemId of [target.id, neighbor.id])
      await createLinkedSubmission(tenant, {
        organisationId: customer.orgId,
        requesterId: customer.person.id,
        workItemId,
      });
    return { tenant, customer, target, neighbor };
  }

  it.each<
    [string, (f: Awaited<ReturnType<typeof portalFixture>>) => Promise<unknown>]
  >([
    [
      "portal rank",
      (f) =>
        rankPortalBacklog(f.customer.person.id, {
          key: f.target.key,
          beforeId: f.neighbor.id,
        }),
    ],
    [
      "portal reply",
      (f) =>
        replyToPortalRequest({
          userId: f.customer.user.id,
          personId: f.customer.person.id,
          workItemId: f.target.id,
          workspaceId: f.tenant.workspaceId,
          ref: f.target.key,
          body: "Any news?",
        }),
    ],
    [
      "accepted-submission reply",
      async (f) => {
        const [submission] = await db
          .select({ number: schema.submissionTable.number })
          .from(schema.submissionTable)
          .where(eq(schema.submissionTable.workItemId, f.target.id));
        const response = await portalRequest(
          f.tenant,
          f.customer,
          `/api/portal/submissions/SUB-${submission?.number}/messages`,
          { method: "POST", body: { body: "Any news?" } },
        );
        expect(response.status, await response.clone().text()).toBe(200);
      },
    ],
  ])(
    "#1529: %s holds no item lock while it waits for the project",
    async (_name, write) => {
      const f = await portalFixture();
      await holdsNoItemLockWhileWaiting(
        f.tenant.project.id,
        [f.tenant.project.id],
        () => write(f),
      );
    },
    20_000,
  );

  it("#1529: a moved and deleted accepted item returns 404 to its requester", async () => {
    const f = await portalFixture();
    const { project } = await createProjectFixture({
      workspaceId: f.tenant.workspaceId,
    });
    const [oldState] = await db
      .select()
      .from(schema.stateTable)
      .where(eq(schema.stateTable.id, f.target.stateId));
    if (!oldState) throw new Error("state missing");
    const [newState] = await db
      .insert(schema.stateTable)
      .values({
        projectId: project.id,
        stateTemplateId: oldState.stateTemplateId,
        isDefault: true,
      })
      .returning();
    if (!newState) throw new Error("new state missing");
    const [submission] = await db
      .select({ number: schema.submissionTable.number })
      .from(schema.submissionTable)
      .where(eq(schema.submissionTable.workItemId, f.target.id));
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM project WHERE id = $1 FOR UPDATE", [
        f.tenant.project.id,
      ]);
      const reply = portalRequest(
        f.tenant,
        f.customer,
        `/api/portal/submissions/SUB-${submission?.number}/messages`,
        {
          method: "POST",
          body: { body: "Any news?" },
        },
      );
      await waitForLockWaiters(locker, probe, 1);
      await locker.query(
        "UPDATE work_item SET project_id = $1, state_id = $2, deleted_at = now() WHERE id = $3",
        [project.id, newState.id, f.target.id],
      );
      await locker.query("COMMIT");
      const response = await reply;
      expect(response.status, await response.clone().text()).toBe(404);
    });
  }, 20_000);

  const personOf = async (userId: string) =>
    requireRow(
      await db
        .select({ id: schema.personTable.id })
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, userId)),
      "person",
    );

  function approvePending(
    app: App,
    pendingActionId: string,
    body: Record<string, unknown> = {},
    token?: string,
  ) {
    const req = withConfiguredAgentAuthority(
      `/api/me/pending-actions/${pendingActionId}/approve`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders,
          "Idempotency-Key": randomUUID(),
          ...(token ? { "x-taskdesk-step-up-token": token } : {}),
        },
        body: JSON.stringify(body),
      },
    );
    return Promise.resolve(app.request(req.input, req.init));
  }

  it.each(["creation", "deactivation"] as const)(
    "#1529: person deactivation and native API-key creation, %s first, do not deadlock",
    async (first) => {
      const w = await runFixture();
      const target = await addMember(w.workspace.id, "member");
      await grantWorkItemProjectAccess(target.user.id, w.project.id);
      // A workspace grant makes deactivation lock the workspace row.
      const role = requireRow(
        await db
          .select({ id: schema.roleTable.id })
          .from(schema.roleTable)
          .where(
            and(
              eq(schema.roleTable.scope, "workspace"),
              eq(schema.roleTable.workspaceId, w.workspace.id),
              eq(schema.roleTable.key, "member"),
            ),
          ),
        "member role",
      );
      await db.insert(schema.membershipGrantTable).values({
        id: randomUUID(),
        personId: target.personId,
        scope: "workspace",
        scopeId: w.workspace.id,
        roleId: role.id,
        sourceKind: "direct",
        directOrigin: "system_backfill",
      });
      const key = await createPersonalApiKey(
        { userId: target.user.id },
        {
          name: "deactivated person's key",
          capabilities: ["work_item:create", "work_item:read"],
          isMcp: false,
        },
      );
      const [admin] = await db
        .select()
        .from(schema.userTable)
        .where(eq(schema.userTable.id, w.user.id));
      await seedMockedSessionForStepUp(w.user.id, "p4-test-password");
      mockAuthenticatedSession(admin as never);
      const requested = await w.app.request(
        `/api/instance/users/${target.user.id}/deactivate`,
        { method: "POST", headers: jsonHeaders, body: "{}" },
      );
      expect(requested.status, await requested.clone().text()).toBe(202);
      const { pendingActionId } = (await requested.json()) as {
        pendingActionId: string;
      };
      const token = await obtainPendingActionStepUpToken(w, pendingActionId);
      const title = `Created while being deactivated, ${first} first`;
      const create = () =>
        Promise.resolve(
          apiKeyRequest(
            w.app,
            key.key,
            `/api/projects/${w.project.id}/work-items`,
            {
              method: "POST",
              headers: jsonHeaders,
              body: JSON.stringify({ typeId: w.type.id, title }),
            },
          ),
        );
      const deactivate = () =>
        approvePending(
          w.app,
          pendingActionId,
          { typedName: target.user.email },
          token,
        );

      await withBarrier(async (locker, probe) => {
        let creating: Promise<Response>;
        let deactivating: Promise<Response>;
        if (first === "creation") {
          await locker.query(
            "SELECT id FROM project WHERE id = $1 FOR UPDATE",
            [w.project.id],
          );
          creating = create();
          await waitForLockWaiters(locker, probe, 1);
          mockAuthenticatedSession(admin as never);
          deactivating = deactivate();
          await waitForLockWaiters(locker, probe, 2);
        } else {
          // Stops deactivation after it holds the workspace, before it disables the key.
          await locker.query("SELECT id FROM person WHERE id = $1 FOR UPDATE", [
            target.personId,
          ]);
          deactivating = deactivate();
          await waitForLockWaiters(locker, probe, 1);
          await expect(
            probe.query(
              "SELECT id FROM workspace WHERE id = $1 FOR UPDATE NOWAIT",
              [w.workspace.id],
            ),
          ).rejects.toMatchObject({ code: "55P03" });
          creating = create();
          await waitForLockWaiters(locker, probe, 2);
          // Creation waits for the workspace without holding the key.
          await probe.query(
            "SELECT id FROM apikey WHERE id = $1 FOR UPDATE NOWAIT",
            [key.id],
          );
        }
        await locker.query("COMMIT");
        const [created, deactivated] = await Promise.all([
          creating,
          deactivating,
        ]);
        expect(deactivated.status, await deactivated.clone().text()).toBe(200);
        expect(created.status, await created.clone().text()).toBe(
          first === "creation" ? 200 : 403,
        );
      });

      const [person] = await db
        .select({ active: schema.personTable.active })
        .from(schema.personTable)
        .where(eq(schema.personTable.id, target.personId));
      expect(person?.active).toBe(false);
      const [stored] = await db
        .select({ enabled: schema.apikeyTable.enabled })
        .from(schema.apikeyTable)
        .where(eq(schema.apikeyTable.id, key.id));
      expect(stored?.enabled).toBe(false);
      expect(
        await db
          .select({ id: schema.workItemTable.id })
          .from(schema.workItemTable)
          .where(eq(schema.workItemTable.title, title)),
      ).toHaveLength(first === "creation" ? 1 : 0);
    },
    30_000,
  );

  it("#1529: editing a comment and attaching a file to it at once do not deadlock", async () => {
    const w = await runFixture();
    const [x] = await seedItems(w, ["edit-presign"]);
    if (!x) throw new Error("seed missing");
    const comment = await createComment(
      x.id,
      w.workspace.id,
      w.user.id,
      "person",
      { body: commentBody, visibility: "internal" },
    );
    const edited = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "edited" }] },
      ],
    };

    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM work_item WHERE id = $1 FOR UPDATE", [
        x.id,
      ]);
      const presigning = presignAttachment({
        workItemId: x.id,
        workspaceId: w.workspace.id,
        commentId: comment.id,
        filename: "note.txt",
        contentType: "text/plain",
        size: 4,
        userId: w.user.id,
        apiBaseUrl: "http://localhost:1337",
      });
      presigning.catch(() => {});
      await waitForLockWaiters(locker, probe, 1);
      const editing = updateComment(
        comment.id,
        w.workspace.id,
        w.user.id,
        edited,
      );
      editing.catch(() => {});
      await waitForLockWaiters(locker, probe, 2);
      // The edit waits for the item without holding the comment.
      await probe.query(
        "SELECT id FROM comment WHERE id = $1 FOR UPDATE NOWAIT",
        [comment.id],
      );
      await locker.query("COMMIT");
      await Promise.all([presigning, editing]);
    });

    const [stored] = await db
      .select({ body: schema.commentTable.body })
      .from(schema.commentTable)
      .where(eq(schema.commentTable.id, comment.id));
    expect(stored?.body).toEqual(edited);
    expect(
      await db
        .select({ id: schema.attachmentTable.id })
        .from(schema.attachmentTable)
        .where(eq(schema.attachmentTable.commentId, comment.id)),
    ).toHaveLength(1);
  }, 20_000);

  it("#1529: deleting a tombstoned comment still refuses an unauthorized caller with 403", async () => {
    const w = await runFixture();
    const [x] = await seedItems(w, ["tombstone"]);
    if (!x) throw new Error("seed missing");
    const comment = await createComment(
      x.id,
      w.workspace.id,
      w.user.id,
      "person",
      { body: commentBody, visibility: "internal" },
    );
    const remove = (userId: string) =>
      db.transaction((tx) =>
        deleteCommentInTransaction(tx, comment.id, w.workspace.id, userId),
      );
    const tombstone = await remove(w.user.id);
    expect(tombstone.deletedAt).not.toBeNull();

    const outsider = await addMember(w.workspace.id, "member");
    await grantWorkItemProjectAccess(outsider.user.id, w.project.id);
    await expect(remove(outsider.user.id)).rejects.toMatchObject({
      status: 403,
    });
    await expect(remove(w.user.id)).resolves.toMatchObject({
      id: comment.id,
      deletedAt: tombstone.deletedAt,
    });
  });

  /** A step-up-confirmed workspace deletion request; the returned call approves it. */
  async function requestWorkspaceDeletion(
    w: Pick<RunWorld, "app" | "user" | "workspace">,
  ) {
    await seedMockedSessionForStepUp(w.user.id, "p4-test-password");
    const [admin] = await db
      .select()
      .from(schema.userTable)
      .where(eq(schema.userTable.id, w.user.id));
    mockAuthenticatedSession(admin as never);
    const requested = await w.app.request(`/api/workspace/${w.workspace.id}`, {
      method: "DELETE",
    });
    expect(requested.status, await requested.clone().text()).toBe(202);
    const { pendingActionId } = (await requested.json()) as {
      pendingActionId: string;
    };
    const token = await obtainPendingActionStepUpToken(w, pendingActionId);
    return () =>
      approvePending(
        w.app,
        pendingActionId,
        { typedName: w.workspace.name },
        token,
      );
  }

  it("#1529: a PATCH already holding the project does not deadlock workspace deletion approval", async () => {
    const w = await world();
    const created = await createItem(w.app, w.project.id, w.type.id);
    expect(created.status, await created.clone().text()).toBe(200);
    const item = (await created.json()) as { id: string; key: string };
    const { version } = await itemRow(item.id);
    const approve = await requestWorkspaceDeletion(w);

    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM work_item WHERE id = $1 FOR UPDATE", [
        item.id,
      ]);
      // Stops after the PATCH share-locked the project, before its audit.
      const patching = Promise.resolve(
        w.app.request(`/api/work-items/${item.key}`, {
          method: "PATCH",
          headers: { ...jsonHeaders, "if-match": `"${version}"` },
          body: JSON.stringify({ title: "Patched first" }),
        }),
      );
      await waitForLockWaiters(locker, probe, 1);
      const deleting = approve();
      await waitForLockWaiters(locker, probe, 2);
      // The approval waits for the project and must not already hold the audit chain.
      expect(await auditChainIsFree(probe)).toBe(true);
      await locker.query("COMMIT");
      const [patched, deleted] = await Promise.all([patching, deleting]);
      expect(patched.status, await patched.clone().text()).toBe(200);
      expect(deleted.status, await deleted.clone().text()).toBe(200);
    });
  }, 30_000);

  it("#1529: PATCH racing workspace deletion does not deadlock", async () => {
    const w = await world();
    const created = await createItem(w.app, w.project.id, w.type.id);
    expect(created.status, await created.clone().text()).toBe(200);
    const item = (await created.json()) as { id: string; key: string };
    const { version } = await itemRow(item.id);
    const approve = await requestWorkspaceDeletion(w);

    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM work_item WHERE id = $1 FOR UPDATE", [
        item.id,
      ]);
      const deleting = approve();
      await waitForLockWaiters(locker, probe, 1);
      // A browser session: API-key authentication waits for the approval's lifecycle lock and
      // so would never reach the write while the deletion is in flight.
      const patching = Promise.resolve(
        w.app.request(`/api/work-items/${item.key}`, {
          method: "PATCH",
          headers: { ...jsonHeaders, "if-match": `"${version}"` },
          body: JSON.stringify({ title: "Patched natively" }),
        }),
      );
      await waitForLockWaiters(locker, probe, 2);
      await locker.query("COMMIT");
      const [deleted, patched] = await Promise.all([deleting, patching]);
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      expect(patched.status, await patched.clone().text()).toBe(404);
    });

    expect(
      await db
        .select({ id: schema.workspaceTable.id })
        .from(schema.workspaceTable)
        .where(eq(schema.workspaceTable.id, w.workspace.id)),
    ).toHaveLength(0);
  }, 30_000);

  const auditInput = (w: RunWorld, entityId: string) => ({
    actorId: w.user.id,
    actorType: "person" as const,
    workspaceId: w.workspace.id,
    projectId: w.project.id,
    action: "work_item.updated",
    entityType: "work_item",
    entityId,
  });

  it.each([
    ["appendAuditSavepoint", appendAuditSavepoint],
    ["appendImportAudit", appendImportAudit],
  ])(
    "#1529: %s rethrows a stale audit head so the serializable transaction retries",
    async (_name, append) => {
      const w = await runFixture();
      const errors: unknown[] = [];
      let attempts = 0;
      const failed = await withCreationTransaction(async (tx) => {
        attempts += 1;
        // The first statement fixes the snapshot.
        await tx.select().from(schema.workspaceTable).limit(1);
        if (attempts === 1)
          await db.transaction((other) =>
            appendAuditLog(other, auditInput(w, "unrelated")),
          );
        return append(tx, auditInput(w, "mine"), {
          propagateRetryable: true,
        }).catch((error) => {
          errors.push(error);
          throw error;
        });
      });

      expect(failed).toBe(false);
      expect(attempts).toBe(2);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        cause: { code: "23505", constraint: "audit_log_prev_hash_unique" },
      });
      expect(
        await db
          .select({ id: schema.auditLogTable.id })
          .from(schema.auditLogTable)
          .where(eq(schema.auditLogTable.entityId, "mine")),
      ).toHaveLength(1);
      expect((await verifyAuditChain(db)).ok).toBe(true);
    },
  );

  /** A dry-run, confirmed, self-approved engine run over `records`, ready for `runImportRun`. */
  async function executedEngineRun(
    w: RunWorld,
    fixtureId: string,
    records: ReturnType<typeof makeRecords>,
  ) {
    setImportEngineAutoStart(false);
    registerFake(50);
    setFakeFixture(fixtureId, { records });
    const { run, mapping } = await startRun(
      w.app,
      { key: w.key.key, workspace: w.workspace, project: w.project },
      fixtureId,
      "engine-lock-source",
    );
    await confirmAll(w.app, w.key.key, run.id, mapping.mappingVersion);
    const dry = await dryRunAndExecuteBody(w.app, w.key.key, run.id);
    await engineCall(
      w.app,
      w.key.key,
      `/api/imports/${run.id}/execute`,
      enginePost(dry.body),
      202,
    );
    return run.id;
  }

  async function seedEngineItems(w: RunWorld, count: number) {
    const records = makeRecords(w.type.key, count, { prefix: "ENG" });
    await expect(
      runImportRun(await executedEngineRun(w, "engine-seed", records)),
    ).resolves.toMatchObject({ status: "completed" });
    return records;
  }

  it("#1529: an engine update chunk keeps its audits when another audit commits mid-chunk", async () => {
    const w = await runFixture();
    const [record] = await seedEngineItems(w, 1);
    if (!record) throw new Error("record missing");
    const item = requireRow(
      await db
        .select({ id: schema.workItemTable.id })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.title, record.title ?? "")),
      "engine item",
    );
    const runId = await executedEngineRun(w, "engine-update", [
      { ...record, title: "Updated by the engine" },
    ]);
    let auditFailure: unknown;

    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM work_item WHERE id = $1 FOR UPDATE", [
        item.id,
      ]);
      const running = runImportRun(runId, {
        // The chunk's commit is the first one; publication clears this row afterwards.
        afterCommit: async () => {
          if (auditFailure !== undefined) return;
          const [chunk] = await db
            .select({ pending: schema.importChunkTable.pendingPublish })
            .from(schema.importChunkTable)
            .where(eq(schema.importChunkTable.importRunId, runId));
          auditFailure = (chunk?.pending as { auditFailure?: boolean } | null)
            ?.auditFailure;
        },
      });
      running.catch(() => {});
      await waitForLockWaiters(locker, probe, 1);
      expect(await auditChainIsFree(probe)).toBe(true);
      await db.transaction((tx) =>
        appendAuditLog(tx, auditInput(w, "unrelated")),
      );
      await locker.query("COMMIT");
      await expect(running).resolves.toMatchObject({ status: "completed" });
    });

    expect(auditFailure).toBe(false);
    expect((await itemRow(item.id)).title).toBe("Updated by the engine");
    expect(
      await db
        .select({ id: schema.auditLogTable.id })
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.action, "work_item.updated"),
            eq(schema.auditLogTable.entityId, item.id),
          ),
        ),
    ).toHaveLength(1);
    expect(
      await db
        .select({ id: schema.auditLogTable.id })
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.action, "import.run"),
            eq(schema.auditLogTable.entityId, runId),
            sql`${schema.auditLogTable.after} ->> 'chunkId' IS NOT NULL`,
          ),
        ),
    ).toHaveLength(1);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 30_000);

  it("#1529: an engine chunk marks rejected sources before it takes the audit chain lock", async () => {
    const w = await runFixture();
    const [written, rejected] = await seedEngineItems(w, 2);
    if (!written || !rejected) throw new Error("records missing");
    const runId = await executedEngineRun(w, "engine-reject", [
      { ...written, title: "Written beside a reject" },
      { ...rejected, rejectCode: "adapter_rejected" },
    ]);

    await withBarrier(async (locker, probe) => {
      const held = await locker.query(
        "SELECT id FROM import_record_link WHERE source_id = $1 FOR UPDATE",
        [rejected.sourceId],
      );
      expect(held.rowCount).toBe(1);
      const running = runImportRun(runId);
      running.catch(() => {});
      await waitForLockWaiters(locker, probe, 1);
      expect(await auditChainIsFree(probe)).toBe(true);
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
        await appendAuditLog(tx, auditInput(w, "unrelated"));
      });
      await locker.query("COMMIT");
      await expect(running).resolves.toMatchObject({ status: "completed" });
    });

    const [ledger] = await db
      .select({
        runId: schema.importRecordLinkTable.importRunId,
        staleAt: schema.importRecordLinkTable.staleAt,
      })
      .from(schema.importRecordLinkTable)
      .where(eq(schema.importRecordLinkTable.sourceId, rejected.sourceId));
    expect(ledger).toEqual({ runId, staleAt: null });
  }, 30_000);

  it.each(["approval endpoint", "access decision"] as const)(
    "#1529: a key that expires while the %s waits for its row lock is refused",
    async (path) => {
      const w = await runFixture();
      const [x] = await seedItems(w, ["expiry-x"]);
      if (!x) throw new Error("seed missing");
      const person = await personOf(w.user.id);
      const key = await createPersonalApiKey(
        { userId: w.user.id },
        {
          name: "expiring deletion key",
          capabilities: ["work_item:read", "work_item:delete"],
          isMcp: true,
        },
      );
      const { pendingActionId } = await createPendingAction({
        requesterPersonId: person.id,
        credentialType: "api_key",
        credentialId: key.id,
        origin: "mcp",
        action: "delete",
        routeKey: "DELETE /api/work-items/{key}",
        targetType: "work_item",
        targetIds: [x.key],
        workspaceId: w.workspace.id,
        actorId: w.user.id,
        actorType: "api_key",
      });
      await seedMockedSessionForStepUp(w.user.id);
      mockAuthenticatedSession(w.user);
      const expiresAt = new Date(Date.now() + 4_000);
      await db
        .update(schema.apikeyTable)
        .set({ expiresAt })
        .where(eq(schema.apikeyTable.id, key.id));

      await withBarrier(async (locker, probe) => {
        // Held past the direct decision, so its refusal after the key wait cannot come from the
        // later check, which follows the target lock. (The approval endpoint also loads the
        // target for the session, so it needs the project either way.)
        const project = new Client({
          connectionString: process.env.TASKDESK_DATABASE_URL,
        });
        await project.connect();
        try {
          await project.query("BEGIN");
          if (path === "access decision")
            await project.query(
              "SELECT id FROM project WHERE id = $1 FOR UPDATE",
              [w.project.id],
            );
          await locker.query("SELECT id FROM apikey WHERE id = $1 FOR UPDATE", [
            key.id,
          ]);
          const deciding: Promise<unknown> =
            path === "approval endpoint"
              ? approvePending(w.app, pendingActionId)
              : db.transaction(async (tx) => {
                  const [row] = await tx
                    .select()
                    .from(schema.pendingActionTable)
                    .where(eq(schema.pendingActionTable.id, pendingActionId));
                  return evaluateActionRequiredAccess(
                    tx,
                    requireRow([row], "pending action"),
                    { existingPendingAction: true },
                  );
                });
          deciding.catch(() => {});
          await waitForLockWaiters(locker, probe, 1);
          // The wait started while the key was still valid.
          expect(Date.now()).toBeLessThan(expiresAt.getTime());
          await expect
            .poll(() => Date.now() > expiresAt.getTime(), { timeout: 10_000 })
            .toBe(true);
          await locker.query("COMMIT");
          const decision = await Promise.race([
            deciding,
            new Promise((resolve) =>
              setTimeout(() => resolve("waited for the project"), 10_000),
            ),
          ]);
          if (decision instanceof Response) {
            expect(decision.status, await decision.clone().text()).toBe(409);
            expect(await decision.text()).toBe("pending_action_target_changed");
          } else
            expect(decision).toEqual({
              allowed: false,
              failure: "credential",
              status: 403,
            });
        } finally {
          await project.query("ROLLBACK").catch(() => {});
          await project.end();
        }
      });

      const [pending] = await db
        .select({
          state: schema.pendingActionTable.state,
          reason: schema.pendingActionTable.invalidationReason,
        })
        .from(schema.pendingActionTable)
        .where(eq(schema.pendingActionTable.id, pendingActionId));
      expect(pending).toEqual(
        path === "approval endpoint"
          ? { state: "invalidated", reason: "credential_revoked" }
          : { state: "pending", reason: null },
      );
      expect((await itemRow(x.id)).deletedAt).toBeNull();
    },
    30_000,
  );
  it("#1529: a key that expires while a writing records approval waits for the project is refused", async () => {
    const w = await runFixture();
    const requested = await commitRecords(
      w,
      "late-expiry-chunk",
      Array.from({ length: 51 }, (_, index) =>
        importRecord(w.type.id, `late-expiry-${index + 1}`),
      ),
    );
    const { pendingActionId } = requested as unknown as {
      pendingActionId: string;
    };
    const token = await obtainPendingActionStepUpToken(w, pendingActionId);
    const expiresAt = new Date(Date.now() + 5_000);
    await db
      .update(schema.apikeyTable)
      .set({ expiresAt })
      .where(eq(schema.apikeyTable.id, w.key.id));

    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM project WHERE id = $1 FOR SHARE", [
        w.project.id,
      ]);
      const approving = Promise.resolve(
        approveRecordsPendingAction(w.app, pendingActionId, token, "51"),
      );
      approving.catch(() => {});
      await waitForLockWaiters(locker, probe, 1);
      const holder = await locker.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      const blocked = await probe.query<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))",
        [holder.rows[0]?.pid],
      );
      expect(blocked.rows[0]?.query).toMatch(/from "project".* for update/);
      // The wait started while the key was still valid.
      expect(Date.now()).toBeLessThan(expiresAt.getTime());
      await expect
        .poll(() => Date.now() > expiresAt.getTime(), { timeout: 10_000 })
        .toBe(true);
      await locker.query("COMMIT");
      const approved = await approving;
      expect(approved.status, await approved.clone().text()).toBe(409);
      expect(await approved.text()).toBe("pending_action_target_changed");
    });

    const [pending] = await db
      .select({
        state: schema.pendingActionTable.state,
        reason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, pendingActionId));
    expect(pending).toEqual({
      state: "invalidated",
      reason: "credential_revoked",
    });
    expect(
      await db
        .select({ id: schema.workItemTable.id })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.projectId, w.project.id)),
    ).toHaveLength(0);
  }, 30_000);

  /** The shared workspace -> run rule: a writer that waits for the workspace holds no run lock. */
  async function waitsForWorkspaceWithoutRunLock(
    workspaceId: string,
    runId: string,
    start: () => Promise<Response>,
    keyId?: string,
    projectId?: string,
  ) {
    let response: Response | undefined;
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM workspace WHERE id = $1 FOR UPDATE", [
        workspaceId,
      ]);
      const writing = start();
      writing.catch(() => {});
      await waitForLockWaiters(locker, probe, 1);
      await probe.query(
        "SELECT id FROM import_run WHERE id = $1 FOR UPDATE NOWAIT",
        [runId],
      );
      if (keyId)
        await probe.query(
          "SELECT id FROM apikey WHERE id = $1 FOR UPDATE NOWAIT",
          [keyId],
        );
      if (projectId)
        await probe.query(
          "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
          [projectId],
        );
      await locker.query("COMMIT");
      response = await writing;
    });
    if (!response) throw new Error("no response");
    expect([200, 202], await response.clone().text()).toContain(
      response.status,
    );
  }

  it.each([
    "dry run",
    "records commit",
    "links",
    "records approval",
    "finish",
    "recompute",
    "reconciliation get",
    "finish replay",
    "records replay",
    "links replay",
    "run approval",
    "creation",
  ] as const)(
    "#1529: import %s takes the workspace before the run",
    async (path) => {
      const w = await runFixture();
      const [x] = await seedItems(w, ["ws-order-x"]);
      if (!x) throw new Error("seed missing");
      const rows = [importRecord(w.type.id, "ws-order-new")];
      let runId = w.run.id;
      let start: () => Promise<Response>;
      if (path === "dry run") {
        const { version } = await currentRun(w);
        start = async () =>
          apiKeyRequest(
            w.app,
            w.key.key,
            `/api/imports/${w.run.id}/dry-run`,
            post({
              chunkId: "ws-order",
              expectedVersion: version,
              records: rows,
            }),
          );
      } else if (path === "records commit") {
        start = (await previewChunk(w, "ws-order", rows)).commit;
      } else if (path === "links") {
        start = async () => requestLinks(w, linkEntries(x.id, 1));
      } else if (path === "finish") {
        const { version } = await currentRun(w);
        start = async () =>
          apiKeyRequest(
            w.app,
            w.key.key,
            `/api/imports/${w.run.id}/finish`,
            post({ expectedVersion: version }),
          );
      } else if (path === "finish replay") {
        const { version } = await currentRun(w);
        const key = randomUUID();
        start = async () =>
          apiKeyRequest(
            w.app,
            w.key.key,
            `/api/imports/${w.run.id}/finish`,
            post({ expectedVersion: version }, key),
          );
        expect((await start()).status).toBe(200);
      } else if (path === "records replay") {
        const { version } = await currentRun(w);
        const preview = await apiKeyRequest(
          w.app,
          w.key.key,
          `/api/imports/${w.run.id}/dry-run`,
          post({
            chunkId: "replay-lock",
            expectedVersion: version,
            records: rows,
          }),
        );
        expect(preview.status).toBe(200);
        const data = (await preview.json()) as {
          previewDigest: string;
          runVersion: number;
        };
        const key = randomUUID();
        start = async () =>
          apiKeyRequest(
            w.app,
            w.key.key,
            `/api/imports/${w.run.id}/records`,
            post(
              {
                chunkId: "replay-lock",
                expectedVersion: data.runVersion,
                previewDigest: data.previewDigest,
                records: rows,
              },
              key,
            ),
          );
        expect((await start()).status).toBe(200);
      } else if (path === "links replay") {
        const key = randomUUID();
        start = async () =>
          apiKeyRequest(
            w.app,
            w.key.key,
            `/api/imports/${w.run.id}/links`,
            post({ links: linkEntries(x.id, 1) }, key),
          );
        expect((await start()).status).toBe(200);
      } else if (path === "creation") {
        start = async () =>
          apiKeyRequest(
            w.app,
            w.key.key,
            "/api/imports",
            post({
              workspaceId: w.workspace.id,
              projectId: w.project.id,
              pluginId: "import.mcp",
              sourceRef: "ws-order-create",
            }),
          );
      } else if (path === "run approval") {
        runId = await executedEngineRun(
          w,
          "ws-order-run",
          makeRecords(w.type.key, 51, { prefix: "WSR" }),
        );
        const pending = requireRow(
          await db
            .select({ id: schema.pendingActionTable.id })
            .from(schema.pendingActionTable)
            .where(eq(schema.pendingActionTable.targetType, "import_run")),
          "run approval",
        );
        const token = await obtainPendingActionStepUpToken(w, pending.id);
        start = async () =>
          approveRecordsPendingAction(w.app, pending.id, token, "51");
      } else if (path === "recompute" || path === "reconciliation get") {
        if (path === "reconciliation get") {
          const prepared = await apiKeyRequest(
            w.app,
            w.key.key,
            `/api/imports/${w.run.id}/reconciliation`,
            post({}),
          );
          expect(prepared.status).toBe(200);
        }
        start = async () =>
          apiKeyRequest(
            w.app,
            w.key.key,
            `/api/imports/${w.run.id}/reconciliation`,
            path === "recompute" ? post({}) : {},
          );
      } else {
        const requested = await commitRecords(
          w,
          "ws-order-large",
          Array.from({ length: 51 }, (_, index) =>
            importRecord(w.type.id, `ws-order-${index + 1}`),
          ),
        );
        const { pendingActionId } = requested as unknown as {
          pendingActionId: string;
        };
        const token = await obtainPendingActionStepUpToken(w, pendingActionId);
        start = async () =>
          approveRecordsPendingAction(w.app, pendingActionId, token, "51");
      }
      const early = path === "run approval" || path === "creation";
      await waitsForWorkspaceWithoutRunLock(
        w.workspace.id,
        runId,
        start,
        early || path === "links replay" ? w.key.id : undefined,
        early ? w.project.id : undefined,
      );
    },
    30_000,
  );

  const oneRecord = (w: RunWorld) =>
    makeRecords(w.type.key, 1, { prefix: "WSO" });

  it("#1529: attachment writer takes the workspace before the run", async () => {
    const w = await runFixture();
    const [item] = await seedItems(w, ["attachment-order"]);
    if (!item) throw new Error("item missing");
    const [chunk] = await db
      .select({ id: schema.importChunkTable.id })
      .from(schema.importChunkTable)
      .where(eq(schema.importChunkTable.importRunId, w.run.id));
    if (!chunk) throw new Error("chunk missing");
    setImportAttachmentDependencies({
      download: async () => ({
        ok: true,
        contentType: "image/png",
        bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      }),
      put: async () => {},
      remove: async () => {},
    });
    const job = {
      workspaceId: w.workspace.id,
      organisationId: "fixture",
      projectId: w.project.id,
      runId: w.run.id,
      pluginId: "import.mcp",
      system: w.sourceRef,
      chunkRowId: chunk.id,
      workItemId: item.id,
      sourceType: "issue",
      sourceId: "attachment-order",
      attachment: {
        sourceId: "file",
        url: "https://files.example.test/file.png",
        filename: "file.png",
        mimeType: "image/png",
      },
      uploaderPersonId: null,
      attachmentOrganisationId: null,
    };
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM workspace WHERE id = $1 FOR UPDATE", [
        w.workspace.id,
      ]);
      const writing = processImportAttachmentJobs([job]);
      await waitForLockWaiters(locker, probe, 1);
      await probe.query(
        "SELECT id FROM import_run WHERE id = $1 FOR UPDATE NOWAIT",
        [w.run.id],
      );
      await locker.query("COMMIT");
      expect(await writing).toMatchObject({ skipped: 1 });
    });
  }, 30_000);

  it("#1529: engine creation waits for workspace before locking the project", async () => {
    const w = await runFixture();
    const source = await engineCall<{ id: string }>(
      w.app,
      w.key.key,
      "/api/import-sources",
      enginePost({
        workspaceId: w.workspace.id,
        pluginId: "import.mcp",
        name: "workspace-first",
        config: { fixture: "workspace-first" },
        credential: "fixture-secret-credential",
      }),
      200,
    );
    await withBarrier(async (locker, probe) => {
      await locker.query("SELECT id FROM workspace WHERE id = $1 FOR UPDATE", [
        w.workspace.id,
      ]);
      const creating = apiKeyRequest(
        w.app,
        w.key.key,
        `/api/import-sources/${source.id}/runs`,
        post({ projectId: w.project.id, sourceRef: "workspace-first" }),
      );
      await waitForLockWaiters(locker, probe, 1);
      await probe.query(
        "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
        [w.project.id],
      );
      await locker.query("COMMIT");
      const response = await creating;
      expect(response.status, await response.clone().text()).toBe(200);
    });
  }, 30_000);

  it.each(["pause", "resume", "control replay"] as const)(
    "#1529: engine %s takes the workspace before the run",
    async (path) => {
      const w = await runFixture();
      const runId = await executedEngineRun(
        w,
        "control-workspace",
        oneRecord(w),
      );
      if (path === "resume") {
        const paused = await apiKeyRequest(
          w.app,
          w.key.key,
          `/api/imports/${runId}/pause`,
          post({}),
        );
        expect(paused.status).toBe(200);
      }
      const operation = path === "resume" ? "resume" : "pause";
      const key = randomUUID();
      const start = async () =>
        apiKeyRequest(
          w.app,
          w.key.key,
          `/api/imports/${runId}/${operation}`,
          post({}, key),
        );
      if (path === "control replay") expect((await start()).status).toBe(200);
      await waitsForWorkspaceWithoutRunLock(w.workspace.id, runId, start);
    },
    30_000,
  );

  it.each(["deletion first", "finish first"] as const)(
    "#1529: workspace deletion and finish complete without deadlock, %s",
    async (order) => {
      const w = await runFixture();
      const [item] = await seedItems(w, ["finish-delete"]);
      if (!item) throw new Error("item missing");
      const { version } = await currentRun(w);
      const approve = await requestWorkspaceDeletion(w);
      const errors = vi.spyOn(console, "error");
      try {
        await withBarrier(async (locker, probe) => {
          const finish = async () =>
            apiKeyRequest(
              w.app,
              w.key.key,
              `/api/imports/${w.run.id}/finish`,
              post({ expectedVersion: version }),
            );
          let deleting: Promise<Response>;
          let finishing: Promise<Response>;
          if (order === "deletion first") {
            await locker.query(
              "SELECT id FROM work_item WHERE id = $1 FOR UPDATE",
              [item.id],
            );
            deleting = approve();
            await waitForLockWaiters(locker, probe, 1);
            finishing = finish();
          } else {
            await locker.query(
              "SELECT pg_advisory_xact_lock($1, hashtext($2))",
              [WORK_ITEM_HIERARCHY_LOCK_NAMESPACE, w.project.id],
            );
            finishing = finish();
            await waitForLockWaiters(locker, probe, 1);
            const [admin] = await db
              .select()
              .from(schema.userTable)
              .where(eq(schema.userTable.id, w.user.id));
            mockAuthenticatedSession(admin as never);
            deleting = approve();
          }
          await waitForLockWaiters(locker, probe, 2);
          await locker.query("COMMIT");
          const [finished, deleted] = await Promise.all([finishing, deleting]);
          expect(deleted.status, await deleted.clone().text()).toBe(200);
          expect(order === "finish first" ? [200] : [403, 404, 409]).toContain(
            finished.status,
          );
        });
        expect(errors.mock.calls.join("\n")).not.toMatch(
          /40P01|deadlock detected/i,
        );
      } finally {
        errors.mockRestore();
      }
    },
    30_000,
  );

  it("#1529: engine finalize takes the workspace before the run", async () => {
    const w = await runFixture();
    const runId = await executedEngineRun(
      w,
      "engine-finalize-ws",
      oneRecord(w),
    );
    await withBarrier(async (locker, probe) => {
      let held = () => {};
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      const running = runImportRun(runId, {
        beforeWriteTx: async (stage) => {
          if (stage !== "finalize") return;
          await locker.query(
            "SELECT id FROM workspace WHERE id = $1 FOR UPDATE",
            [w.workspace.id],
          );
          held();
        },
      });
      running.catch(() => {});
      await holding;
      await waitForLockWaiters(locker, probe, 1);
      await probe.query(
        "SELECT id FROM import_run WHERE id = $1 FOR UPDATE NOWAIT",
        [runId],
      );
      await locker.query("COMMIT");
      await expect(running).resolves.toMatchObject({ status: "completed" });
    });
  }, 30_000);

  it.each(["authority check", "chunk"] as const)(
    "#1529: workspace deletion first, the engine %s waits holding no run lock",
    async (stage) => {
      const w = await runFixture();
      const [x] = await seedItems(w, ["delete-first-x"]);
      if (!x) throw new Error("seed missing");
      const runId = await executedEngineRun(w, "delete-first", oneRecord(w));
      const approve = await requestWorkspaceDeletion(w);
      const errors = vi.spyOn(console, "error");

      await withBarrier(async (locker, probe) => {
        // Stops the deletion after it holds the workspace and projects.
        await locker.query(
          "SELECT id FROM work_item WHERE id = $1 FOR UPDATE",
          [x.id],
        );
        let deleting: Promise<Response> | undefined;
        let gatePassed = false;
        const startDeletion = async () => {
          deleting = approve();
          await waitForLockWaiters(locker, probe, 1);
        };
        if (stage === "authority check") await startDeletion();
        const running = runImportRun(runId, {
          beforeWriteTx: async () => {
            gatePassed = true;
            if (stage === "chunk") await startDeletion();
          },
        });
        running.catch(() => {});
        await waitForLockWaiters(locker, probe, 2);
        expect(gatePassed).toBe(stage === "chunk");
        await probe.query(
          "SELECT id FROM import_run WHERE id = $1 FOR UPDATE NOWAIT",
          [runId],
        );
        await locker.query("COMMIT");
        const outcome = await running;
        const deleted = await requireRow([deleting], "deletion");
        expect(deleted.status, await deleted.clone().text()).toBe(200);
        expect(outcome).toMatchObject({ status: "idle", chunks: 0 });
      });
      expect(errors.mock.calls.join("\n")).not.toMatch(/40P01|chunk_failed/);
      errors.mockRestore();
    },
    30_000,
  );

  it("#1529: engine chunk first, workspace deletion waits holding no project lock", async () => {
    const w = await runFixture();
    const runId = await executedEngineRun(w, "chunk-first", oneRecord(w));
    const approve = await requestWorkspaceDeletion(w);
    const errors = vi.spyOn(console, "error");

    await withBarrier(async (locker, probe) => {
      // Stops the chunk after its run lock, before its project lock.
      await locker.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
        w.project.id,
      ]);
      const running = runImportRun(runId, { stopAfterChunks: 1 });
      running.catch(() => {});
      await waitForLockWaiters(locker, probe, 1);
      const deleting = approve();
      await waitForLockWaiters(locker, probe, 2);
      await probe.query(
        "SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT",
        [w.project.id],
      );
      await locker.query("COMMIT");
      const [outcome, deleted] = await Promise.all([running, deleting]);
      expect(outcome).toMatchObject({ chunks: 1 });
      expect(deleted.status, await deleted.clone().text()).toBe(200);
    });
    expect(errors.mock.calls.join("\n")).not.toMatch(/40P01|chunk_failed/);
    errors.mockRestore();
  }, 30_000);

  const auditRows = (entityId: string) =>
    db
      .select({ after: schema.auditLogTable.after })
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, entityId));

  const appendUnrelatedAudit = (w: RunWorld) =>
    db.transaction((other) =>
      appendAuditLog(other, auditInput(w, "unrelated")),
    );

  it("#1529: finalize completes and keeps both audits when another audit commits mid-finalize", async () => {
    const w = await runFixture();
    const runId = await executedEngineRun(w, "finalize-audit", oneRecord(w));
    let attempts = 0;
    await expect(
      runImportRun(runId, {
        duringFinalize: async () => {
          attempts += 1;
          await appendUnrelatedAudit(w);
        },
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(attempts).toBe(1);
    expect(await auditRows("unrelated")).toHaveLength(1);
    expect(await auditRows(runId)).toContainEqual({
      after: expect.objectContaining({ operation: "completed" }),
    });
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 30_000);

  it("#1529: reconciliation keeps its audit when another commits after its snapshot", async () => {
    const w = await runFixture();
    await seedItems(w, ["reconcile-x"]);
    await withBarrier(async (locker, probe) => {
      // Stops after the authority reads fixed the snapshot, at the run share lock.
      await locker.query("SELECT id FROM import_run WHERE id = $1 FOR UPDATE", [
        w.run.id,
      ]);
      const recomputing = Promise.resolve(
        apiKeyRequest(
          w.app,
          w.key.key,
          `/api/imports/${w.run.id}/reconciliation`,
          post({}),
        ),
      );
      await waitForLockWaiters(locker, probe, 1);
      await appendUnrelatedAudit(w);
      await locker.query("COMMIT");
      const response = await recomputing;
      expect(response.status, await response.clone().text()).toBe(200);
    });
    expect(await auditRows("unrelated")).toHaveLength(1);
    expect(await auditRows(w.run.id)).toContainEqual({
      after: expect.objectContaining({ operation: "reconciled" }),
    });
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 30_000);

  it.each([
    ["appendAuditSavepoint", appendAuditSavepoint],
    ["appendImportAudit", appendImportAudit],
  ])(
    "#1529: %s without a retry keeps the mutation when its audit fails transiently (AU-14)",
    async (_name, append) => {
      const w = await runFixture();
      let failed: boolean | undefined;
      await db.transaction(
        async (tx) => {
          // The first statement fixes the snapshot, so the append reads a stale head.
          await tx.select().from(schema.workspaceTable).limit(1);
          await appendUnrelatedAudit(w);
          failed = await append(tx, auditInput(w, "mine"));
          await tx
            .update(schema.workspaceTable)
            .set({ name: "Renamed despite the audit" })
            .where(eq(schema.workspaceTable.id, w.workspace.id));
        },
        { isolationLevel: "repeatable read" },
      );
      expect(failed).toBe(true);
      const [workspace] = await db
        .select({ name: schema.workspaceTable.name })
        .from(schema.workspaceTable)
        .where(eq(schema.workspaceTable.id, w.workspace.id));
      expect(workspace?.name).toBe("Renamed despite the audit");
      expect(await auditRows("mine")).toHaveLength(0);
      expect((await verifyAuditChain(db)).ok).toBe(true);
    },
  );

  it("#1529: losing instance administration mid-chunk pauses as authority_lost", async () => {
    const w = await runFixture();
    const runId = await executedEngineRun(w, "mid-chunk-loss", oneRecord(w));
    await withBarrier(async (locker, probe) => {
      // Stops the chunk after its own authority check, before the writer's.
      await locker.query(
        "SELECT id FROM work_item_type WHERE id = $1 FOR UPDATE",
        [w.type.id],
      );
      const running = runImportRun(runId);
      running.catch(() => {});
      await waitForLockWaiters(locker, probe, 1);
      await db
        .update(schema.userTable)
        .set({ role: "user" })
        .where(eq(schema.userTable.id, w.user.id));
      await locker.query("COMMIT");
      await expect(running).resolves.toMatchObject({
        status: "paused",
        pausedReason: "authority_lost",
      });
    });
  }, 30_000);
});

describe("workflow resolved_at invariant", () => {
  async function makeState(
    workspaceId: string,
    projectId: string,
    group: string,
    isDefault = false,
  ) {
    const stateTemplate = requireRow(
      await db
        .insert(schema.stateTemplateTable)
        .values({
          workspaceId,
          key: `inv-state-${randomUUID()}`,
          name: group,
          group,
        })
        .returning(),
      "invariant state template",
    );
    const state = requireRow(
      await db
        .insert(schema.stateTable)
        .values({ projectId, stateTemplateId: stateTemplate.id, isDefault })
        .returning(),
      "invariant state",
    );
    return { stateTemplate, state };
  }

  async function invariantWorld() {
    const { user, workspace } = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await grantWorkItemProjectAccess(user.id, project.id);
    const backlog = await makeState(workspace.id, project.id, "backlog", true);
    const completed = await makeState(workspace.id, project.id, "completed");
    const cancelled = await makeState(workspace.id, project.id, "cancelled");
    const workflow = requireRow(
      await db
        .insert(schema.workflowTable)
        .values({
          workspaceId: workspace.id,
          key: `inv-wf-${randomUUID()}`,
          name: "Invariant workflow",
        })
        .returning(),
      "invariant workflow",
    );
    const version = requireRow(
      await db
        .insert(schema.workflowVersionTable)
        .values({ workflowId: workflow.id, number: 1, publishedAt: new Date() })
        .returning(),
      "invariant workflow version",
    );
    await db.insert(schema.workflowTransitionTable).values(
      [completed, cancelled].map((target) => ({
        versionId: version.id,
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: target.stateTemplate.id,
        guards: [],
        effects: [],
        roleId: null,
      })),
    );
    await db
      .update(schema.workflowTable)
      .set({ activeVersionId: version.id })
      .where(eq(schema.workflowTable.id, workflow.id));
    const type = requireRow(
      await db
        .insert(schema.workItemTypeTable)
        .values({
          workspaceId: workspace.id,
          key: `inv-type-${randomUUID()}`,
          name: "Invariant ticket",
          category: "service",
          workflowId: workflow.id,
        })
        .returning(),
      "invariant type",
    );
    mockAuthenticatedSession(user);
    return { workspace, project, type, completed, cancelled, ...createApp() };
  }

  for (const [group, expectResolved] of [
    ["completed", true],
    ["cancelled", false],
  ] as const) {
    it(`${group} ${expectResolved ? "sets" : "keeps NULL"} resolved_at`, async () => {
      const w = await invariantWorld();
      const target = group === "completed" ? w.completed : w.cancelled;
      const created = await createItem(w.app, w.project.id, w.type.id, {});
      expect(created.status, await created.clone().text()).toBeLessThan(300);
      const item = (await created.json()) as { key: string };
      const transition = await w.app.request(
        `/api/work-items/${item.key}/transition`,
        {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            toStateTemplateId: target.stateTemplate.id,
          }),
        },
      );
      expect(transition.status, await transition.clone().text()).toBeLessThan(
        300,
      );
      const row = requireRow(
        await db
          .select()
          .from(schema.workItemTable)
          .where(eq(schema.workItemTable.key, item.key))
          .limit(1),
        "transitioned item",
      );
      if (expectResolved) expect(row.resolvedAt).not.toBeNull();
      else expect(row.resolvedAt).toBeNull();
    });
  }
});
