/** Bulk operations retain per-item reach; deletion waits for durable typed-count approval. */
import { randomUUID } from "node:crypto";
import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPersonalApiKey } from "../../apps/api/src/api-key/service";
import db, { schema } from "../../apps/api/src/database";
import {
  apiKeyExtensionTable,
  idempotencyKeyTable,
} from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import { resolveCallerIdentity } from "../../apps/api/src/utils/has-project-reach";
import { apiKeyScopeFromStoredPermissions } from "../../apps/api/src/utils/require-api-key-permission-scope";
import { ensureInternalOrganisation } from "../../apps/api/src/utils/seed-internal-organisation";
import { revalidateBulkWorkItemResult } from "../../apps/api/src/work-item/bulk-reach";
import * as realtime from "../../apps/api/src/ws";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  grantWorkItemProjectAccess,
  prepareAuthenticatedApiFixture,
} from "./helpers/fixtures";
import { createImpersonatingAdmin } from "./helpers/impersonator";
import { ensureAgentSession } from "./helpers/pending-deletion";
import { addCanonicalMember, makeApiKey } from "./helpers/reach-world";
import { ensureCreationWorkflow } from "./helpers/workflow";

async function makeWorkItemType(workspaceId: string) {
  const now = new Date();
  const [type] = await db
    .insert(schema.workItemTypeTable)
    .values({
      workspaceId,
      key: `type-${randomUUID()}`,
      name: "Task",
      category: "delivery",
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!type) throw new Error("makeWorkItemType: insert returned no row");
  return type;
}

async function makeDefaultState(workspaceId: string, projectId: string) {
  const now = new Date();
  const [stateTemplate] = await db
    .insert(schema.stateTemplateTable)
    .values({
      workspaceId,
      key: `state-${randomUUID()}`,
      name: "Backlog",
      group: "backlog",
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!stateTemplate) throw new Error("makeDefaultState: state_template");
  const [state] = await db
    .insert(schema.stateTable)
    .values({
      projectId,
      stateTemplateId: stateTemplate.id,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!state) throw new Error("makeDefaultState: state");
  return state;
}

async function addWorkspaceMember(workspaceId: string, role: string) {
  const userId = `user-${randomUUID()}`;
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name: "Integration Test User",
    })
    .returning();
  if (!user) throw new Error("addWorkspaceMember: user");
  await prepareAuthenticatedApiFixture(user.id);

  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: user.id,
    role,
    joinedAt: new Date(),
  });
  if (role !== "owner") {
    const now = new Date();
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId,
      role,
      permission: JSON.stringify({}),
      isSystem: true,
      createdAt: now,
      updatedAt: now,
    });
  }
  return user;
}

