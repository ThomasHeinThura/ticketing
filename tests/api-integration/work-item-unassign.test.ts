/**
 * `DELETE /api/work-items/{key}/assign` (`docs/03-features/assignment.md` § API) -- the
 * `AS-2` self-unassign branch, `AS-9`'s "never silently unassigned" guard, and `AS-17`'s
 * `work_item.unassigned` event.
 *
 * Three tiers of caller, mirroring the assign suite: a lead (holds `work_item:assign`),
 * a member (holds `work_item:update` only -- may clear THEIR OWN item, nobody else's),
 * and a viewer (holds neither, and is refused even when the row names them -- the
 * conjunction, not the capability alone, is the branch).
 */
import { createHash, randomUUID } from "node:crypto";
import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { ensureInternalOrganisation } from "../../apps/api/src/utils/seed-internal-organisation";
import { WorkItemAssigneeConflictError } from "../../apps/api/src/work-item/controllers/assign-work-item";
import { unassignWorkItem } from "../../apps/api/src/work-item/controllers/unassign-work-item";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectAccessForWorkspaceRole,
  grantProjectRole,
  grantWorkItemProjectAccess,
  prepareAuthenticatedApiFixture,
  requireRow,
} from "./helpers/fixtures";
import { raceProjectSoftDelete } from "./helpers/race-soft-delete";
import { ensureCreationWorkflow } from "./helpers/workflow";

const publishEventMock = vi.hoisted(() => vi.fn());

vi.mock("../../apps/api/src/events", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../apps/api/src/events")>();
  return { ...actual, publishEvent: publishEventMock };
});

beforeEach(() => {
  publishEventMock.mockReset();
});

async function makeWorkItemType(workspaceId: string) {
  const now = new Date();
  return requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId,
        key: `type-${randomUUID()}`,
        name: "Task",
        category: "delivery",
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeWorkItemType",
  );
}

async function makeDefaultState(workspaceId: string, projectId: string) {
  const now = new Date();
  const stateTemplate = requireRow(
    await db
      .insert(schema.stateTemplateTable)
      .values({
        workspaceId,
        key: `state-${randomUUID()}`,
        name: "Backlog",
        group: "backlog",
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeDefaultState: state_template",
  );
  const state = requireRow(
    await db
      .insert(schema.stateTable)
      .values({
        projectId,
        stateTemplateId: stateTemplate.id,
        isDefault: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeDefaultState: state",
  );
  return state;
}

async function addWorkspaceMember(
  workspaceId: string,
  role: string,
  grantAccess = true,
) {
  const userId = `user-${randomUUID()}`;
  const user = requireRow(
    await db
      .insert(schema.userTable)
      .values({
        id: userId,
        email: `${userId}@example.com`,
        emailVerified: true,
        name: "Integration Test User",
      })
      .returning(),
    "addWorkspaceMember: user",
  );

  await prepareAuthenticatedApiFixture(user.id);

  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: user.id,
    role,
    joinedAt: new Date(),
  });

  // Issue #318: the built-in name grants capabilities only when a genuine seeded
  // `workspace_role` row (`is_system = true`) backs it; `"owner"` is the exception.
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

  if (grantAccess) {
    if (role === "member") {
      const projects = await db
        .select({ id: schema.projectTable.id })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.workspaceId, workspaceId));
      for (const project of projects) {
        await grantProjectRole(user.id, project.id, [
          "project:read",
          "work_item:read",
          "work_item:update",
        ]);
      }
    } else {
      await grantProjectAccessForWorkspaceRole(user.id, workspaceId, role);
    }
  }
  return user;
}

/** A `person` row (the `person.user_id` mapping both assignment branches resolve), plus
 * the `membership` roster row on `project` that the roster rules check. */
async function addPersonOnRoster({
  userId,
  projectId,
}: {
  userId?: string;
  projectId: string;
}) {
  const organisation = await ensureInternalOrganisation();
  const now = new Date();
  const [existingPerson] = userId
    ? await db
        .select()
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, userId))
        .limit(1)
    : [];
  const person =
    existingPerson ??
    requireRow(
      await db
        .insert(schema.personTable)
        .values({
          userId: userId ?? null,
          organisationId: organisation.id,
          side: "staff",
          active: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning(),
      "addPersonOnRoster: person",
    );
  const role = requireRow(
    await db
      .insert(schema.roleTable)
      .values({
        scope: "project",
        key: `role-${randomUUID()}`,
        name: "Project Member",
        rank: 1,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "addPersonOnRoster: role",
  );
  await db
    .insert(schema.membershipTable)
    .values({
      personId: person.id,
      scope: "project",
      scopeId: projectId,
      roleId: role.id,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
  return person;
}

async function setupProject() {
  const { user: creator, workspace } = await createWorkspaceMember({
    role: "admin",
  });
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  await grantWorkItemProjectAccess(creator.id, project.id);
  const type = await makeWorkItemType(workspace.id);
  await makeDefaultState(workspace.id, project.id);
  await ensureCreationWorkflow({
    workspaceId: workspace.id,
    projectId: project.id,
    typeId: type.id,
  });
  return { creator, workspace, project, type };
}

async function createWorkItem(
  app: ReturnType<typeof createApp>["app"],
  projectId: string,
  typeId: string,
  title = "Unassign me",
) {
  const created = await app.request(`/api/projects/${projectId}/work-items`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ typeId, title }),
  });
  const body = (await created.json()) as { key: string; version: number };
  return body;
}

function assignRequest(
  app: ReturnType<typeof createApp>["app"],
  key: string,
  body: Record<string, unknown>,
) {
  return app.request(`/api/work-items/${key}/assign`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function unassignRequest(
  app: ReturnType<typeof createApp>["app"],
  key: string,
  expectedAssigneeId?: string,
  headers: Record<string, string> = {},
) {
  const query =
    expectedAssigneeId === undefined
      ? ""
      : `?expectedAssigneeId=${encodeURIComponent(expectedAssigneeId)}`;
  return app.request(`/api/work-items/${key}/assign${query}`, {
    method: "DELETE",
    headers,
  });
}

function hashApiKeyForTest(rawKey: string) {
  return createHash("sha256")
    .update(rawKey)
    .digest()
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function createApiKeyFor(
  userId: string,
  permissions: Record<string, string[]>,
) {
  const rawKey = `taskdesk_test_${randomUUID()}`;
  const now = new Date();
  await db.insert(schema.apikeyTable).values({
    referenceId: userId,
    userId,
    key: hashApiKeyForTest(rawKey),
    name: "unassign precondition test key",
    start: rawKey.slice(0, 12),
    prefix: "taskdesk",
    permissions: JSON.stringify(permissions),
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });
  return rawKey;
}

async function assigneeActivityRows(workItemId: string) {
  return (
    await db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.workItemId, workItemId))
  ).filter((entry) => entry.field === "assigneeId");
}

/** Parks `call` inside its own conditional UPDATE by holding the target row's write lock
 * via an uncommitted rival transaction that applies `concurrentSet` first -- same shape
 * `work-item-assign.test.ts` uses for its own #490 race tests. */
async function raceConcurrentMutationAgainstUnassign(
  workItemId: string,
  concurrentSet: Partial<typeof schema.workItemTable.$inferInsert>,
  call: () => Promise<unknown>,
) {
  let releaseLock!: () => void;
  const releaseLockGate = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  let lockHeld!: () => void;
  const lockHeldGate = new Promise<void>((resolve) => {
    lockHeld = resolve;
  });
  const rival = db.transaction(async (tx) => {
    await tx
      .update(schema.workItemTable)
      .set(concurrentSet)
      .where(eq(schema.workItemTable.id, workItemId));
    lockHeld();
    await releaseLockGate;
  });
  await lockHeldGate;

  const racedCall = call();
  // Give the racing call's own conditional UPDATE time to reach Postgres and start
  // blocking on the still-open rival transaction above before it is released.
  await new Promise((resolve) => setTimeout(resolve, 300));
  releaseLock();
  await rival;
  return racedCall;
}

describe("API integration: work item unassignment (#30, assignment.md)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("AS-2: the member who HOLDS the item clears it with work_item:update, writing the activity row and emitting work_item.unassigned", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const memberUser = await addWorkspaceMember(workspace.id, "member");
    const memberPerson = await addPersonOnRoster({
      userId: memberUser.id,
      projectId: project.id,
    });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    expect(
      await assignRequest(app, key, { assigneeId: memberPerson.id }),
    ).toHaveProperty("status", 200);
    publishEventMock.mockReset();

    mockAuthenticatedSession(memberUser);
    const response = await unassignRequest(app, key);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      key,
      assigneeId: null,
      previousAssigneeId: memberPerson.id,
      version: 3,
    });

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(row?.assigneeId).toBeNull();
    expect(row?.version).toBe(3);

    const clears = (await assigneeActivityRows(row?.id ?? "")).filter(
      (entry) => entry.newValue === null,
    );
    expect(clears).toHaveLength(1);
    expect(clears[0]?.oldValue).toBe(memberPerson.id);

    expect(publishEventMock).toHaveBeenCalledTimes(1);
    expect(publishEventMock.mock.calls[0]?.[0]).toBe("work_item.unassigned");
    expect(publishEventMock.mock.calls[0]?.[1]).toMatchObject({
      key,
      previousAssigneeId: memberPerson.id,
    });
  });

  it("AS-2/AS-9: a member with work_item:update clearing a COLLEAGUE's item is refused 403, and nothing changes", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const memberUser = await addWorkspaceMember(workspace.id, "member");
    await addPersonOnRoster({ userId: memberUser.id, projectId: project.id });
    const holder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    await assignRequest(app, key, { assigneeId: holder.id });
    publishEventMock.mockReset();

    mockAuthenticatedSession(memberUser);
    expect((await unassignRequest(app, key)).status).toBe(403);

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(row?.assigneeId).toBe(holder.id);
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it("a holder WITHOUT the branch capability is still refused (the branch is a conjunction, not a bypass)", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const viewerUser = await addWorkspaceMember(workspace.id, "viewer");
    const viewerPerson = await addPersonOnRoster({
      userId: viewerUser.id,
      projectId: project.id,
    });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    await assignRequest(app, key, { assigneeId: viewerPerson.id });
    publishEventMock.mockReset();

    // The row NAMES the viewer, but a viewer holds neither work_item:assign nor
    // work_item:update -- so neither branch passes.
    mockAuthenticatedSession(viewerUser);
    expect((await unassignRequest(app, key)).status).toBe(403);
    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(row?.assigneeId).toBe(viewerPerson.id);
  });

  it("a lead clears someone else's item (work_item:assign)", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const lead = await addWorkspaceMember(workspace.id, "lead");
    const holder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    await assignRequest(app, key, { assigneeId: holder.id });
    publishEventMock.mockReset();

    mockAuthenticatedSession(lead);
    const response = await unassignRequest(app, key);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      assigneeId: null;
      previousAssigneeId: string | null;
    };
    expect(body.assigneeId).toBeNull();
    expect(body.previousAssigneeId).toBe(holder.id);

    expect(publishEventMock.mock.calls[0]?.[0]).toBe("work_item.unassigned");

    // #344/AU-10: the audit writer must record `project_id` so a workspace audit read
    // can be reach-filtered, mirroring the assign route's own audit-write test. Two
    // rows exist for this entity (the earlier `assignRequest` above wrote its own
    // `work_item.assigned` row) -- the unassign call's row is the last one, same
    // pattern as the assign suite's own reassign test.
    const [itemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const auditRows = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, itemRow?.id ?? ""))
      .orderBy(schema.auditLogTable.seq);
    expect(auditRows).toHaveLength(2);
    const [unassignAuditRow] = auditRows.slice(-1);
    expect(unassignAuditRow?.action).toBe("work_item.unassigned");
    expect(unassignAuditRow?.entityType).toBe("work_item");
    expect(unassignAuditRow?.workspaceId).toBe(workspace.id);
    expect(unassignAuditRow?.projectId).toBe(project.id);
    expect(unassignAuditRow?.before).toEqual({ assigneeId: holder.id });
    expect(unassignAuditRow?.after).toEqual({ assigneeId: null });
  });

  it("clearing an already-unassigned item is an idempotent 200 no-op: no version bump, no activity row, no event", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const lead = await addWorkspaceMember(workspace.id, "lead");

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key, version } = await createWorkItem(app, project.id, type.id);
    publishEventMock.mockReset();

    mockAuthenticatedSession(lead);
    const response = await unassignRequest(app, key);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      key,
      assigneeId: null,
      previousAssigneeId: null,
      version,
    });

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(row?.version).toBe(version);
    expect(await assigneeActivityRows(row?.id ?? "")).toHaveLength(0);
    expect(publishEventMock).not.toHaveBeenCalled();

    const auditRows = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, row?.id ?? ""));
    expect(auditRows).toHaveLength(0); // no assignment cleared, no audit row
  });

  it("two concurrent clears produce exactly one write: one response allowed, the other a no-op 200 or a 409 -- never a second activity row", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const lead = await addWorkspaceMember(workspace.id, "lead");
    const holder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    await assignRequest(app, key, { assigneeId: holder.id });
    publishEventMock.mockReset();

    mockAuthenticatedSession(lead);
    // Both requests read the same holder before either write commits. Which of the two
    // interleavings happens is genuinely up to Postgres: the loser either finds the row
    // already clear (idempotent no-op, 200) or its conditional write matches zero rows
    // first (409). Both are correct `AS-9` answers -- what must NOT happen is two
    // clears, so that is what this asserts.
    const [a, b] = await Promise.all([
      unassignRequest(app, key),
      unassignRequest(app, key),
    ]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses).toContain(200);
    for (const status of statuses) {
      expect([200, 409]).toContain(status);
    }

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(row?.assigneeId).toBeNull();
    const clears = (await assigneeActivityRows(row?.id ?? "")).filter(
      (entry) => entry.newValue === null,
    );
    expect(clears).toHaveLength(1);

    const conflict = [a, b].find((response) => response.status === 409);
    if (conflict !== undefined) {
      const body = (await conflict.json()) as { currentAssigneeId: null };
      expect(body.currentAssigneeId).toBeNull();
    }
  });

  it("F1: a holder change between the authority decision and the write is refused 409, never cleared (the observed-value pin)", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const first = await addPersonOnRoster({ projectId: project.id });
    const second = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    await assignRequest(app, key, { assigneeId: second.id });
    publishEventMock.mockReset();

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));

    // The handler's authority decision was made against `first`; the row now holds
    // `second` (as if a reassignment landed after the check). The controller must
    // refuse on the mismatch -- clearing here would clear the NEW holder's assignment,
    // which is the exact authority hole the ordinary review of PR #365 demonstrated
    // with a probe. Called at the controller layer because that is where the pin
    // lives; the route-level path to the same window is timing-dependent.
    await expect(
      unassignWorkItem(key, workspace.id, "user-probe", "person", first.id),
    ).rejects.toThrow(WorkItemAssigneeConflictError);

    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(after?.assigneeId).toBe(second.id);
    expect(
      (await assigneeActivityRows(row?.id ?? "")).filter(
        (entry) => entry.newValue === null,
      ),
    ).toHaveLength(0);
    expect(publishEventMock).not.toHaveBeenCalled();

    // The observed value that MATCHES still clears (the pin is not a blanket refusal).
    const cleared = await unassignWorkItem(
      key,
      workspace.id,
      "user-probe",
      "person",
      second.id,
    );
    expect(cleared.previousAssigneeId).toBe(second.id);
    const [final] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(final?.assigneeId).toBeNull();
  });

  it("a caller from another workspace cannot reach the item, and an unauthenticated call is 401", async () => {
    const { creator, project, type } = await setupProject();

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const foreign = await createWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(foreign.user);
    const foreignResponse = await unassignRequest(app, key);
    expect([403, 404]).toContain(foreignResponse.status);

    mockAnonymousSession();
    const anonymous = await app.request(`/api/work-items/${key}/assign`, {
      method: "DELETE",
    });
    expect(anonymous.status).toBe(401);
  });

  it("#490: a concurrent soft-delete cannot slip past the conditional UPDATE and clear the assignment on a deleted item", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const holder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    await assignRequest(app, key, { assigneeId: holder.id });
    publishEventMock.mockReset();

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow([row], "row").id;

    const racedCall = raceConcurrentMutationAgainstUnassign(
      workItemId,
      { deletedAt: new Date() },
      () =>
        unassignWorkItem(key, workspace.id, creator.id, "person", holder.id),
    );

    // Pre-fix (#490): the final UPDATE's WHERE only checked `id`/`assigneeId`, so once
    // the concurrent soft-delete committed, this still matched and cleared the
    // assignment on a deleted item. Post-fix: the WHERE also requires `deletedAt IS
    // NULL`, so this hits the same conflict shape (`WorkItemAssigneeConflictError`, 409)
    // the route already uses for a stale holder.
    await expect(racedCall).rejects.toThrow(WorkItemAssigneeConflictError);

    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    expect(after?.assigneeId).toBe(holder.id);
    expect(after?.deletedAt).not.toBeNull();
    expect(
      (await assigneeActivityRows(workItemId)).filter(
        (entry) => entry.newValue === null,
      ),
    ).toHaveLength(0);
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it("#493: unassignment waits for a concurrent project soft-delete and refuses the write", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const holder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    await assignRequest(app, key, { assigneeId: holder.id });
    publishEventMock.mockReset();

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow([row], "row").id;

    const race = await raceProjectSoftDelete(project.id, () =>
      unassignWorkItem(key, workspace.id, creator.id, "person", holder.id),
    );
    expect(race.blockedOnRowLock).toBe(true);
    expect(race.operation.status).toBe("rejected");
    if (race.operation.status !== "rejected") {
      throw new Error("unassignment did not reject after project deletion");
    }
    expect(race.operation.reason).toMatchObject({ status: 404 });

    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    expect(after?.assigneeId).toBe(holder.id);
    expect(after?.deletedAt).toBeNull();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it("#490: a concurrent archive cannot slip past the conditional UPDATE and clear the assignment on an archived item", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const holder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    await assignRequest(app, key, { assigneeId: holder.id });
    publishEventMock.mockReset();

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow([row], "row").id;

    const racedCall = raceConcurrentMutationAgainstUnassign(
      workItemId,
      { archivedAt: new Date() },
      () =>
        unassignWorkItem(key, workspace.id, creator.id, "person", holder.id),
    );

    await expect(racedCall).rejects.toThrow(WorkItemAssigneeConflictError);

    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    expect(after?.assigneeId).toBe(holder.id);
    expect(after?.archivedAt).not.toBeNull();
    expect(
      (await assigneeActivityRows(workItemId)).filter(
        (entry) => entry.newValue === null,
      ),
    ).toHaveLength(0);
    expect(publishEventMock).not.toHaveBeenCalled();
  });
  describe("AS-19 / #723: expected-holder precondition", () => {
    async function setupHeld() {
      const { creator, workspace, project, type } = await setupProject();
      const lead = await addWorkspaceMember(workspace.id, "lead");
      const holderA = await addPersonOnRoster({ projectId: project.id });
      const holderB = await addPersonOnRoster({ projectId: project.id });
      mockAuthenticatedSession(creator);
      const { app } = createApp();
      const { key } = await createWorkItem(app, project.id, type.id);
      await assignRequest(app, key, { assigneeId: holderA.id });
      publishEventMock.mockReset();
      return { creator, lead, app, key, holderA, holderB, workspace, project };
    }
    async function rowFor(key: string) {
      const [row] = await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.key, key));
      return requireRow([row], "rowFor");
    }

    it("a matching expected holder clears the assignment (session)", async () => {
      const { lead, app, key, holderA } = await setupHeld();
      mockAuthenticatedSession(lead);
      const response = await unassignRequest(app, key, holderA.id);
      expect(response.status).toBe(200);
      expect((await rowFor(key)).assigneeId).toBeNull();
    });

    it("a mismatched expected holder is 409 naming the current holder, and nothing is written", async () => {
      const { lead, app, key, holderA, holderB } = await setupHeld();
      const before = await rowFor(key);
      mockAuthenticatedSession(lead);
      const response = await unassignRequest(app, key, holderB.id);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        key,
        currentAssigneeId: holderA.id,
      });
      const after = await rowFor(key);
      expect(after.assigneeId).toBe(holderA.id);
      expect(after.version).toBe(before.version);
      expect(
        (await assigneeActivityRows(after.id)).filter(
          (entry) => entry.newValue === null,
        ),
      ).toHaveLength(0);
      expect(publishEventMock).not.toHaveBeenCalled();
    });

    it("an expected holder on an item that is now unassigned is 409, not a silent no-op", async () => {
      const { lead, app, key, holderA } = await setupHeld();
      mockAuthenticatedSession(lead);
      expect((await unassignRequest(app, key)).status).toBe(200);
      const response = await unassignRequest(app, key, holderA.id);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        currentAssigneeId: null,
      });
    });

    it("an absent precondition keeps the legacy behaviour (clears whoever holds it)", async () => {
      const { lead, app, key } = await setupHeld();
      mockAuthenticatedSession(lead);
      expect((await unassignRequest(app, key)).status).toBe(200);
      expect((await rowFor(key)).assigneeId).toBeNull();
    });

    it("race: after A is cleared and B takes the item, a second request carrying the stale A precondition is 409 and B keeps the item", async () => {
      const { lead, app, key, holderA, holderB } = await setupHeld();
      mockAuthenticatedSession(lead);
      expect((await unassignRequest(app, key, holderA.id)).status).toBe(200);
      expect(
        (await assignRequest(app, key, { assigneeId: holderB.id })).status,
      ).toBe(200);
      const stale = await unassignRequest(app, key, holderA.id);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({
        currentAssigneeId: holderB.id,
      });
      expect((await rowFor(key)).assigneeId).toBe(holderB.id);
    });

    it("an API key honours the precondition: mismatch 409 writes nothing, match clears", async () => {
      const { creator, app, key, holderA, holderB } = await setupHeld();
      mockAnonymousSession();
      const rawKey = await createApiKeyFor(creator.id, {
        project: ["read"],
        work_item: ["read", "assign", "update"],
      });
      const headers = { "x-api-key": rawKey };
      const stale = await unassignRequest(app, key, holderB.id, headers);
      expect(stale.status).toBe(409);
      expect((await rowFor(key)).assigneeId).toBe(holderA.id);
      const ok = await unassignRequest(app, key, holderA.id, headers);
      expect(ok.status).toBe(200);
      expect((await rowFor(key)).assigneeId).toBeNull();
    });

    it("the precondition does not disclose the holder to a caller who may not clear it", async () => {
      const { workspace, project, app, key, holderB } = await setupHeld();
      const memberUser = await addWorkspaceMember(workspace.id, "member");
      await addPersonOnRoster({ userId: memberUser.id, projectId: project.id });
      mockAuthenticatedSession(memberUser);
      const response = await unassignRequest(app, key, holderB.id);
      expect(response.status).toBe(403);
    });
  });

  it("a workspace member promoted to project-lead clears another teammate's assignment", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const promoted = await addWorkspaceMember(workspace.id, "member", false);
    await grantProjectRole(promoted.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const holder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    expect(
      (await assignRequest(app, key, { assigneeId: holder.id })).status,
    ).toBe(200);

    mockAuthenticatedSession(promoted);
    const response = await unassignRequest(app, key);
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { assigneeId: string | null }).assigneeId,
    ).toBeNull();
  });

  it("a workspace lead narrowed to project-member clears own assignment (200) but is refused 403 clearing a teammate's", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const narrowed = await addWorkspaceMember(workspace.id, "lead", false);
    await grantProjectRole(narrowed.id, project.id, [
      ...BUILT_IN_ROLES.member.capabilities,
    ]);
    const narrowedPerson = await addPersonOnRoster({
      userId: narrowed.id,
      projectId: project.id,
    });
    const holder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const ownItem = await createWorkItem(app, project.id, type.id, "Own item");
    const otherItem = await createWorkItem(
      app,
      project.id,
      type.id,
      "Other item",
    );
    expect(
      (await assignRequest(app, ownItem.key, { assigneeId: narrowedPerson.id }))
        .status,
    ).toBe(200);
    expect(
      (await assignRequest(app, otherItem.key, { assigneeId: holder.id }))
        .status,
    ).toBe(200);

    mockAuthenticatedSession(narrowed);
    expect((await unassignRequest(app, otherItem.key)).status).toBe(403);
    expect((await unassignRequest(app, ownItem.key)).status).toBe(200);
  });

  it("refuses 404 when a concurrent move changes the work item's project before unassignment commits", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const { project: destination } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const destinationState = await makeDefaultState(
      workspace.id,
      destination.id,
    );
    const holderA = await addPersonOnRoster({ projectId: project.id });
    const holderB = await addPersonOnRoster({ projectId: destination.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    expect(
      (await assignRequest(app, key, { assigneeId: holderA.id })).status,
    ).toBe(200);
    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow([row], "row").id;

    const racedCall = raceConcurrentMutationAgainstUnassign(
      workItemId,
      {
        projectId: destination.id,
        stateId: destinationState.id,
        key: `${destination.slug}-1`,
        assigneeId: holderB.id,
      },
      () =>
        unassignWorkItem(
          key,
          workspace.id,
          creator.id,
          "person",
          holderA.id,
          project.id,
        ),
    );

    await expect(racedCall).rejects.toMatchObject({ status: 404 });
    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    expect(after?.projectId).toBe(destination.id);
    expect(after?.assigneeId).toBe(holderB.id);
  });

  it("refuses 403 self-unassign for an API key with work_item:delete but without explicit work_item:update", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const memberUser = await addWorkspaceMember(workspace.id, "member");
    const memberPerson = await addPersonOnRoster({
      userId: memberUser.id,
      projectId: project.id,
    });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    expect(
      (await assignRequest(app, key, { assigneeId: memberPerson.id })).status,
    ).toBe(200);

    const deleteKey = await createApiKeyFor(memberUser.id, {
      project: ["read"],
      work_item: ["read", "delete"],
    });
    mockAnonymousSession();
    const response = await unassignRequest(app, key, undefined, {
      "x-api-key": deleteKey,
    });
    expect(response.status).toBe(403);
  });

  it("refuses 404 on archived projects even with stale expectedAssigneeId or already-unassigned items, after authorization", async () => {
    const { creator, workspace, project, type } = await setupProject();
    const memberUser = await addWorkspaceMember(workspace.id, "member");
    await addPersonOnRoster({ userId: memberUser.id, projectId: project.id });
    const holder = await addPersonOnRoster({ projectId: project.id });
    const staleHolder = await addPersonOnRoster({ projectId: project.id });

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const assigned = await createWorkItem(
      app,
      project.id,
      type.id,
      "Archived assigned",
    );
    const unassigned = await createWorkItem(
      app,
      project.id,
      type.id,
      "Archived unassigned",
    );
    expect(
      (await assignRequest(app, assigned.key, { assigneeId: holder.id }))
        .status,
    ).toBe(200);
    publishEventMock.mockReset();

    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    // Unauthorized caller still receives 403 before project liveness is checked.
    mockAuthenticatedSession(memberUser);
    expect(
      (await unassignRequest(app, assigned.key, staleHolder.id)).status,
    ).toBe(403);

    // Authorized caller receives 404 on stale expectedAssigneeId and already-unassigned no-op paths.
    mockAuthenticatedSession(creator);
    expect(
      (await unassignRequest(app, assigned.key, staleHolder.id)).status,
    ).toBe(404);
    expect((await unassignRequest(app, unassigned.key)).status).toBe(404);
    await expect(
      unassignWorkItem(
        unassigned.key,
        workspace.id,
        creator.id,
        "person",
        null,
        project.id,
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(publishEventMock).not.toHaveBeenCalled();
  });
});