async function addPersonOnRoster(projectId: string) {
  const organisation = await ensureInternalOrganisation();
  const now = new Date();
  const [person] = await db
    .insert(schema.personTable)
    .values({
      organisationId: organisation.id,
      side: "staff",
      active: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!person) throw new Error("addPersonOnRoster: person");
  const [role] = await db
    .insert(schema.roleTable)
    .values({
      scope: "project",
      key: `role-${randomUUID()}`,
      name: "Project Member",
      rank: 1,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!role) throw new Error("addPersonOnRoster: role");
  await db.insert(schema.membershipTable).values({
    personId: person.id,
    scope: "project",
    scopeId: projectId,
    roleId: role.id,
    createdAt: now,
    updatedAt: now,
  });
  return person;
}

async function setupProjectWithDefaultState() {
  const creator = await createWorkspaceMember({ role: "admin" });
  const { project } = await createProjectFixture({
    workspaceId: creator.workspace.id,
  });
  await grantWorkItemProjectAccess(creator.user.id, project.id);
  const type = await makeWorkItemType(creator.workspace.id);
  const state = await makeDefaultState(creator.workspace.id, project.id);
  await ensureCreationWorkflow({
    workspaceId: creator.workspace.id,
    projectId: project.id,
    typeId: type.id,
  });
  await db.insert(schema.sessionTable).values({
    id: `session-${creator.user.id}`,
    userId: creator.user.id,
    token: randomUUID(),
    portal: "agent",
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return { creator, project, type, state };
}

function createWorkItemRequest(
  app: ReturnType<typeof createApp>["app"],
  projectId: string,
  body: Record<string, unknown>,
) {
  return app.request(`/api/projects/${projectId}/work-items`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function bulkRequest(
  app: ReturnType<typeof createApp>["app"],
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.request("/api/work-items/bulk", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function createBulkTestItem(
  app: ReturnType<typeof createApp>["app"],
  projectId: string,
  typeId: string,
  title: string,
) {
  const response = await createWorkItemRequest(app, projectId, {
    typeId,
    title,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: string;
    key: string;
    version: number;
  };
}

async function bulkSideEffectSnapshot(workItemKey?: string) {
  const item = workItemKey
    ? (
        await db
          .select({ version: schema.workItemTable.version })
          .from(schema.workItemTable)
          .where(eq(schema.workItemTable.key, workItemKey))
          .limit(1)
      )[0]
    : undefined;
  const counts = (
    await db.execute<{
      auditLog: number;
      pendingAction: number;
      outbox: number;
      activity: number;
    }>(sql`SELECT
      (SELECT count(*)::int FROM audit_log) AS "auditLog",
      (SELECT count(*)::int FROM pending_action) AS "pendingAction",
      (SELECT count(*)::int FROM outbox) AS "outbox",
      (SELECT count(*)::int FROM activity) AS "activity"`)
  ).rows[0];
  if (!counts) throw new Error("bulkSideEffectSnapshot: count row missing");
  return {
    itemVersion: item?.version ?? null,
    ...counts,
  };
}

async function rewriteIdempotentResponseBody(
  idempotencyKey: string,
  responseBody: unknown,
) {
  const updated = await db
    .update(idempotencyKeyTable)
    .set({ responseBody })
    .where(eq(idempotencyKeyTable.key, idempotencyKey))
    .returning({ id: idempotencyKeyTable.id });
  if (updated.length !== 1) {
    throw new Error("rewriteIdempotentResponseBody: reservation missing");
  }
}

describe("API integration: bulk work item operations (#23 fourth slice)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });
  afterEach(() => vi.restoreAllMocks());

  it("WI-25: bulk deletion waits for typed-count browser approval", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };
    const b = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "B",
      })
    ).json()) as { key: string };

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key, b.key],
      operation: "delete",
    });
    expect(response.status).toBe(202);
    const { pendingActionId } = (await response.json()) as {
      pendingActionId: string;
    };
    const before = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(before.every((row) => row.deletedAt === null)).toBe(true);
    const approved = await app.request(
      `/api/me/pending-actions/${pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ typedCount: "2" }),
      },
    );
    expect(approved.status).toBe(200);

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows.every((row) => row.deletedAt !== null)).toBe(true);
  });

  it("WI-25: a partial failure reports per-item reasons without rolling back the successes", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };
    const nonexistentKey = `${project.slug}-999999`;

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key, nonexistentKey],
      operation: "set_priority",
      priority: "high",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      succeeded: string[];
      failed: Array<{ id: string; reason: string }>;
    };
    expect(body.succeeded).toEqual([a.key]);
    expect(body.failed).toHaveLength(1);
    expect(body.failed[0]?.id).toBe(nonexistentKey);

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, a.key));
    expect(row?.priority).toBe("high");
    expect(row?.deletedAt).toBeNull();
  });

  it("WI-25: 'not found' and 'out of reach' (a foreign-workspace id) report the identical reason", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const mine = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Mine",
      })
    ).json()) as { key: string };

    const foreign = await createWorkspaceMember({ role: "admin" });
    const { project: foreignProject } = await createProjectFixture({
      workspaceId: foreign.workspace.id,
    });
    await grantWorkItemProjectAccess(foreign.user.id, foreignProject.id);
    const foreignType = await makeWorkItemType(foreign.workspace.id);
    await makeDefaultState(foreign.workspace.id, foreignProject.id);
    await ensureCreationWorkflow({
      workspaceId: foreign.workspace.id,
      projectId: foreignProject.id,
      typeId: foreignType.id,
    });
    mockAuthenticatedSession(foreign.user);
    const foreignItem = (await (
      await createWorkItemRequest(app, foreignProject.id, {
        typeId: foreignType.id,
        title: "Not yours",
      })
    ).json()) as { key: string };
    mockAuthenticatedSession(creator.user);

    const nonexistentKey = `${project.slug}-999999`;

    const foreignAttempt = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [mine.key, foreignItem.key],
      operation: "set_priority",
      priority: "high",
    });
    const nonexistentAttempt = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [mine.key, nonexistentKey],
      operation: "set_priority",
      priority: "high",
    });

    const foreignBody = (await foreignAttempt.json()) as {
      failed: Array<{ id: string; reason: string }>;
    };
    const nonexistentBody = (await nonexistentAttempt.json()) as {
      failed: Array<{ id: string; reason: string }>;
    };
    expect(foreignBody.failed[0]?.reason).toBe(
      nonexistentBody.failed[0]?.reason,
    );
  });

  it("bulk assign succeeds per item", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const target = await addPersonOnRoster(project.id);
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };
    const b = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "B",
      })
    ).json()) as { key: string };

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key, b.key],
      operation: "assign",
      assigneeId: target.id,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      succeeded: string[];
      failed: Array<{ id: string; reason: string }>;
    };
    expect(body.succeeded.sort()).toEqual([a.key, b.key].sort());

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows.every((row) => row.assigneeId === target.id)).toBe(true);
  });

  it("assign missing assigneeId is a 400", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key],
      operation: "assign",
    });
    expect(response.status).toBe(400);
  });

  it("permissions: a caller without work_item:delete is refused 403 for the whole batch", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };

    const viewer = await addWorkspaceMember(creator.workspace.id, "viewer");
    mockAuthenticatedSession(viewer);

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key],
      operation: "delete",
    });
    expect(response.status).toBe(403);

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, a.key));
    expect(row?.deletedAt).toBeNull();
  });

  it("permissions: no access to the named workspace at all is refused 403", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };

    const stranger = await createWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(stranger.user);

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key],
      operation: "delete",
    });
    expect(response.status).toBe(403);
  });

  it("Opus review of #433, F1: bulk delete on a soft-deleted project's item fails and leaves the row unchanged", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key],
      operation: "delete",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      succeeded: [],
      failed: [{ id: a.key, reason: "Work item not found" }],
    });

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, a.key));
    expect(row?.deletedAt).toBeNull();
  });

  it("Opus review of #433, F1: bulk assign on a soft-deleted project's item fails and leaves the row unchanged", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const target = await addPersonOnRoster(project.id);
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key],
      operation: "assign",
      assigneeId: target.id,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      succeeded: string[];
      failed: Array<{ id: string; reason: string }>;
    };
    expect(body.succeeded).toHaveLength(0);
    expect(body.failed).toHaveLength(1);
    expect(body.failed[0]?.id).toBe(a.key);
    expect(body.failed[0]?.reason).toContain("Work item not found");

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, a.key));
    expect(row?.assigneeId).toBeNull();
  });

  it("#499: bulk no-op assignment on an archived project is reported as failed", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const target = await addPersonOnRoster(project.id);
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Already assigned",
    });
    const { key } = (await created.json()) as { key: string };

    const initial = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [key],
      operation: "assign",
      assigneeId: target.id,
    });
    expect(initial.status).toBe(200);

    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [key],
      operation: "assign",
      assigneeId: target.id,
    });
    const body = (await response.json()) as {
      succeeded: string[];
      failed: Array<{ id: string; reason: string }>;
    };
    expect(body.succeeded).toHaveLength(0);
    expect(body.failed).toHaveLength(1);
    expect(body.failed[0]?.id).toBe(key);
    expect(body.failed[0]?.reason).toContain("Work item not found");

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(row?.assigneeId).toBe(target.id);
  });

  it("writes one bulk.performed audit summary row", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A",
      })
    ).json()) as { key: string };

    await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key],
      operation: "set_priority",
      priority: "high",
    });

    const summaryRows = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "bulk.performed"));
    expect(summaryRows).toHaveLength(1);
  });

  it("supports bulk set_priority and archive per item with per-item and summary audit rows (WI-24..WI-27)", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const a = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Item A",
      })
    ).json()) as { key: string };
    const b = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Item B",
      })
    ).json()) as { key: string };

    const priorityResp = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key, b.key],
      operation: "set_priority",
      priority: "urgent",
    });
    expect(priorityResp.status).toBe(200);
    const priorityBody = (await priorityResp.json()) as {
      succeeded: string[];
      failed: Array<{ id: string; reason: string }>;
    };
    expect(priorityBody.succeeded).toEqual([a.key, b.key]);
    expect(priorityBody.failed).toHaveLength(0);

    const [rowAAfterPriority] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, a.key));
    expect(rowAAfterPriority?.priority).toBe("urgent");

    const archiveResp = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [a.key],
      operation: "archive",
    });
    expect(archiveResp.status).toBe(200);
    const archiveBody = (await archiveResp.json()) as {
      succeeded: string[];
      failed: Array<{ id: string; reason: string }>;
    };
    expect(archiveBody.succeeded).toEqual([a.key]);

    const [rowAAfterArchive] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, a.key));
    expect(rowAAfterArchive?.archivedAt).not.toBeNull();
  });
  it("bulk label add/remove preserves unrelated links, validates target scope, and audits each success once", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Bulk labels",
    });
    expect(created.status).toBe(200);
    const item = (await created.json()) as { id: string; key: string };
    const [existing, added] = await db
      .insert(schema.labelTable)
      .values([
        {
          name: "Existing",
          color: "#123456",
          workspaceId: creator.workspace.id,
        },
        {
          name: "Added",
          color: "#654321",
          workspaceId: creator.workspace.id,
          projectId: project.id,
        },
      ])
      .returning();
    if (!existing || !added) throw new Error("Missing labels");
    await db
      .insert(schema.workItemLabelTable)
      .values({ workItemId: item.id, labelId: existing.id });
    const body = {
      workspaceId: creator.workspace.id,
      workItemKeys: [item.key, item.key],
    };
    const add = await bulkRequest(app, {
      ...body,
      operation: "add_label",
      labelId: added.id,
    });
    expect(await add.json()).toEqual({ succeeded: [item.key], failed: [] });
    const assigned = () =>
      db
        .select()
        .from(schema.workItemLabelTable)
        .where(eq(schema.workItemLabelTable.workItemId, item.id));
    expect((await assigned()).map((row) => row.labelId).sort()).toEqual(
      [existing.id, added.id].sort(),
    );
    const remove = await bulkRequest(app, {
      ...body,
      operation: "remove_label",
      labelId: added.id,
    });
    expect(await remove.json()).toEqual({ succeeded: [item.key], failed: [] });
    expect((await assigned()).map((row) => row.labelId)).toEqual([existing.id]);
    for (const operation of ["add_label", "remove_label"]) {
      const missing = await bulkRequest(app, {
        ...body,
        operation,
        labelId: "missing-label",
      });
      expect(await missing.json()).toEqual({
        succeeded: [],
        failed: [{ id: item.key, reason: "Label unavailable" }],
      });
    }
    const audits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, item.id));
    expect(
      audits.filter((row) => row.action === "work_item.updated"),
    ).toHaveLength(2);
    const summary = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "bulk.performed"));
    expect(summary).toHaveLength(4);
  });

  it("bulk due date writes real UTC values, clears them, and preserves per-item partial success", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Dated bulk item",
    });
    expect(created.status).toBe(200);
    const item = (await created.json()) as { id: string; key: string };
    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [item.key, "MISSING-1"],
      operation: "set_due_date",
      dueDate: "2026-10-29T10:30:00+06:30",
    });
    expect(await response.json()).toEqual({
      succeeded: [item.key],
      failed: [{ id: "MISSING-1", reason: "Work item not found" }],
    });
    const read = async () =>
      (
        await db
          .select()
          .from(schema.workItemTable)
          .where(eq(schema.workItemTable.id, item.id))
      )[0];
    expect((await read())?.dueDate).toEqual(new Date("2026-10-29T04:00:00Z"));
    await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [item.key],
      operation: "set_due_date",
      dueDate: null,
    });
    expect((await read())?.dueDate).toBeNull();
    const activity = await db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.workItemId, item.id));
    expect(activity.filter((row) => row.field === "due_date")).toHaveLength(2);
  });

  it("confirmed bulk reassign uses the submitted holder and does not overwrite a concurrent holder", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const previous = await addPersonOnRoster(project.id);
    const target = await addPersonOnRoster(project.id);
    const concurrent = await addPersonOnRoster(project.id);
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const items = [] as Array<{ id: string; key: string }>;
    for (const title of ["Confirmed", "Changed meanwhile"]) {
      const created = await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title,
      });
      expect(created.status).toBe(200);
      items.push((await created.json()) as { id: string; key: string });
    }
    const [confirmed, changed] = items;
    if (!confirmed || !changed) throw new Error("Missing test items");
    await db
      .update(schema.workItemTable)
      .set({ assigneeId: previous.id })
      .where(eq(schema.workItemTable.id, confirmed.id));
    await db
      .update(schema.workItemTable)
      .set({ assigneeId: concurrent.id })
      .where(eq(schema.workItemTable.id, changed.id));
    const unconfirmed = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: items.map((item) => item.key),
      operation: "assign",
      assigneeId: target.id,
    });
    const unconfirmedResult = (await unconfirmed.json()) as {
      succeeded: string[];
      failed: unknown[];
    };
    expect(unconfirmedResult.succeeded).toEqual([]);
    expect(unconfirmedResult.failed).toHaveLength(2);
    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: items.map((item) => item.key),
      operation: "assign",
      assigneeId: target.id,
      expectedCurrentAssigneeIds: Object.fromEntries(
        items.map((item) => [item.key, previous.id]),
      ),
    });
    const result = (await response.json()) as {
      succeeded: string[];
      failed: Array<{ id: string }>;
    };
    expect(result.succeeded).toEqual([confirmed.key]);
    expect(result.failed.map((item) => item.id)).toEqual([changed.key]);
    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows.find((row) => row.id === confirmed.id)?.assigneeId).toBe(
      target.id,
    );
    expect(rows.find((row) => row.id === changed.id)?.assigneeId).toBe(
      concurrent.id,
    );
  });
  it("rejects foreign, other-project and task-instance catalogue targets identically even for remove-noop", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const foreign = await createWorkspaceMember({ role: "admin" });
    const { project: otherProject } = await createProjectFixture({
      workspaceId: creator.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Legacy labelled task",
        number: 1,
        status: "to-do",
        userId: creator.user.id,
      })
      .returning();
    if (!task) throw new Error("Missing task fixture");
    const labels = await db
      .insert(schema.labelTable)
      .values([
        {
          name: "Foreign catalogue",
          color: "#123456",
          workspaceId: foreign.workspace.id,
        },
        {
          name: "Other project",
          color: "#123456",
          workspaceId: creator.workspace.id,
          projectId: otherProject.id,
        },
        {
          name: "Task copy",
          color: "#123456",
          workspaceId: creator.workspace.id,
          taskId: task.id,
        },
      ])
      .returning();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Catalogue isolation",
    });
    expect(created.status).toBe(200);
    const item = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };
    for (const operation of ["add_label", "remove_label"]) {
      for (const labelId of [
        ...labels.map((label) => label.id),
        "missing-label",
      ]) {
        const result = await bulkRequest(app, {
          workspaceId: creator.workspace.id,
          workItemKeys: [item.key],
          operation,
          labelId,
        });
        expect(await result.json()).toEqual({
          succeeded: [],
          failed: [{ id: item.key, reason: "Label unavailable" }],
        });
      }
    }
    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, item.id));
    expect(after?.version).toBe(item.version);
    expect(
      await db
        .select()
        .from(schema.workItemLabelTable)
        .where(eq(schema.workItemLabelTable.workItemId, item.id)),
    ).toEqual([]);
  });

  it("concurrent bulk label additions retain both links and create no duplicate join rows", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Concurrent labels",
    });
    expect(created.status).toBe(200);
    const item = (await created.json()) as { id: string; key: string };
    const labels = await db
      .insert(schema.labelTable)
      .values([
        {
          name: "Concurrent A",
          color: "#123456",
          workspaceId: creator.workspace.id,
        },
        {
          name: "Concurrent B",
          color: "#654321",
          workspaceId: creator.workspace.id,
        },
      ])
      .returning();
    const results = await Promise.all(
      labels
        .flatMap((label) => [label, label])
        .map((label) =>
          bulkRequest(app, {
            workspaceId: creator.workspace.id,
            workItemKeys: [item.key],
            operation: "add_label",
            labelId: label.id,
          }),
        ),
    );
    for (const result of results)
      expect(await result.json()).toEqual({
        succeeded: [item.key],
        failed: [],
      });
    const links = await db
      .select()
      .from(schema.workItemLabelTable)
      .where(eq(schema.workItemLabelTable.workItemId, item.id));
    expect(links.map((link) => link.labelId).sort()).toEqual(
      labels.map((label) => label.id).sort(),
    );
    const audits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, item.id));
    expect(
      audits.filter((row) => row.action === "work_item.updated"),
    ).toHaveLength(4);
  });

  it.each(["add_label", "remove_label", "set_due_date"])(
    "refuses bulk %s without update authority",
    async (operation) => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const created = await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Permission test",
      });
      const item = (await created.json()) as { id: string; key: string };
      const viewer = await addWorkspaceMember(creator.workspace.id, "viewer");
      mockAuthenticatedSession(viewer);
      const result = await bulkRequest(app, {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation,
        labelId: "unavailable",
        dueDate: null,
      });
      expect(result.status).toBe(403);
      const [after] = await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, item.id));
      expect(after?.dueDate).toBeNull();
    },
  );
  it("rejects unsafe and incomplete captured-holder maps at the HTTP boundary before any write", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const target = await addPersonOnRoster(project.id);
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Map boundary",
    });
    expect(created.status).toBe(200);
    const item = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };
    const unsafe = JSON.parse('{"__proto__":null}') as Record<string, null>;
    unsafe[item.key] = null;
    for (const map of [{}, { [item.key]: null, "OTHER-1": null }, unsafe]) {
      const result = await bulkRequest(app, {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "assign",
        assigneeId: target.id,
        expectedCurrentAssigneeIds: map,
      });
      expect(result.status).toBe(400);
    }
    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, item.id));
    expect(after?.assigneeId).toBeNull();
    expect(after?.version).toBe(item.version);
    const summaries = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "bulk.performed"));
    expect(summaries).toEqual([]);
  });
  it("enforces stored API-key update ceiling for new bulk field operations", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Credential ceiling",
    });
    const item = (await created.json()) as { id: string; key: string };
    const [label] = await db
      .insert(schema.labelTable)
      .values({
        workspaceId: creator.workspace.id,
        name: "API catalogue",
        color: "#123456",
      })
      .returning();
    if (!label) throw new Error("Missing label");
    const readKey = await makeApiKey(creator.user.id, { work_item: ["read"] });
    const writeKey = await makeApiKey(creator.user.id, {
      work_item: ["read", "update"],
    });
    mockAnonymousSession();
    for (const operation of ["add_label", "remove_label", "set_due_date"]) {
      const request = (key: string) =>
        app.request("/api/work-items/bulk", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": key },
          body: JSON.stringify({
            workspaceId: creator.workspace.id,
            workItemKeys: [item.key],
            operation,
            labelId: label.id,
            dueDate: "2026-10-29T00:00:00Z",
          }),
        });
      expect((await request(readKey)).status).toBe(403);
      const allowed = await request(writeKey);
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toEqual({
        succeeded: [item.key],
        failed: [],
      });
    }
  });
  it("bulk add retains the canonical 100-label bound without preventing removals", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Label bound",
    });
    const item = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };
    const labels = await db
      .insert(schema.labelTable)
      .values(
        Array.from({ length: 101 }, (_, index) => ({
          workspaceId: creator.workspace.id,
          name: `Bound ${index}`,
          color: "#123456",
        })),
      )
      .returning();
    const target = labels[100];
    if (!target) throw new Error("Missing final label");
    await db
      .insert(schema.workItemLabelTable)
      .values(
        labels
          .slice(0, 100)
          .map((label) => ({ workItemId: item.id, labelId: label.id })),
      );
    const result = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [item.key],
      operation: "add_label",
      labelId: target.id,
    });
    expect(await result.json()).toEqual({
      succeeded: [],
      failed: [
        { id: item.key, reason: "A work item may have at most 100 labels" },
      ],
    });
    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, item.id));
    expect(after?.version).toBe(item.version);
    const removal = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [item.key],
      operation: "remove_label",
      labelId: labels[0]?.id,
    });
    expect(await removal.json()).toEqual({ succeeded: [item.key], failed: [] });
    expect(
      await db
        .select()
        .from(schema.workItemLabelTable)
        .where(eq(schema.workItemLabelTable.workItemId, item.id)),
    ).toHaveLength(99);
  });

  it("publishes bulk holder capture, label and due-date inputs in OpenAPI", async () => {
    const { app } = createApp();
    const response = await app.request("/api/openapi");
    expect(response.status).toBe(200);
    const specification = (await response.json()) as {
      paths: Record<
        string,
        {
          post?: {
            requestBody?: {
              content: Record<
                string,
                { schema: { properties: Record<string, unknown> } }
              >;
            };
          };
        }
      >;
    };
    const properties =
      specification.paths["/work-items/bulk"]?.post?.requestBody?.content[
        "application/json"
      ]?.schema.properties;
    expect(properties).toHaveProperty("expectedCurrentAssigneeIds");
    expect(properties).toHaveProperty("labelId");
    expect(properties).toHaveProperty("dueDate");
  });

  it("bulk archive records the outbox row and publishes the realtime hint for each archived item (P-26)", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const first = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Bulk archive one",
      })
    ).json()) as { id: string; key: string };
    const second = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Bulk archive two",
      })
    ).json()) as { id: string; key: string };

    const hintSpy = vi.spyOn(realtime, "broadcastNativeWorkItemHint");
    const archive = () =>
      bulkRequest(
        app,
        {
          workspaceId: creator.workspace.id,
          workItemKeys: [first.key, second.key],
          operation: "archive",
        },
        { "idempotency-key": "replay-archive" },
      );
    const response = await archive();
    const archived = { succeeded: [first.key, second.key], failed: [] };
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(archived);
    const replay = await archive();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(archived);

    const outbox = await db
      .select()
      .from(schema.outboxTable)
      .where(eq(schema.outboxTable.kind, "work_item.updated"));
    expect(outbox).toHaveLength(2);
    for (const key of [first.key, second.key]) {
      expect(
        outbox.some((entry) => {
          const envelope = entry.payload as {
            payload?: { key?: string; changes?: Array<{ field?: string }> };
          };
          return (
            envelope.payload?.key === key &&
            envelope.payload?.changes?.some(
              (change) => change.field === "archived_at",
            )
          );
        }),
      ).toBe(true);
      expect(hintSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: project.id,
          key,
          eventType: "work_item.updated",
          customerVisible: false,
        }),
      );
    }
  });

  it("allows workspace member with project-lead on Project A and enforces project-member denial on Project B", async () => {
    const {
      creator,
      project: projectA,
      type,
    } = await setupProjectWithDefaultState();
    const { project: projectB } = await createProjectFixture({
      workspaceId: creator.workspace.id,
    });
    await grantWorkItemProjectAccess(creator.user.id, projectB.id);
    const typeB = await makeWorkItemType(creator.workspace.id);
    await makeDefaultState(creator.workspace.id, projectB.id);
    await ensureCreationWorkflow({
      workspaceId: creator.workspace.id,
      projectId: projectB.id,
      typeId: typeB.id,
    });

    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, projectA.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await grantProjectRole(memberUser.id, projectB.id, [
      ...BUILT_IN_ROLES.member.capabilities,
    ]);
    const assigneeA = await addPersonOnRoster(projectA.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const itemA = (await (
      await createWorkItemRequest(app, projectA.id, {
        typeId: type.id,
        title: "Lead project item",
      })
    ).json()) as { key: string };
    const itemB = (await (
      await createWorkItemRequest(app, projectB.id, {
        typeId: typeB.id,
        title: "Member project item",
      })
    ).json()) as { key: string };

    mockAuthenticatedSession(memberUser);
    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [itemA.key, itemB.key],
      operation: "assign",
      assigneeId: assigneeA.id,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      succeeded: [itemA.key],
      failed: [{ id: itemB.key, reason: "Insufficient permissions" }],
    });

    const [rowA] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, itemA.key));
    const [rowB] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, itemB.key));
    expect(rowA?.assigneeId).toBe(assigneeA.id);
    expect(rowB?.assigneeId).toBeNull();
  });

  it("refuses bulk assign 403 for a plain workspace member with no project-lead grant, and for project-lead in another workspace", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const otherWorld = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.member.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Bulk member denial",
      })
    ).json()) as { key: string };

    mockAuthenticatedSession(memberUser);
    const plainDenied = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [item.key],
      operation: "assign",
      assigneeId: assignee.id,
    });
    expect(plainDenied.status).toBe(403);

    // Promote the same user to project-lead ONLY in a second workspace.
    const now = new Date();
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: otherWorld.creator.workspace.id,
      userId: memberUser.id,
      role: "member",
      joinedAt: now,
    });
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId: otherWorld.creator.workspace.id,
      role: "member",
      permission: JSON.stringify({}),
      isSystem: true,
      createdAt: now,
      updatedAt: now,
    });
    await grantProjectRole(memberUser.id, otherWorld.project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);

    const crossWorkspaceDenied = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [item.key],
      operation: "assign",
      assigneeId: assignee.id,
    });
    expect(crossWorkspaceDenied.status).toBe(403);
  });

  it("refuses bulk assign 403 Insufficient API key scope for project-lead when the key lacks work_item:assign", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Bulk key scope",
      })
    ).json()) as { key: string };

    const updateOnlyKey = await makeApiKey(memberUser.id, {
      project: ["read"],
      work_item: ["read", "update"],
    });
    mockAnonymousSession();
    const response = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": updateOnlyKey },
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Insufficient API key scope");
  });

  it("refuses bulk assign 403 when workspace_member rows are duplicated even with project-lead", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: creator.workspace.id,
      userId: memberUser.id,
      role: "member",
      joinedAt: new Date(),
    });
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Bulk duplicate member",
      })
    ).json()) as { key: string };

    mockAuthenticatedSession(memberUser);
    const response = await bulkRequest(app, {
      workspaceId: creator.workspace.id,
      workItemKeys: [item.key],
      operation: "assign",
      assigneeId: assignee.id,
    });
    expect(response.status).toBe(403);
  });

  it("MC-7: allows MCP bulk assignment up to 50 unique keys and returns a pending action above 50", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const itemWithinLimit = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "MCP bulk <= 50",
      })
    ).json()) as { id: string; key: string };
    const itemOverLimit = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "MCP bulk > 50",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });

    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP project lead bulk assign",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const withinLimit = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          itemWithinLimit.key,
          ...Array.from({ length: 49 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      {
        "x-api-key": mcpKey.key,
        "idempotency-key": randomUUID(),
      },
    );
    expect(withinLimit.status).toBe(200);
    const withinBody = (await withinLimit.json()) as {
      succeeded: string[];
      failed: Array<{ id: string; reason: string }>;
    };
    expect(withinBody.succeeded).toEqual([itemWithinLimit.key]);
    expect(withinBody.failed).toHaveLength(49);

    const assignAudits = await db
      .select({
        action: schema.auditLogTable.action,
        after: schema.auditLogTable.after,
      })
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, itemWithinLimit.id));
    expect(
      assignAudits.find((row) => row.action === "work_item.assigned"),
    ).toMatchObject({
      action: "work_item.assigned",
      after: { assigneeId: assignee.id, origin: "mcp" },
    });

    // MC-7: above 50 targets from an MCP key the route does not write -- it opens a
    // pending action (202) the key's owner approves in the agent UI.
    const overLimit = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          itemOverLimit.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      {
        "x-api-key": mcpKey.key,
        "idempotency-key": randomUUID(),
      },
    );
    expect(overLimit.status).toBe(202);
    const pending = (await overLimit.json()) as {
      pendingActionId: string;
      action: string;
      confirmation: string;
      approveUrl: string;
    };
    expect(pending.action).toBe("mcp_destructive");
    expect(pending.confirmation).toBe("click");
    expect(pending.pendingActionId).toBeTruthy();

    // Zero writes before approval, and the pending row names only the eligible
    // target (the fifty missing keys land in the summary's `failed`).
    const [unchanged] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, itemOverLimit.key));
    expect(unchanged?.assigneeId).toBeNull();
    const [pendingRow] = await db
      .select()
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, pending.pendingActionId));
    expect(pendingRow).toMatchObject({
      action: "mcp_destructive",
      targetType: "work_item_bulk_assign",
      routeKey: "POST /api/work-items/bulk",
      targetIds: [itemOverLimit.key],
      origin: "mcp",
      credentialType: "api_key",
      state: "pending",
      confirmationRequired: "click",
    });

    // The key owner's own session approves; the eligible item is assigned and the
    // missing keys report their request-time failures.
    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const approved = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(approved.status).toBe(200);
    const approval = (await approved.json()) as {
      result?: { succeeded: string[]; failed: Array<{ id: string }> };
    };
    expect(approval.result?.succeeded).toEqual([itemOverLimit.key]);
    expect(approval.result?.failed).toHaveLength(50);

    const [assigned] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, itemOverLimit.key));
    expect(assigned?.assigneeId).toBe(assignee.id);

    const bulkAudits = await db
      .select({ action: schema.auditLogTable.action })
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "bulk.performed"));
    expect(bulkAudits.length).toBeGreaterThan(0);
  });

  it("MC-7: does not leak a cross-tenant assignee's name into the stored summary", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);

    // A named person on a different workspace's roster: the id is guessable but the
    // name must never reach this tenant's stored (or returned) summary.
    const foreign = await createWorkspaceMember({ role: "admin" });
    const { project: foreignProject } = await createProjectFixture({
      workspaceId: foreign.workspace.id,
    });
    const foreignUserId = `user-${randomUUID()}`;
    const [foreignUser] = await db
      .insert(schema.userTable)
      .values({
        id: foreignUserId,
        email: `${foreignUserId}@example.com`,
        emailVerified: true,
        name: "Foreign Tenant Person",
      })
      .returning();
    if (!foreignUser) throw new Error("foreign user");
    const [foreignPerson] = await db
      .insert(schema.personTable)
      .values({
        organisationId: foreign.workspace.organisationId,
        userId: foreignUser.id,
        side: "staff",
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    if (!foreignPerson) throw new Error("foreign person");
    const [foreignRole] = await db
      .insert(schema.roleTable)
      .values({
        scope: "project",
        key: `role-${randomUUID()}`,
        name: "Foreign Member",
        rank: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    if (!foreignRole) throw new Error("foreign role");
    await db.insert(schema.membershipTable).values({
      personId: foreignPerson.id,
      scope: "project",
      scopeId: foreignProject.id,
      roleId: foreignRole.id,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Cross-tenant assignee",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP cross-tenant assignee",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const response = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: foreignPerson.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(response.status).toBe(202);
    const pending = (await response.json()) as {
      pendingActionId: string;
      summary: Record<string, unknown>;
    };
    const assignee = pending.summary.assignee as {
      personId: string;
      name: string | null;
    };
    expect(assignee.personId).toBe(foreignPerson.id);
    expect(assignee.name).toBeNull();

    const [pendingRow] = await db
      .select({ summary: schema.pendingActionTable.payloadSummary })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, pending.pendingActionId));
    expect(JSON.stringify(pendingRow?.summary)).not.toContain(
      "Foreign Tenant Person",
    );
  });

  it("MC-7: redacts the stored summary on polling once the requester loses reach", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Reach-revoked target",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP reach revoke",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as { pendingActionId: string };

    // While the requester still reaches the project the stored titles stay readable.
    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const visible = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}`,
    );
    expect(visible.status).toBe(200);
    const visibleBody = (await visible.json()) as {
      summary: Record<string, unknown>;
      targetIds: string[];
    };
    expect(visibleBody.summary.redacted).toBeUndefined();
    expect(visibleBody.targetIds).toEqual([item.key]);

    // Revoke the requester's project role: the same row now answers with titles and
    // target ids stripped rather than leaking what they can no longer read.
    const [memberPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, memberUser.id));
    if (!memberPerson) throw new Error("member person");
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, memberPerson.id),
          eq(schema.membershipTable.scope, "project"),
        ),
      );

    const hidden = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}`,
    );
    expect(hidden.status).toBe(200);
    const hiddenBody = (await hidden.json()) as {
      summary: Record<string, unknown>;
      targetIds: string[];
      approvalSupported: boolean;
    };
    expect(hiddenBody.summary).toMatchObject({
      redacted: true,
      targetCount: 1,
    });
    expect(JSON.stringify(hiddenBody.summary)).not.toContain(
      "Reach-revoked target",
    );
    expect(hiddenBody.targetIds).toEqual([]);
    expect(hiddenBody.approvalSupported).toBe(false);
  });

  it("MC-7: refuses approval with 409 when a target was modified after the request (PA-6)", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Stale approval target",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP stale target",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as { pendingActionId: string };

    // A concurrent edit after the request bumps the target's version.
    await db
      .update(schema.workItemTable)
      .set({ version: sql`${schema.workItemTable.version} + 1` })
      .where(eq(schema.workItemTable.key, item.key));

    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const approved = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(approved.status).toBe(409);
    expect(await approved.text()).toContain("pending_action_target_changed");

    const [invalidatedRow] = await db
      .select({
        state: schema.pendingActionTable.state,
        reason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, pending.pendingActionId));
    expect(invalidatedRow).toMatchObject({
      state: "invalidated",
      reason: "version_changed",
    });

    const [unchanged] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, item.key));
    expect(unchanged?.assigneeId).toBeNull();
  });

  it("MC-7: concurrent version bump during approval is rejected with 409 (PA-6)", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Concurrent version bump target",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP concurrent bump",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as { pendingActionId: string };

    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);

    let lockAcquired!: () => void;
    const lockAcquiredPromise = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    let releaseConcurrentTx!: () => void;
    const releaseConcurrentTxPromise = new Promise<void>((resolve) => {
      releaseConcurrentTx = resolve;
    });

    const concurrentEdit = db.transaction(async (tx) => {
      await tx
        .update(schema.workItemTable)
        .set({ version: sql`${schema.workItemTable.version} + 1` })
        .where(eq(schema.workItemTable.key, item.key));
      lockAcquired();
      await releaseConcurrentTxPromise;
    });

    await lockAcquiredPromise;
    const approvalPromise = app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    // Give the approval transaction time to block on the FOR UPDATE lock on work_item,
    // then commit the concurrent version bump.
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseConcurrentTx();

    const [, approved] = await Promise.all([concurrentEdit, approvalPromise]);
    expect(approved.status).toBe(409);
    expect(await approved.text()).toContain("pending_action_target_changed");

    const [invalidatedRow] = await db
      .select({
        state: schema.pendingActionTable.state,
        reason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, pending.pendingActionId));
    expect(invalidatedRow).toMatchObject({
      state: "invalidated",
      reason: "version_changed",
    });

    const [unchanged] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, item.key));
    expect(unchanged?.assigneeId).toBeNull();
  });

  it("MC-7: does not disclose an assignee rostered only in an unrelated project, and hides name once removed from target roster", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const { project: unrelatedProject } = await createProjectFixture({
      workspaceId: creator.workspace.id,
    });
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const addNamedPersonOnRoster = async (projectId: string, name: string) => {
      const uid = `user-${randomUUID()}`;
      const [u] = await db
        .insert(schema.userTable)
        .values({
          id: uid,
          email: `${uid}@example.com`,
          emailVerified: true,
          name,
        })
        .returning();
      if (!u) throw new Error("user");
      const [p] = await db
        .insert(schema.personTable)
        .values({
          organisationId: creator.workspace.organisationId,
          userId: u.id,
          side: "staff",
          active: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      if (!p) throw new Error("person");
      await grantProjectRole(u.id, projectId, [
        ...BUILT_IN_ROLES.member.capabilities,
      ]);
      return p;
    };

    const unrelatedAssignee = await addNamedPersonOnRoster(
      unrelatedProject.id,
      "Unrelated Project Person",
    );
    const targetAssignee = await addNamedPersonOnRoster(
      project.id,
      "Target Project Person",
    );

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Roster-scoped assignee target",
      })
    ).json()) as { key: string };
    const item2 = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Roster-scoped assignee target 2",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP roster scope",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const offRoster = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: unrelatedAssignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(offRoster.status).toBe(202);
    const offRosterBody = (await offRoster.json()) as {
      pendingActionId: string;
      summary: { assignee: { personId: string; name: string | null } };
    };
    expect(offRosterBody.summary.assignee).toEqual({
      personId: unrelatedAssignee.id,
      name: null,
    });

    mockAnonymousSession();
    const onRoster = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item2.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: targetAssignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(onRoster.status).toBe(202);
    const onRosterBody = (await onRoster.json()) as {
      pendingActionId: string;
      summary: { assignee: { personId: string; name: string | null } };
    };
    expect(onRosterBody.summary.assignee.name).not.toBeNull();

    // Remove targetAssignee from project roster: live GET must now return name: null.
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, targetAssignee.id),
          eq(schema.membershipTable.scope, "project"),
          eq(schema.membershipTable.scopeId, project.id),
        ),
      );

    mockAuthenticatedSession(memberUser);
    const polled = await app.request(
      `/api/me/pending-actions/${onRosterBody.pendingActionId}`,
    );
    expect(polled.status).toBe(200);
    const polledBody = (await polled.json()) as {
      summary: { assignee: { personId: string; name: string | null } };
    };
    expect(polledBody.summary.assignee).toEqual({
      personId: targetAssignee.id,
      name: null,
    });
  });

  it("MC-7: idempotent replay revalidates and redacts summary when requester lost target project access", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Secret Replay Title",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP idempotent replay",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    const idemKey = randomUUID();
    const payload = {
      workspaceId: creator.workspace.id,
      workItemKeys: [
        item.key,
        ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
      ],
      operation: "assign" as const,
      assigneeId: assignee.id,
    };

    mockAnonymousSession();
    const first = await bulkRequest(app, payload, {
      "x-api-key": mcpKey.key,
      "idempotency-key": idemKey,
    });
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as {
      pendingActionId: string;
      summary: Record<string, unknown>;
    };
    expect(JSON.stringify(firstBody.summary)).toContain("Secret Replay Title");

    // Revoke requester's project role, while workspace membership remains so route-level
    // workspace:work_item:read still passes.
    const [memberPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, memberUser.id));
    if (!memberPerson) throw new Error("member person");
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, memberPerson.id),
          eq(schema.membershipTable.scope, "project"),
        ),
      );

    const replay = await bulkRequest(app, payload, {
      "x-api-key": mcpKey.key,
      "idempotency-key": idemKey,
    });
    expect(replay.status).toBe(202);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const replayBody = (await replay.json()) as {
      pendingActionId: string;
      summary: Record<string, unknown>;
    };
    expect(replayBody.pendingActionId).toBe(firstBody.pendingActionId);
    expect(replayBody.summary).toMatchObject({
      redacted: true,
      targetCount: 1,
    });
    expect(JSON.stringify(replayBody.summary)).not.toContain(
      "Secret Replay Title",
    );
  });

  it("MC-7: MCP-key polling preserves summary and execution results when key holds work_item:read", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "MCP Pollable Target",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP poll results",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as { pendingActionId: string };

    // Poll list and detail using the MCP key itself (no browser session).
    const listed = await app.request("/api/me/pending-actions", {
      headers: { "x-api-key": mcpKey.key },
    });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as {
      data: Array<{
        id: string;
        summary: Record<string, unknown>;
        targetIds: string[];
      }>;
    };
    const listedItem = listedBody.data.find(
      (d) => d.id === pending.pendingActionId,
    );
    expect(listedItem?.summary.redacted).toBeUndefined();
    expect(listedItem?.targetIds).toEqual([item.key]);

    // Approve as human session, then poll detail using the MCP key to see execution results.
    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const approved = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(approved.status).toBe(200);

    mockAnonymousSession();
    const polled = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}`,
      { headers: { "x-api-key": mcpKey.key } },
    );
    expect(polled.status).toBe(200);
    const polledBody = (await polled.json()) as {
      state: string;
      summary: {
        redacted?: boolean;
        result?: {
          succeeded: string[];
          failed: Array<{ id: string; reason: string }>;
        };
      };
      targetIds: string[];
    };
    expect(polledBody.state).toBe("executed");
    expect(polledBody.summary.redacted).toBeUndefined();
    expect(polledBody.summary.result?.succeeded).toEqual([item.key]);
    expect(polledBody.targetIds).toEqual([item.key]);
  });

  it("MC-7: excludes archived-project items at request time so valid items in the same batch can be approved", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const { project: archivedProject } = await createProjectFixture({
      workspaceId: creator.workspace.id,
    });
    const archivedState = await makeDefaultState(
      creator.workspace.id,
      archivedProject.id,
    );
    await ensureCreationWorkflow({
      workspaceId: creator.workspace.id,
      projectId: archivedProject.id,
      typeId: type.id,
    });
    await grantWorkItemProjectAccess(creator.user.id, archivedProject.id);
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await grantProjectRole(memberUser.id, archivedProject.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const liveItem = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Live project item",
      })
    ).json()) as { key: string };
    const archivedKey = `ARC-${randomUUID().slice(0, 8)}`;
    const now = new Date();
    const [creatorPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, creator.user.id));
    if (!creatorPerson) throw new Error("creator person");
    await db.insert(schema.workItemTable).values({
      workspaceId: creator.workspace.id,
      projectId: archivedProject.id,
      typeId: type.id,
      stateId: archivedState.id,
      key: archivedKey,
      number: 1,
      title: "Archived project item",
      requesterId: creatorPerson.id,
      createdAt: now,
      updatedAt: now,
    });
    const archivedItem = { key: archivedKey };

    // Archive the second project before the bulk request is made.
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, archivedProject.id));

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP archived project exclusion",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          liveItem.key,
          archivedItem.key,
          ...Array.from({ length: 49 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as {
      pendingActionId: string;
      summary: {
        redacted?: boolean;
        failed: Array<{ id: string; reason: string }>;
      };
    };
    expect(pending.summary.redacted).toBeUndefined();
    expect(
      pending.summary.failed.find((f) => f.id === archivedItem.key),
    ).toEqual({
      id: archivedItem.key,
      reason: "Work item not found",
    });

    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const approved = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(approved.status).toBe(200);
    const [assignedLive] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, liveItem.key));
    expect(assignedLive?.assigneeId).toBe(assignee.id);
  });

  it("MC-7: concurrent reparent revoking inherited project-lead authority blocks approval", async () => {
    const {
      creator,
      project: parentProject,
      type,
    } = await setupProjectWithDefaultState();
    const { project: childProject } = await createProjectFixture({
      workspaceId: creator.workspace.id,
    });
    await db
      .update(schema.projectTable)
      .set({ parentId: parentProject.id })
      .where(eq(schema.projectTable.id, childProject.id));
    const childState = await makeDefaultState(
      creator.workspace.id,
      childProject.id,
    );

    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    // Grant lead only on parentProject; childProject inherits it via parentId.
    await grantProjectRole(memberUser.id, parentProject.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(childProject.id);

    const [creatorPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, creator.user.id));
    if (!creatorPerson) throw new Error("creator person");

    const childKey = `CHD-${randomUUID().slice(0, 8)}`;
    const now = new Date();
    await db.insert(schema.workItemTable).values({
      workspaceId: creator.workspace.id,
      projectId: childProject.id,
      typeId: type.id,
      stateId: childState.id,
      key: childKey,
      number: 1,
      title: "Inherited authority target",
      requesterId: creatorPerson.id,
      createdAt: now,
      updatedAt: now,
    });

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP inherited lead",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const { app } = createApp();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          childKey,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as { pendingActionId: string };

    // Concurrent reparent detaches childProject from parentProject while holding hierarchy lock.
    let lockAcquired!: () => void;
    const lockAcquiredPromise = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    let releaseReparent!: () => void;
    const releaseReparentPromise = new Promise<void>((resolve) => {
      releaseReparent = resolve;
    });

    const concurrentReparent = db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(1527, hashtext(${creator.workspace.id}))`,
      );
      await tx
        .update(schema.projectTable)
        .set({ parentId: null })
        .where(eq(schema.projectTable.id, childProject.id));
      lockAcquired();
      await releaseReparentPromise;
    });

    await lockAcquiredPromise;
    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const approvalPromise = app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseReparent();

    const [, approved] = await Promise.all([
      concurrentReparent,
      approvalPromise,
    ]);
    expect(approved.status).toBe(409);
    expect(await approved.text()).toContain("pending_action_target_changed");

    const [invalidatedRow] = await db
      .select({
        state: schema.pendingActionTable.state,
        reason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, pending.pendingActionId));
    expect(invalidatedRow).toMatchObject({
      state: "invalidated",
      reason: "reach_lost",
    });

    const [unchanged] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, childKey));
    expect(unchanged?.assigneeId).toBeNull();
  });

  it("MC-7: idempotent replay of 200 approval redacts result once requester loses project reach", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Approval replay redaction target",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP approval replay",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as { pendingActionId: string };

    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const approveIdemKey = randomUUID();
    const firstApprove = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": approveIdemKey,
        },
        body: JSON.stringify({}),
      },
    );
    expect(firstApprove.status).toBe(200);
    const firstBody = (await firstApprove.json()) as {
      id: string;
      state: string;
      result?: { succeeded: string[] };
    };
    expect(firstBody.result?.succeeded).toEqual([item.key]);

    // Revoke requester's project role; replaying the 200 approval must strip `result`.
    const [memberPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, memberUser.id));
    if (!memberPerson) throw new Error("member person");
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, memberPerson.id),
          eq(schema.membershipTable.scope, "project"),
        ),
      );

    const replayApprove = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": approveIdemKey,
        },
        body: JSON.stringify({}),
      },
    );
    expect(replayApprove.status).toBe(200);
    expect(replayApprove.headers.get("idempotent-replayed")).toBe("true");
    const replayBody = (await replayApprove.json()) as {
      id: string;
      state: string;
      result?: unknown;
    };
    expect(replayBody.id).toBe(pending.pendingActionId);
    expect(replayBody.state).toBe("executed");
    expect(replayBody.result).toBeUndefined();
  });

  it("MC-7: redacts summary on read after workspace membership is removed even if a project role remains", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Workspace removal redaction target",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP workspace removal",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as { pendingActionId: string };

    // Remove workspace_user row while leaving the project membership intact.
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, creator.workspace.id),
          eq(schema.workspaceUserTable.userId, memberUser.id),
        ),
      );

    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const polled = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}`,
    );
    expect(polled.status).toBe(200);
    const polledBody = (await polled.json()) as {
      summary: Record<string, unknown>;
      targetIds: string[];
      approvalSupported: boolean;
    };
    expect(polledBody.summary).toMatchObject({
      redacted: true,
      targetCount: 1,
    });
    expect(polledBody.targetIds).toEqual([]);
    expect(polledBody.approvalSupported).toBe(false);
  });

  it("MC-7: redacts summary once requester loses reach to an excluded item's project", async () => {
    const {
      creator,
      project: projectA,
      type,
    } = await setupProjectWithDefaultState();
    const { project: projectB } = await createProjectFixture({
      workspaceId: creator.workspace.id,
    });
    const stateB = await makeDefaultState(creator.workspace.id, projectB.id);
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    // Lead on projectA (can assign), viewer on projectB (reaches projectB, but cannot assign).
    await grantProjectRole(memberUser.id, projectA.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await grantProjectRole(memberUser.id, projectB.id, [
      ...BUILT_IN_ROLES.viewer.capabilities,
    ]);
    const assignee = await addPersonOnRoster(projectA.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const itemA = (await (
      await createWorkItemRequest(app, projectA.id, {
        typeId: type.id,
        title: "Eligible item A",
      })
    ).json()) as { key: string };

    const [creatorPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, creator.user.id));
    if (!creatorPerson) throw new Error("creator person");
    const itemBKey = `PRJB-${randomUUID().slice(0, 8)}`;
    const now = new Date();
    await db.insert(schema.workItemTable).values({
      workspaceId: creator.workspace.id,
      projectId: projectB.id,
      typeId: type.id,
      stateId: stateB.id,
      key: itemBKey,
      number: 1,
      title: "Excluded item B",
      requesterId: creatorPerson.id,
      createdAt: now,
      updatedAt: now,
    });

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP excluded reach",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          itemA.key,
          itemBKey,
          ...Array.from({ length: 49 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as {
      pendingActionId: string;
      summary: { failed: Array<{ id: string; reason: string }> };
    };
    expect(pending.summary.failed.find((f) => f.id === itemBKey)).toEqual({
      id: itemBKey,
      reason: "Insufficient permissions",
    });

    // Revoke requester's membership on projectB only; projectA remains accessible.
    const [memberPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, memberUser.id));
    if (!memberPerson) throw new Error("member person");
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, memberPerson.id),
          eq(schema.membershipTable.scope, "project"),
          eq(schema.membershipTable.scopeId, projectB.id),
        ),
      );

    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const polled = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}`,
    );
    expect(polled.status).toBe(200);
    const polledBody = (await polled.json()) as {
      summary: Record<string, unknown>;
      targetIds: string[];
    };
    expect(polledBody.summary).toMatchObject({
      redacted: true,
      targetCount: 1,
    });
    expect(JSON.stringify(polledBody.summary)).not.toContain(
      "Insufficient permissions",
    );
    expect(polledBody.targetIds).toEqual([]);
  });

  it("preserves request order when a prior bulk success is no longer reachable", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const workspaceId = creator.workspace.id;
    const user = await addWorkspaceMember(workspaceId, "member");
    await grantProjectRole(user.id, project.id, [
      "work_item:read",
      "work_item:update",
    ]);
    const [person] = await db
      .select()
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, user.id));
    if (!person) throw new Error("Missing staff person");

    const { app } = createApp();
    mockAuthenticatedSession(creator.user);
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Archive and move out of reach",
    });
    const item = (await created.json()) as { key: string };
    mockAuthenticatedSession(user);
    const write = () =>
      bulkRequest(
        app,
        {
          workspaceId,
          operation: "archive",
          workItemKeys: [item.key, "MISSING-1"],
        },
        { "idempotency-key": "mixed-archive-results" },
      );
    const first = await write();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      succeeded: [item.key],
      failed: [{ id: "MISSING-1", reason: "Work item not found" }],
    });
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, person.id),
          eq(schema.membershipTable.scope, "project"),
          eq(schema.membershipTable.scopeId, project.id),
        ),
      );
    const replay = await write();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual({
      succeeded: [],
      failed: [
        { id: item.key, reason: "Work item not found" },
        { id: "MISSING-1", reason: "Work item not found" },
      ],
    });
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.userId, user.id),
          eq(schema.workspaceUserTable.workspaceId, workspaceId),
        ),
      );
    const denied = await write();
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain('"failed"');
  });

  it.each(["assign", "delete"] as const)(
    "rechecks access before replaying a zero-eligible bulk %s",
    async (operation) => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      const workspaceId = creator.workspace.id;
      const { project: excluded } = await createProjectFixture({ workspaceId });
      const excludedState = await makeDefaultState(workspaceId, excluded.id);
      const { user } = await addCanonicalMember(workspaceId, "lead");
      await grantProjectRole(
        user.id,
        project.id,
        BUILT_IN_ROLES.lead.capabilities,
      );
      await grantProjectRole(
        user.id,
        excluded.id,
        BUILT_IN_ROLES.viewer.capabilities,
      );
      const assignee = await addPersonOnRoster(project.id);
      const [member] = await db
        .select()
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, user.id));
      if (!member) throw new Error("Missing staff person");
      const [item] = await db
        .insert(schema.workItemTable)
        .values({
          workspaceId,
          projectId: excluded.id,
          typeId: type.id,
          stateId: excludedState.id,
          key: `EXCLUDED-${randomUUID().slice(0, 8)}`,
          number: 1,
          title: "Outside the caller's role",
          requesterId: member.id,
        })
        .returning();
      if (!item) throw new Error("Missing work item");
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
          name: "Bulk replay scope",
          isMcp: true,
          capabilities: [
            "workspace:read",
            "project:read",
            "work_item:read",
            "work_item:assign",
            "work_item:delete",
          ],
        },
      );
      const { app } = createApp();
      mockAnonymousSession();
      const write = () =>
        bulkRequest(
          app,
          {
            workspaceId,
            operation,
            workItemKeys:
              operation === "assign"
                ? [
                    item.key,
                    ...Array.from(
                      { length: 50 },
                      (_, index) => `MISSING-${index}`,
                    ),
                  ]
                : [item.key],
            ...(operation === "assign" ? { assigneeId: assignee.id } : {}),
          },
          { "x-api-key": key.key, "idempotency-key": "zero-eligible-replay" },
        );

      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toMatchObject({
        succeeded: [],
        failed: expect.arrayContaining([
          { id: item.key, reason: "Insufficient permissions" },
        ]),
      });
      const unchanged = await write();
      expect(unchanged.headers.get("idempotent-replayed")).toBe("true");
      expect(await unchanged.json()).toEqual(firstBody);

      await db
        .delete(schema.membershipTable)
        .where(
          and(
            eq(schema.membershipTable.personId, member.id),
            eq(schema.membershipTable.scope, "project"),
            eq(schema.membershipTable.scopeId, excluded.id),
          ),
        );
      const replay = await write();
      expect(replay.status).toBe(200);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(await replay.json()).toMatchObject({
        succeeded: [],
        failed: expect.arrayContaining([
          { id: item.key, reason: "Work item not found" },
        ]),
      });
      await db
        .update(schema.apikeyTable)
        .set({
          permissions: JSON.stringify({
            project: ["read"],
            work_item: ["read"],
          }),
        })
        .where(eq(schema.apikeyTable.id, key.id));
      const revoked = await write();
      expect(revoked.status).toBe(403);
      expect(await revoked.text()).not.toContain('"failed"');
    },
  );

  it("MC-7: redacts summary and refuses approval after workspace_user removal even if workspace and project-lead grants remain", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const memberUser = await addWorkspaceMember(creator.workspace.id, "member");
    await grantProjectRole(memberUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const assignee = await addPersonOnRoster(project.id);

    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const item = (await (
      await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Workspace user removal target",
      })
    ).json()) as { key: string };

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const mcpKey = await createPersonalApiKey(
      { userId: memberUser.id },
      {
        name: "MCP workspace_user removal",
        isMcp: true,
        capabilities: [
          "workspace:read",
          "project:read",
          "work_item:read",
          "work_item:assign",
        ],
      },
    );

    mockAnonymousSession();
    const created = await bulkRequest(
      app,
      {
        workspaceId: creator.workspace.id,
        workItemKeys: [
          item.key,
          ...Array.from({ length: 50 }, (_, index) => `FAKE-${index + 1}`),
        ],
        operation: "assign",
        assigneeId: assignee.id,
      },
      { "x-api-key": mcpKey.key, "idempotency-key": randomUUID() },
    );
    expect(created.status).toBe(202);
    const pending = (await created.json()) as { pendingActionId: string };

    // Remove workspace_user row while also inserting a direct workspace-scope membership
    // row alongside the existing project-lead membership row.
    const [memberPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, memberUser.id));
    if (!memberPerson) throw new Error("member person");
    const [wsRole] = await db
      .insert(schema.roleTable)
      .values({
        workspaceId: creator.workspace.id,
        scope: "workspace",
        key: `ws-role-${randomUUID()}`,
        name: "Direct Workspace Role",
        capabilities: ["workspace:read", "work_item:read"],
        rank: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    if (!wsRole) throw new Error("wsRole");
    await db.insert(schema.membershipTable).values({
      personId: memberPerson.id,
      scope: "workspace",
      scopeId: creator.workspace.id,
      roleId: wsRole.id,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, creator.workspace.id),
          eq(schema.workspaceUserTable.userId, memberUser.id),
        ),
      );

    mockAuthenticatedSession(memberUser);
    await ensureAgentSession(memberUser.id);
    const polled = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}`,
    );
    expect(polled.status).toBe(200);
    const polledBody = (await polled.json()) as {
      summary: Record<string, unknown>;
      targetIds: string[];
      approvalSupported: boolean;
    };
    expect(polledBody.summary).toMatchObject({
      redacted: true,
      targetCount: 1,
    });
    expect(polledBody.targetIds).toEqual([]);
    expect(polledBody.approvalSupported).toBe(false);

    const approved = await app.request(
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect([403, 404, 409]).toContain(approved.status);

    const [unchanged] = await db
      .select({ assigneeId: schema.workItemTable.assigneeId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, item.key));
    expect(unchanged?.assigneeId).toBeNull();
  });

  describe("idempotent bulk 200 replay hardening (#1465)", () => {
    const replayOperationCases = [
      {
        operation: "assign",
        extras: () => ({ assigneeId: randomUUID() }),
      },
      { operation: "delete", extras: () => ({}) },
      {
        operation: "set_priority",
        extras: () => ({ priority: "high" }),
      },
      { operation: "archive", extras: () => ({}) },
      {
        operation: "add_label",
        extras: () => ({ labelId: randomUUID() }),
      },
      {
        operation: "remove_label",
        extras: () => ({ labelId: randomUUID() }),
      },
      {
        operation: "set_due_date",
        extras: () => ({ dueDate: "2026-10-29T00:00:00Z" }),
      },
      {
        operation: "set_customer_visibility",
        extras: () => ({ customerVisibility: "private" }),
      },
      {
        operation: "transition",
        extras: () => ({ toStateTemplateId: randomUUID() }),
      },
    ] as const;

    it.each(replayOperationCases)(
      "denies replay of bulk %s after the operation entry capability is revoked, without writes or dropping the reservation",
      async ({ operation, extras }) => {
        const creator = await createWorkspaceMember({ role: "admin" });
        mockAuthenticatedSession(creator.user);
        await ensureAgentSession(creator.user.id);
        const { app } = createApp();
        const idempotencyKey = `entry-${operation}-${randomUUID()}`;
        const payload = {
          workspaceId: creator.workspace.id,
          workItemKeys: ["MISSING-1"],
          operation,
          ...extras(),
        };
        const write = () =>
          bulkRequest(app, payload, { "idempotency-key": idempotencyKey });

        const first = await write();
        expect(first.status).toBe(200);
        const firstBody = await first.json();
        expect(firstBody).toEqual({
          succeeded: [],
          failed: [{ id: "MISSING-1", reason: "Work item not found" }],
        });
        const before = await bulkSideEffectSnapshot("MISSING-1");

        await db
          .update(schema.workspaceUserTable)
          .set({ role: "viewer" })
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, creator.workspace.id),
              eq(schema.workspaceUserTable.userId, creator.user.id),
            ),
          );
        const denied = await write();
        expect(denied.status).toBe(403);
        expect(await denied.text()).not.toContain('"failed"');
        expect(await bulkSideEffectSnapshot("MISSING-1")).toEqual(before);

        await db
          .update(schema.workspaceUserTable)
          .set({ role: "admin" })
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, creator.workspace.id),
              eq(schema.workspaceUserTable.userId, creator.user.id),
            ),
          );
        const replay = await write();
        expect(replay.status).toBe(200);
        expect(replay.headers.get("idempotent-replayed")).toBe("true");
        expect(await replay.json()).toEqual(firstBody);
        expect(await bulkSideEffectSnapshot("MISSING-1")).toEqual(before);
      },
    );

    it("denies fresh and replayed zero-eligible bulk delete under impersonation while keeping the reservation", async () => {
      const creator = await createWorkspaceMember({ role: "admin" });
      const impersonatorId = await createImpersonatingAdmin();
      mockAuthenticatedSession(creator.user);
      await ensureAgentSession(creator.user.id);
      const { app } = createApp();
      const idempotencyKey = `impersonated-delete-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: ["MISSING-1"],
        operation: "delete" as const,
      };
      const write = (key = idempotencyKey) =>
        bulkRequest(app, payload, { "idempotency-key": key });

      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({
        succeeded: [],
        failed: [{ id: "MISSING-1", reason: "Work item not found" }],
      });
      const before = await bulkSideEffectSnapshot("MISSING-1");

      mockAuthenticatedSession(creator.user, {
        impersonatedBy: impersonatorId,
      });
      const fresh = await write(`impersonated-delete-fresh-${randomUUID()}`);
      expect(fresh.status).toBe(403);
      expect(await fresh.text()).toContain("impersonation");
      const replayed = await write();
      expect(replayed.status).toBe(403);
      expect(await replayed.text()).toContain("impersonation");
      expect(await bulkSideEffectSnapshot("MISSING-1")).toEqual(before);

      mockAuthenticatedSession(creator.user);
      const restored = await write();
      expect(restored.status).toBe(200);
      expect(restored.headers.get("idempotent-replayed")).toBe("true");
      expect(await restored.json()).toEqual(firstBody);
      expect(await bulkSideEffectSnapshot("MISSING-1")).toEqual(before);
    });

    it("denies fresh and replayed large MCP assignment when workspace work_item:read is lost", async () => {
      const { creator, project } = await setupProjectWithDefaultState();
      const member = await addWorkspaceMember(creator.workspace.id, "member");
      const initialWorkspaceCapabilities = [
        "workspace:read",
        "project:read",
        "work_item:read",
        "work_item:assign",
      ];
      const workspaceRoleKey = `bulk-mcp-workspace-${randomUUID()}`;
      const [workspaceRole] = await db
        .insert(schema.roleTable)
        .values({
          scope: "workspace",
          workspaceId: creator.workspace.id,
          key: workspaceRoleKey,
          name: "Bulk MCP workspace operator",
          rank: 1,
          capabilities: initialWorkspaceCapabilities,
        })
        .returning();
      if (!workspaceRole) throw new Error("workspace role");
      await db
        .update(schema.workspaceUserTable)
        .set({ role: workspaceRoleKey })
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, creator.workspace.id),
            eq(schema.workspaceUserTable.userId, member.id),
          ),
        );
      await grantProjectRole(member.id, project.id, [
        "project:read",
        "work_item:read",
        "work_item:assign",
      ]);
      await db
        .insert(schema.instanceFeatureFlagTable)
        .values({ featureKey: "feature.mcp", enabled: true })
        .onConflictDoUpdate({
          target: schema.instanceFeatureFlagTable.featureKey,
          set: { enabled: true },
        });
      const mcpKey = await createPersonalApiKey(
        { userId: member.id },
        {
          name: "MCP large assign replay parity",
          isMcp: true,
          capabilities: initialWorkspaceCapabilities,
        },
      );

      const { app } = createApp();
      mockAnonymousSession();
      const workItemKeys = Array.from(
        { length: 51 },
        (_, index) => `MISSING-MCP-${String(index + 1).padStart(2, "0")}`,
      );
      const idempotencyKey = `large-mcp-assign-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys,
        operation: "assign" as const,
        assigneeId: randomUUID(),
      };
      const write = (key = idempotencyKey) =>
        bulkRequest(app, payload, {
          "x-api-key": mcpKey.key,
          "idempotency-key": key,
        });

      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({
        succeeded: [],
        failed: workItemKeys.map((id) => ({
          id,
          reason: "Work item not found",
        })),
      });
      const businessSnapshot = async () => {
        const { auditLog: _auditLog, ...snapshot } =
          await bulkSideEffectSnapshot();
        return snapshot;
      };
      const auditActions = async () =>
        (
          await db
            .select({ action: schema.auditLogTable.action })
            .from(schema.auditLogTable)
        )
          .map((row) => row.action)
          .sort();
      const before = await businessSnapshot();
      const beforeAuditActions = await auditActions();

      await db
        .update(schema.roleTable)
        .set({ capabilities: ["workspace:read", "project:read"] })
        .where(eq(schema.roleTable.id, workspaceRole.id));
      const fresh = await write(`large-mcp-assign-fresh-${randomUUID()}`);
      expect(fresh.status).toBe(403);
      expect(await fresh.text()).not.toContain('"failed"');
      const replayed = await write();
      expect(replayed.status).toBe(403);
      expect(await replayed.text()).not.toContain('"failed"');
      expect(await businessSnapshot()).toEqual(before);
      expect(await auditActions()).toEqual(
        [...beforeAuditActions, "mcp.request", "mcp.request"].sort(),
      );

      await db
        .update(schema.roleTable)
        .set({ capabilities: initialWorkspaceCapabilities })
        .where(eq(schema.roleTable.id, workspaceRole.id));
      const restored = await write();
      expect(restored.status).toBe(200);
      expect(restored.headers.get("idempotent-replayed")).toBe("true");
      expect(await restored.json()).toEqual(firstBody);
      expect(await businessSnapshot()).toEqual(before);
      expect(await auditActions()).toEqual(
        [
          ...beforeAuditActions,
          "mcp.request",
          "mcp.request",
          "mcp.request",
        ].sort(),
      );
    });

    async function setupMemberArchiveReplay(capabilities: readonly string[]) {
      const { creator, project, type } = await setupProjectWithDefaultState();
      const member = await addWorkspaceMember(creator.workspace.id, "member");
      const projectRole = await grantProjectRole(
        member.id,
        project.id,
        capabilities,
      );
      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const item = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "Replay projection target",
      );
      mockAuthenticatedSession(member);
      const idempotencyKey = `projection-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "archive" as const,
      };
      const write = () =>
        bulkRequest(app, payload, { "idempotency-key": idempotencyKey });
      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({ succeeded: [item.key], failed: [] });
      return {
        creator,
        project,
        member,
        projectRole,
        app,
        item,
        write,
        firstBody,
      };
    }

    it("redacts a replayed receipt once effective project work_item:read is lost, then restores it when read returns", async () => {
      const { projectRole, item, write, firstBody } =
        await setupMemberArchiveReplay([
          "project:read",
          "work_item:read",
          "work_item:update",
        ]);
      const before = await bulkSideEffectSnapshot(item.key);

      await db
        .update(schema.roleTable)
        .set({ capabilities: ["project:read", "project:update"] })
        .where(eq(schema.roleTable.id, projectRole.id));

      const replay = await write();
      expect(replay.status).toBe(200);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(await replay.json()).toEqual({
        succeeded: [],
        failed: [{ id: item.key, reason: "Work item not found" }],
      });
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);

      await db
        .update(schema.roleTable)
        .set({ capabilities: ["project:read", "work_item:read"] })
        .where(eq(schema.roleTable.id, projectRole.id));
      const restored = await write();
      expect(restored.status).toBe(200);
      expect(restored.headers.get("idempotent-replayed")).toBe("true");
      expect(await restored.json()).toEqual(firstBody);
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);
    });

    it("uses credential-bound identity, not owner authority, when a narrowed personal API key replays", async () => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      const key = await createPersonalApiKey(
        { userId: creator.user.id },
        {
          name: "Replay projection scope",
          capabilities: [
            "workspace:read",
            "project:read",
            "work_item:read",
            "work_item:update",
          ],
        },
      );

      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const item = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "API key projection target",
      );
      mockAnonymousSession();

      const idempotencyKey = `projection-key-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "archive" as const,
      };
      const write = () =>
        bulkRequest(app, payload, {
          "x-api-key": key.key,
          "idempotency-key": idempotencyKey,
        });

      const first = await write();
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({
        succeeded: [item.key],
        failed: [],
      });
      const before = await bulkSideEffectSnapshot(item.key);

      const contextForStoredKey = async () => {
        const [storedKey] = await db
          .select({
            userId: schema.apikeyTable.userId,
            enabled: schema.apikeyTable.enabled,
            permissions: schema.apikeyTable.permissions,
          })
          .from(schema.apikeyTable)
          .where(eq(schema.apikeyTable.id, key.id))
          .limit(1);
        if (
          storedKey?.userId !== creator.user.id ||
          storedKey.enabled !== true
        ) {
          throw new Error("stored personal API key missing");
        }
        const liveKeyObj = {
          id: key.id,
          userId: storedKey.userId,
          enabled: storedKey.enabled,
          isMcp: false,
          ...apiKeyScopeFromStoredPermissions(storedKey.permissions),
        };
        return {
          get: (contextKey: string) =>
            contextKey === "userId"
              ? creator.user.id
              : contextKey === "apiKey"
                ? liveKeyObj
                : undefined,
        } as unknown as Context;
      };

      await db
        .update(schema.apikeyTable)
        .set({
          permissions: JSON.stringify({
            workspace: ["read"],
            project: ["read"],
          }),
        })
        .where(eq(schema.apikeyTable.id, key.id));

      const denied = await write();
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain('"succeeded"');
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);

      const narrowedContext = await contextForStoredKey();
      const narrowedIdentity = await resolveCallerIdentity(
        narrowedContext,
        creator.user.id,
      );
      expect(narrowedIdentity?.credential).toBe("api_key");
      expect(narrowedIdentity?.keyCapabilities).toEqual([
        "workspace:read",
        "project:read",
      ]);
      const narrowed = await revalidateBulkWorkItemResult(
        narrowedContext,
        creator.workspace.id,
        { succeeded: [item.key], failed: [] },
        [item.key],
      );
      expect(narrowed).toEqual({
        succeeded: [],
        failed: [{ id: item.key, reason: "Work item not found" }],
      });

      await db
        .update(schema.apikeyTable)
        .set({
          permissions: JSON.stringify({
            workspace: ["read"],
            project: ["read"],
            work_item: ["read", "update"],
          }),
        })
        .where(eq(schema.apikeyTable.id, key.id));

      const restoredContext = await contextForStoredKey();
      const restoredReplay = await revalidateBulkWorkItemResult(
        restoredContext,
        creator.workspace.id,
        { succeeded: [item.key], failed: [] },
        [item.key],
      );
      expect(restoredReplay).toEqual({
        succeeded: [item.key],
        failed: [],
      });

      const restored = await write();
      expect(restored.status).toBe(200);
      expect(restored.headers.get("idempotent-replayed")).toBe("true");
      expect(await restored.json()).toEqual({
        succeeded: [item.key],
        failed: [],
      });
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);
    });

    it("accepts a legitimate receipt for repeated submitted keys exactly once", async () => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const item = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "Repeated key replay target",
      );
      const idempotencyKey = `repeated-key-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key, item.key],
        operation: "set_priority" as const,
        priority: "urgent" as const,
      };
      const write = () =>
        bulkRequest(app, payload, { "idempotency-key": idempotencyKey });
      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({ succeeded: [item.key], failed: [] });
      const before = await bulkSideEffectSnapshot(item.key);

      const replay = await write();
      expect(replay.status).toBe(200);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(await replay.json()).toEqual(firstBody);
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);
    });

    it("preserves a readable archived-item receipt when the project is also archived", async () => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const item = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "Archived project replay target",
      );
      const idempotencyKey = `archived-project-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "archive" as const,
      };
      const write = () =>
        bulkRequest(app, payload, { "idempotency-key": idempotencyKey });
      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({ succeeded: [item.key], failed: [] });
      const before = await bulkSideEffectSnapshot(item.key);

      await db
        .update(schema.projectTable)
        .set({ archivedAt: new Date() })
        .where(eq(schema.projectTable.id, project.id));
      const replay = await write();
      expect(replay.status).toBe(200);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(await replay.json()).toEqual(firstBody);
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);
    });

    it("redacts a receipt while its project is soft-deleted and restores it with the project", async () => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const item = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "Deleted project replay target",
      );
      const idempotencyKey = `deleted-project-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "archive" as const,
      };
      const write = () =>
        bulkRequest(app, payload, { "idempotency-key": idempotencyKey });
      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({ succeeded: [item.key], failed: [] });
      const before = await bulkSideEffectSnapshot(item.key);

      await db
        .update(schema.projectTable)
        .set({ deletedAt: new Date() })
        .where(eq(schema.projectTable.id, project.id));
      const redacted = await write();
      expect(redacted.status).toBe(200);
      expect(await redacted.json()).toEqual({
        succeeded: [],
        failed: [{ id: item.key, reason: "Work item not found" }],
      });
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);

      await db
        .update(schema.projectTable)
        .set({ deletedAt: null })
        .where(eq(schema.projectTable.id, project.id));
      const restored = await write();
      expect(restored.status).toBe(200);
      expect(await restored.json()).toEqual(firstBody);
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);
    });

    it("redacts a soft-deleted item and restores the original receipt when the same key is live again", async () => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const item = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "Deleted and restored replay target",
      );
      const idempotencyKey = `delete-restore-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "archive" as const,
      };
      const write = () =>
        bulkRequest(app, payload, { "idempotency-key": idempotencyKey });
      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({ succeeded: [item.key], failed: [] });
      const before = await bulkSideEffectSnapshot(item.key);

      await db
        .update(schema.workItemTable)
        .set({ deletedAt: new Date() })
        .where(eq(schema.workItemTable.id, item.id));
      const deletedReplay = await write();
      expect(deletedReplay.status).toBe(200);
      expect(await deletedReplay.json()).toEqual({
        succeeded: [],
        failed: [{ id: item.key, reason: "Work item not found" }],
      });
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);

      await db
        .update(schema.workItemTable)
        .set({ deletedAt: null })
        .where(eq(schema.workItemTable.id, item.id));
      const restoredReplay = await write();
      expect(restoredReplay.status).toBe(200);
      expect(await restoredReplay.json()).toEqual(firstBody);
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);
    });

    it("redacts an old key uniformly after it becomes a move alias and never exposes the new key", async () => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const item = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "Moved replay target",
      );
      const idempotencyKey = `moved-alias-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "archive" as const,
      };
      const write = () =>
        bulkRequest(app, payload, { "idempotency-key": idempotencyKey });
      const first = await write();
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({
        succeeded: [item.key],
        failed: [],
      });
      const before = await bulkSideEffectSnapshot(item.key);

      const movedKey = `${item.key}-MOVED-${randomUUID().slice(0, 8)}`;
      await db
        .update(schema.workItemTable)
        .set({ key: movedKey })
        .where(eq(schema.workItemTable.id, item.id));
      await db.insert(schema.workItemKeyAliasTable).values({
        oldKey: item.key,
        workItemId: item.id,
      });

      const replay = await write();
      expect(replay.status).toBe(200);
      const bodyText = await replay.text();
      expect(JSON.parse(bodyText)).toEqual({
        succeeded: [],
        failed: [{ id: item.key, reason: "Work item not found" }],
      });
      expect(bodyText).not.toContain(movedKey);
      const after = await bulkSideEffectSnapshot();
      const [movedRow] = await db
        .select({ version: schema.workItemTable.version })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, item.id))
        .limit(1);
      expect({ ...after, itemVersion: movedRow?.version ?? null }).toEqual(
        before,
      );
    });

    it("fails closed with 409 for schema-invalid, foreign, duplicated or empty cached results and keeps the reservation", async () => {
      const { creator, project, type } = await setupProjectWithDefaultState();
      mockAuthenticatedSession(creator.user);
      const { app } = createApp();
      const item = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "Poisoned replay cache target",
      );
      const other = await createBulkTestItem(
        app,
        project.id,
        type.id,
        "Unsubmitted cached key",
      );
      const idempotencyKey = `poisoned-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: [item.key],
        operation: "set_priority" as const,
        priority: "high" as const,
      };
      const write = () =>
        bulkRequest(app, payload, { "idempotency-key": idempotencyKey });
      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        succeeded: string[];
        failed: Array<{ id: string; reason: string }>;
      };
      expect(firstBody).toEqual({ succeeded: [item.key], failed: [] });
      const before = await bulkSideEffectSnapshot(item.key);

      const poisonedBodies = [
        { succeeded: item.key, failed: [] },
        { succeeded: [item.key, other.key], failed: [] },
        {
          succeeded: [item.key],
          failed: [{ id: item.key, reason: "Insufficient permissions" }],
        },
        { succeeded: [item.key, item.key], failed: [] },
        { succeeded: [], failed: [] },
      ];
      for (const responseBody of poisonedBodies) {
        await rewriteIdempotentResponseBody(idempotencyKey, responseBody);
        const replay = await write();
        expect(replay.status).toBe(409);
        const text = await replay.text();
        expect(text).toContain("bulk_replay_result_unavailable");
        expect(text).not.toContain('"succeeded"');
        expect(text).not.toContain(other.key);
        expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);
      }

      await rewriteIdempotentResponseBody(idempotencyKey, firstBody);
      const recovered = await write();
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get("idempotent-replayed")).toBe("true");
      expect(await recovered.json()).toEqual(firstBody);
      expect(await bulkSideEffectSnapshot(item.key)).toEqual(before);
    });

    it("refuses a delete replay with PA-5a no_approver after the credential kind changes to a service key", async () => {
      const creator = await createWorkspaceMember({ role: "admin" });
      const key = await createPersonalApiKey(
        { userId: creator.user.id },
        {
          name: "Bulk delete replay kind change",
          capabilities: [
            "workspace:read",
            "project:read",
            "work_item:read",
            "work_item:delete",
          ],
        },
      );
      const { app } = createApp();
      mockAnonymousSession();
      const idempotencyKey = `service-no-approver-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: ["MISSING-1"],
        operation: "delete" as const,
      };
      const write = () =>
        bulkRequest(app, payload, {
          "x-api-key": key.key,
          "idempotency-key": idempotencyKey,
        });
      const first = await write();
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      const before = await bulkSideEffectSnapshot("MISSING-1");

      const [extension] = await db
        .select({ personId: apiKeyExtensionTable.personId })
        .from(apiKeyExtensionTable)
        .where(eq(apiKeyExtensionTable.apikeyId, key.id))
        .limit(1);
      if (!extension?.personId) throw new Error("personal key extension");
      await db
        .update(apiKeyExtensionTable)
        .set({
          workspaceId: creator.workspace.id,
          personId: null,
          capabilities: [
            "workspace:read",
            "work_item:read",
            "work_item:delete",
          ],
          isMcp: false,
        })
        .where(eq(apiKeyExtensionTable.apikeyId, key.id));

      const refused = await write();
      expect(refused.status).toBe(403);
      const refusalText = await refused.text();
      expect(refusalText).toContain("no_approver");
      expect(refusalText).not.toContain('"failed"');
      expect(await bulkSideEffectSnapshot("MISSING-1")).toEqual(before);

      await db
        .update(apiKeyExtensionTable)
        .set({
          workspaceId: null,
          personId: extension.personId,
          capabilities: null,
          isMcp: false,
        })
        .where(eq(apiKeyExtensionTable.apikeyId, key.id));
      const recovered = await write();
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual(firstBody);
      expect(await bulkSideEffectSnapshot("MISSING-1")).toEqual(before);
    });

    it("refuses a transition replay when the live request identity no longer resolves", async () => {
      const creator = await createWorkspaceMember({ role: "admin" });
      const member = await addWorkspaceMember(creator.workspace.id, "member");
      mockAuthenticatedSession(member);
      const { app } = createApp();
      const idempotencyKey = `transition-identity-${randomUUID()}`;
      const payload = {
        workspaceId: creator.workspace.id,
        workItemKeys: ["MISSING-1"],
        operation: "transition" as const,
        toStateTemplateId: randomUUID(),
      };
      const write = () =>
        bulkRequest(app, payload, { "idempotency-key": idempotencyKey });
      const first = await write();
      expect(first.status).toBe(200);
      const before = await bulkSideEffectSnapshot("MISSING-1");

      await db
        .update(schema.personTable)
        .set({ active: false })
        .where(eq(schema.personTable.userId, member.id));
      const replay = await write();
      expect(replay.status).toBe(403);
      expect(await replay.text()).not.toContain('"failed"');
      expect(await bulkSideEffectSnapshot("MISSING-1")).toEqual(before);
    });
  });
});
