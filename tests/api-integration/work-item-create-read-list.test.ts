/**
 * #23's first slice: `POST /api/projects/{projectId}/work-items`,
 * `GET /api/projects/{projectId}/work-items`, `GET /api/work-items/{key}`
 * (`docs/03-features/work-items.md`, `WI-1`..`WI-4`).
 *
 * These are the first HTTP-level integration tests to ever write to `work_item` --
 * `work-item-schema.test.ts` and its siblings (PR #239) stop at direct-insert schema
 * proofs, since no route existed yet. This file drives the real routes instead.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { claimWorkItemNumber } from "../../apps/api/src/work-item/controllers/claim-work-item-number";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { setTestDatabaseTimezone } from "./helpers/database-timezone";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectAccessForWorkspaceRole,
  grantProjectRole,
  grantWorkItemProjectAccess,
  prepareAuthenticatedApiFixture,
} from "./helpers/fixtures";
import { raceProjectSoftDelete } from "./helpers/race-soft-delete";
import { ensureCreationWorkflow } from "./helpers/workflow";

// ── Fixture builders for the tables `work-item-schema.test.ts` also builds directly -- ──
// this file needs the same rows (`work_item_type`, `state_template`, `state`), but reached
// through the real HTTP routes rather than direct inserts.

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
  if (!stateTemplate) {
    throw new Error("makeDefaultState: state_template insert returned no row");
  }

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
  if (!state) throw new Error("makeDefaultState: state insert returned no row");
  return state;
}

/**
 * Adds a second user to an EXISTING workspace with the given built-in role.
 *
 * Until issue #318 (security), `requireWorkspaceCapability` read `workspace_member.role`
 * alone, never `workspace_role` -- so this helper only had to write the membership row. It
 * now also grants that built-in's capabilities ONLY when a genuine seeded `workspace_role`
 * row (`is_system = true`) backs the name (`"owner"` is the one exception -- it never gets
 * a row at all, retrofit plan R5), so this helper seeds one too, matching what
 * `seed-default-workspace-roles.ts`/`create-workspace.ts` guarantee for a real workspace.
 */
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
  if (!user) throw new Error("addWorkspaceMember: user insert returned no row");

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

/** The same as `addWorkspaceMember`, but deliberately WITHOUT a genuine `workspace_role`
 * row -- issue #318 (security): what a custom, administrator-created role that merely
 * shares a built-in's name looks like. */
async function addWorkspaceMemberWithoutGenuineRow(
  workspaceId: string,
  role: string,
) {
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
  if (!user) {
    throw new Error(
      "addWorkspaceMemberWithoutGenuineRow: user insert returned no row",
    );
  }

  await prepareAuthenticatedApiFixture(user.id);

  // Owner decision, 23 Oct: every workspace now has a genuine canonical row for each built-in
  // key. This helper models the state #318 is about, a built-in key with NO genuine row, so the
  // canonical row for the key is removed.
  await db
    .delete(schema.roleTable)
    .where(
      and(
        eq(schema.roleTable.scope, "workspace"),
        eq(schema.roleTable.workspaceId, workspaceId),
        eq(schema.roleTable.key, role),
      ),
    );

  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: user.id,
    role,
    joinedAt: new Date(),
  });

  return user;
}

async function setupProjectWithDefaultState(
  role: "member" | "admin" = "member",
) {
  const creator = await createWorkspaceMember({ role });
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

describe("API integration: work item create/read/list (#23)", () => {
  let restoreDatabaseTimezone: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    await resetTestDatabase();
    restoreDatabaseTimezone = await setTestDatabaseTimezone("Asia/Yangon");
  });
  afterEach(async () => {
    await restoreDatabaseTimezone?.();
    restoreDatabaseTimezone = undefined;
  });

  it("WI-4: lists only types whose published workflow can leave this project's default state", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const unusable = await makeWorkItemType(creator.workspace.id);
    const { project: otherProject } = await createProjectFixture({
      workspaceId: creator.workspace.id,
    });
    await makeDefaultState(creator.workspace.id, otherProject.id);
    await ensureCreationWorkflow({
      workspaceId: creator.workspace.id,
      projectId: otherProject.id,
      typeId: unusable.id,
    });
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const response = await app.request(
      `/api/projects/${project.id}/creatable-work-item-types`,
    );
    expect(response.status).toBe(200);
    const types = (await response.json()) as Array<{ id: string }>;
    expect(types.map((row) => row.id)).toContain(type.id);
    expect(types.map((row) => row.id)).not.toContain(unusable.id);
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Usable type",
    });
    expect(created.status).toBe(200);
    const rejected = await createWorkItemRequest(app, project.id, {
      typeId: unusable.id,
      title: "Unusable type",
    });
    expect(rejected.status).toBe(422);
  });

  it("creates matching UTC creation/update/SLA instants on a non-UTC PostgreSQL session", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const zone = await db.execute<{ timezone: string }>(
      sql`SELECT current_setting('TimeZone') AS timezone`,
    );
    expect(zone.rows[0]?.timezone).toBe("Asia/Yangon");
    const { app } = createApp();
    const before = Date.now();
    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "UTC creation timestamp",
    });
    const after = Date.now();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      id: string;
      key: string;
      createdAt: string;
      updatedAt: string;
    };
    expect(body.updatedAt).toBe(body.createdAt);
    expect(Date.parse(body.createdAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(body.createdAt)).toBeLessThanOrEqual(after);
    const [stored] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, body.id));
    if (!stored) throw new Error("Created work item missing");
    expect(stored.updatedAt.toISOString()).toBe(stored.createdAt.toISOString());
    expect(stored.slaStartedAt?.toISOString()).toBe(
      stored.createdAt.toISOString(),
    );
    const read = await app.request(`/api/work-items/${body.key}`);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      createdAt: body.createdAt,
      updatedAt: body.updatedAt,
    });
  });

  it("WI-4: creates a work item with the right key format and shape", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Fix the login bug",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;

    expect(body.key).toBe(`${project.slug}-1`);
    expect(body.number).toBe(1);
    expect(body.title).toBe("Fix the login bug");
    expect(body.projectId).toBe(project.id);
    expect(body.workspaceId).toBe(creator.workspace.id);
    expect(body.typeId).toBe(type.id);
    expect(body.version).toBe(1);
    expect(body.customerVisibility).toBe("private");

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, body.id as string));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toBe(`${project.slug}-1`);
  });

  it("#499: a project deleted before its number claim cannot receive a new work item", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();
    const [before] = await db
      .select({ lastTaskNumber: schema.projectTable.lastTaskNumber })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, project.id));

    const race = await raceProjectSoftDelete(
      project.id,
      async () =>
        await createWorkItemRequest(app, project.id, {
          typeId: type.id,
          title: "Must not be created",
        }),
    );
    expect(race.blockedOnRowLock).toBe(true);
    if (race.operation.status === "rejected") throw race.operation.reason;
    expect(race.operation.value.status).toBe(404);

    const [after] = await db
      .select({ lastTaskNumber: schema.projectTable.lastTaskNumber })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, project.id));
    expect(after?.lastTaskNumber).toBe(before?.lastTaskNumber);
    const items = await db
      .select({ id: schema.workItemTable.id })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(items).toHaveLength(0);
    const activity = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable);
    expect(activity).toHaveLength(0);
  });

  it("#499: the project number claim refuses an archived project", async () => {
    const { project } = await setupProjectWithDefaultState();
    const [before] = await db
      .select({ lastTaskNumber: schema.projectTable.lastTaskNumber })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, project.id));

    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    const error = await claimWorkItemNumber(project.id, db).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(HTTPException);
    expect((error as HTTPException).status).toBe(404);

    const [after] = await db
      .select({ lastTaskNumber: schema.projectTable.lastTaskNumber })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, project.id));
    expect(after?.lastTaskNumber).toBe(before?.lastTaskNumber);
  });

  it("WI-2: concurrent creates in the same project get distinct, sequential numbers", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const CONCURRENCY = 8;
    const responses = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        createWorkItemRequest(app, project.id, {
          typeId: type.id,
          title: `Concurrent item ${i}`,
        }),
      ),
    );

    expect(responses.map((r) => r.status)).toEqual(
      Array(CONCURRENCY).fill(200),
    );

    const bodies = (await Promise.all(
      responses.map((r) => r.json()),
    )) as Array<{ number: number; key: string }>;

    const numbers = bodies.map((b) => b.number).sort((a, b) => a - b);
    expect(numbers).toEqual(
      Array.from({ length: CONCURRENCY }, (_, i) => i + 1),
    );

    const keys = new Set(bodies.map((b) => b.key));
    expect(keys.size).toBe(CONCURRENCY);
    for (const body of bodies) {
      expect(body.key).toBe(`${project.slug}-${body.number}`);
    }

    // The `work_item` rows themselves agree with the responses -- not just the HTTP layer.
    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows).toHaveLength(CONCURRENCY);
    expect(new Set(rows.map((r) => r.number)).size).toBe(CONCURRENCY);
    expect(new Set(rows.map((r) => r.key)).size).toBe(CONCURRENCY);
  });

  it("WI-1: rejects a cross-workspace project/type pairing with a clean 400, not a raw constraint violation", async () => {
    const { creator, project } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    // A type that belongs to a DIFFERENT workspace entirely.
    const otherCreator = await createWorkspaceMember({ role: "member" });
    const otherType = await makeWorkItemType(otherCreator.workspace.id);

    const response = await createWorkItemRequest(app, project.id, {
      typeId: otherType.id,
      title: "Should be rejected",
    });
    expect(response.status).toBe(400);
    const body = await response.text();
    expect(body).not.toMatch(/constraint|violat/i);

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows).toHaveLength(0);
  });

  it("WI-1: rejects an unknown typeId with a clean 400", async () => {
    const { creator, project } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: "does-not-exist",
      title: "Should be rejected",
    });
    expect(response.status).toBe(400);
  });

  it("issue #347: an unknown typeId and a real-but-foreign-workspace typeId answer byte-identically, not a distinguishing message", async () => {
    const { creator, project } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app: unknownApp } = createApp();

    const unknownResponse = await createWorkItemRequest(
      unknownApp,
      project.id,
      { typeId: "does-not-exist", title: "Unknown type" },
    );

    // A type that genuinely exists, but in a DIFFERENT workspace.
    const otherCreator = await createWorkspaceMember({ role: "member" });
    const otherType = await makeWorkItemType(otherCreator.workspace.id);
    const { app: foreignApp } = createApp();

    const foreignResponse = await createWorkItemRequest(
      foreignApp,
      project.id,
      { typeId: otherType.id, title: "Foreign-workspace type" },
    );

    // Before #347, the unknown case answered "Unknown work item type" and the
    // foreign-workspace case answered "Work item type does not belong to the
    // project's workspace" -- a cross-tenant existence bit for `work_item_type` ids
    // (an attacker could tell "this id doesn't exist" from "this id belongs to
    // someone else"), the same class #290/#307 closed in
    // `workspace-access-middleware.ts`. Both now answer identically.
    expect(unknownResponse.status).toBe(400);
    expect(foreignResponse.status).toBe(400);
    await expect(unknownResponse.text()).resolves.toBe(
      "Work item type does not belong to the project's workspace",
    );
    await expect(foreignResponse.text()).resolves.toBe(
      "Work item type does not belong to the project's workspace",
    );

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows).toHaveLength(0);
  });

  it("WI-3: rejects an empty title", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "",
    });
    expect(response.status).toBe(400);

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows).toHaveLength(0);
  });

  it("WI-3: rejects a title over 500 characters", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "x".repeat(501),
    });
    expect(response.status).toBe(400);
  });

  it("WI-3: accepts a title of exactly 500 characters", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "x".repeat(500),
    });
    expect(response.status).toBe(200);
  });

  it("rejects create when the project has no default state configured", async () => {
    const creator = await createWorkspaceMember({ role: "member" });
    const { project } = await createProjectFixture({
      workspaceId: creator.workspace.id,
    });
    await grantWorkItemProjectAccess(creator.user.id, project.id);
    const type = await makeWorkItemType(creator.workspace.id);
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "No default state",
    });
    expect(response.status).toBe(400);
  });

  it("S4 (independent Opus security review of PR #271, partial): a NUL byte in title or description is a 400 on create too, not a 500", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const titleWithNul = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "a\u0000b",
    });
    expect(titleWithNul.status).toBe(400);

    const descriptionValueWithNul = await createWorkItemRequest(
      app,
      project.id,
      {
        typeId: type.id,
        title: "Description NUL value",
        description: { t: "a\u0000b" },
      },
    );
    expect(descriptionValueWithNul.status).toBe(400);

    const descriptionKeyWithNul = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Description NUL key",
      description: { "a\u0000": 1 },
    });
    expect(descriptionKeyWithNul.status).toBe(400);

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows).toHaveLength(0);
  });

  it("T4 (independent Opus security review of PR #271, delta round): a NUL byte in typeId is a 400 on create, not a 500", async () => {
    const { creator, project } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: "a\u0000b",
      title: "NUL typeId",
    });
    expect(response.status).toBe(400);

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows).toHaveLength(0);
  });

  it("T4 (independent Opus security review of PR #271, delta round): a NUL byte in the {projectId} path param is a 400, not a 503, on create and list", async () => {
    const { creator, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const createResponse = await createWorkItemRequest(app, "a\u0000b", {
      typeId: type.id,
      title: "NUL projectId",
    });
    expect(createResponse.status).toBe(400);

    const listResponse = await app.request(
      `/api/projects/${encodeURIComponent("a\u0000b")}/work-items`,
    );
    expect(listResponse.status).toBe(400);
  });

  it("#310: a NUL byte in a query filter (state) is a 400, not a 500", async () => {
    const { creator, project } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/projects/${project.id}/work-items?state=${encodeURIComponent("a\u0000b")}`,
    );
    expect(response.status).toBe(400);
  });

  it("T4 (independent Opus security review of PR #271, delta round): a NUL byte in the {key} path param is a 400, not a 500, on GET", async () => {
    const { creator } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/work-items/${encodeURIComponent("a\u0000b")}`,
    );
    expect(response.status).toBe(400);
  });

  it("permissions: a caller without work_item:create on the project is refused (403)", async () => {
    const { project, type } = await setupProjectWithDefaultState();
    const workspaceId = (
      await db.query.projectTable.findFirst({
        where: eq(schema.projectTable.id, project.id),
      })
    )?.workspaceId as string;
    const viewer = await addWorkspaceMember(workspaceId, "viewer");
    await grantProjectAccessForWorkspaceRole(viewer.id, workspaceId, "viewer");
    mockAuthenticatedSession(viewer);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Viewer should not be able to create this",
    });
    expect(response.status).toBe(403);

    const rows = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.projectId, project.id));
    expect(rows).toHaveLength(0);
  });

  describe("issue #318 (security): a custom row sharing a built-in name grants none of that built-in's capabilities", () => {
    // The repro from the issue and the Opus review of PR #315 (S2): a holder of only
    // `ac:create` + `member:update` creates a role literally named "manager" with only
    // `work_item:read` declared, self-assigns it, and used to read as a built-in manager with
    // all 57 of that role's capabilities -- `work_item:create` among them. Reproduced here
    // at the `workspace_member.role` layer `requireWorkspaceCapability` actually reads,
    // which is what `addWorkspaceMemberWithoutGenuineRow` models: a row that names a
    // `BUILT_IN_ROLES` key but has no accompanying `workspace_role` row at all.
    //
    // Only `manager` and `lead` are exercised here (both hold `work_item:create`,
    // `admin`/`member`/`viewer` do not need this case at all: `createWorkspace` seeds a
    // GENUINE row for those three at workspace-creation time, so every real workspace
    // already has a genuine one to collide with -- `create-workspace-role.ts`'s existing
    // "name already taken" check refused them even before this issue, and
    // `workspace-role-writes.test.ts`'s reserved-name tests cover create directly.
    // `customer`/`instance_admin` are excluded from CAPABILITY escalation here because
    // neither built-in holds `work_item:create` at all (`customer` is portal-only,
    // `instance_admin` holds only `instance:*`) -- they are still reserved at creation
    // (`workspace-role-writes.test.ts`) and `resolve-identity.ts`'s own S1 tests cover
    // their scope-mismatch handling.
    const neverSeededBuiltInRoles = ["manager", "lead"] as const;

    for (const role of neverSeededBuiltInRoles) {
      it(`a "${role}"-named row with no genuine workspace_role row is refused work_item:create (403), and nothing is written`, async () => {
        const { project, type } = await setupProjectWithDefaultState();
        const workspaceId = (
          await db.query.projectTable.findFirst({
            where: eq(schema.projectTable.id, project.id),
          })
        )?.workspaceId as string;
        const escalated = await addWorkspaceMemberWithoutGenuineRow(
          workspaceId,
          role,
        );
        // Reach to the project, so the 403 below is the workspace-capability refusal under
        // test and not the project-reach 404 (#720).
        await grantProjectAccessForWorkspaceRole(
          escalated.id,
          workspaceId,
          role,
        );
        mockAuthenticatedSession(escalated);
        const { app } = createApp();

        const response = await createWorkItemRequest(app, project.id, {
          typeId: type.id,
          title: `Should not be created via a fake "${role}" row`,
        });
        expect(response.status).toBe(403);

        const rows = await db
          .select()
          .from(schema.workItemTable)
          .where(eq(schema.workItemTable.projectId, project.id));
        expect(rows).toHaveLength(0);
      });
    }

    it("the negative control: a GENUINE 'manager' row (a real workspace_role row with is_system = true) DOES get work_item:create -- proves the refusal above is about genuineness, not the name", async () => {
      const { project, type } = await setupProjectWithDefaultState();
      const workspaceId = (
        await db.query.projectTable.findFirst({
          where: eq(schema.projectTable.id, project.id),
        })
      )?.workspaceId as string;
      // `addWorkspaceMember` (unlike the `...WithoutGenuineRow` variant above) seeds a
      // genuine `is_system = true` row for the name it's given.
      const genuineManager = await addWorkspaceMember(workspaceId, "manager");
      await grantProjectAccessForWorkspaceRole(
        genuineManager.id,
        workspaceId,
        "manager",
      );
      mockAuthenticatedSession(genuineManager);
      const { app } = createApp();

      const response = await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "A real manager may create this",
      });
      expect(response.status).toBe(200);
    });

    it("a custom role's OWN declared legacy permission is irrelevant to this gate either way -- work_item:create is refused for a 'manager'-named row holding only work_item:read, genuine or not", async () => {
      const { project, type } = await setupProjectWithDefaultState();
      const workspaceId = (
        await db.query.projectTable.findFirst({
          where: eq(schema.projectTable.id, project.id),
        })
      )?.workspaceId as string;
      const escalated = await addWorkspaceMemberWithoutGenuineRow(
        workspaceId,
        "manager",
      );
      await grantProjectAccessForWorkspaceRole(
        escalated.id,
        workspaceId,
        "manager",
      );
      // The attacker's own custom row, exactly as the issue's repro describes it: a real
      // `workspace_role` row named "manager" whose DECLARED permission is only
      // `work_item:read` -- but it is a CUSTOM row (`is_system` defaults to `false`), so it
      // does not make the membership row above genuine.
      await db.insert(schema.workspaceRoleTable).values({
        workspaceId,
        role: "manager",
        permission: JSON.stringify({ work_item: ["read"] }),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      mockAuthenticatedSession(escalated);
      const { app } = createApp();

      const response = await createWorkItemRequest(app, project.id, {
        typeId: type.id,
        title: "Should still be refused",
      });
      expect(response.status).toBe(403);
    });
  });

  describe("issue #320 (security), S4: 'customer'/'instance_admin' as a literal workspace_member.role string", () => {
    // Opus review of #320, finding S4 (pre-existing on `main`): a `workspace_member` row
    // whose `role` is literally `"customer"` used to pass the legacy read at
    // `require-workspace-capability.ts:194` (`Object.hasOwn(BUILT_IN_ROLES, role)`, with no
    // scope check at all -- unlike `resolve-identity.ts`'s `isBuiltInWorkspaceRoleKey`,
    // which already refused `customer`/`instance_admin` by `scope !== "workspace"`) and got
    // 200 on a work-item read, although the permission matrix says a customer gets 403 and
    // `customer` is "off the ladder ... never a workspace role" (rbac.md). This issue's
    // genuine-row requirement closes it from a different angle than a scope check would:
    // `customer` (organisation-scope) and `instance_admin` (instance-scope) are BOTH never
    // seeded a `workspace_role` row in any workspace (`seed-default-workspace-roles.ts`
    // only ever inserts `viewer`/`member`/`admin`), so neither can ever be `is_system`, so
    // `isGenuineBuiltInRoleGrant` denies both unconditionally -- the same mechanism that
    // closes `manager`/`lead`.
    function listWorkItemsRequest(
      app: ReturnType<typeof createApp>["app"],
      projectId: string,
    ) {
      return app.request(`/api/projects/${projectId}/work-items`);
    }

    for (const reservedRole of ["customer", "instance_admin"] as const) {
      it(`a workspace_member row literally named "${reservedRole}" gets no work_item:read capability, and 403s on the real route`, async () => {
        const { project } = await setupProjectWithDefaultState();
        const workspaceId = (
          await db.query.projectTable.findFirst({
            where: eq(schema.projectTable.id, project.id),
          })
        )?.workspaceId as string;
        const asReservedRole = await addWorkspaceMemberWithoutGenuineRow(
          workspaceId,
          reservedRole,
        );
        await grantProjectRole(asReservedRole.id, project.id, []);
        mockAuthenticatedSession(asReservedRole);
        const { app } = createApp();

        const response = await listWorkItemsRequest(app, project.id);
        expect(response.status, reservedRole).toBe(403);
      });
    }
  });

  it("issue #290: a caller with no workspace membership at all gets the same 400 an unknown project id gets, not a distinguishing 403", async () => {
    const { project, type } = await setupProjectWithDefaultState();
    const stranger = await createWorkspaceMember({ role: "member" }); // a DIFFERENT workspace
    mockAuthenticatedSession(stranger.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Stranger should not reach this project",
    });

    // Before #290, `workspaceAccess.fromProject` answered 403 for a project the
    // caller can't reach, distinguishable from an unknown project id. Since #720 this
    // route requires project reach (`api-design.md`: out of reach is the same 404 as
    // missing), so it answers exactly like the unknown-id case, never a 403.
    expect(response.status).toBe(404);
    const unknown = await createWorkItemRequest(app, "no-such-project-id", {
      typeId: type.id,
      title: "Stranger should not reach this project",
    });
    expect(unknown.status).toBe(404);
    await expect(response.text()).resolves.toBe(await unknown.text());
  });

  it("GET /api/work-items/{key}: returns the right shape, and 404s on a nonexistent key", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Read me back",
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { key: string; id: string };

    const read = await app.request(`/api/work-items/${createdBody.key}`, {
      headers: {},
    });
    expect(read.status).toBe(200);
    const readBody = (await read.json()) as Record<string, unknown>;
    expect(readBody.id).toBe(createdBody.id);
    expect(readBody.key).toBe(createdBody.key);
    expect(readBody.title).toBe("Read me back");
    expect(readBody.defaultCommentVisibility).toBe("internal");

    const missing = await app.request(`/api/work-items/${project.slug}-999999`);
    expect(missing.status).toBe(404);
  });

  it("GET /api/work-items/{key}: 404s (not 403) for a key that exists but belongs to a workspace the caller isn't a member of", async () => {
    // #23's mandatory Opus security review of PR #261, finding F2: `work_item.key` is
    // guessable ({project.slug}-{number}), so a 403-vs-404 split between "not yours" and
    // "not there" would let a caller enumerate which project slugs exist anywhere and
    // roughly how many work items each holds, without ever being a member of that
    // workspace. `require-work-item-reach.ts` now catches the 403
    // `validateWorkspaceAccess` throws for a non-member and re-throws 404, matching
    // `tests/permissions/matrix.fixture.json`'s declared `"outOfReach": "404 not_found"`
    // for this route.
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Not yours",
    });
    const createdBody = (await created.json()) as { key: string };

    // A caller who is not a member of ANY workspace containing this item.
    const stranger = await createWorkspaceMember({ role: "member" });
    mockAuthenticatedSession(stranger.user);

    const response = await app.request(`/api/work-items/${createdBody.key}`);
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).toBe("Work item not found");
  });

  it("S2 (independent Opus security review of PR #271): GET /api/work-items/{key} 404s once its project is soft-deleted, matching #202/PR #204's freeze invariant", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Frozen by project deletion",
    });
    const createdBody = (await created.json()) as { key: string };

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date(), purgeAfter: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    const response = await app.request(`/api/work-items/${createdBody.key}`);
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).toBe("Work item not found");
  });

  it("S2 (independent Opus security review of PR #271): GET /api/projects/{projectId}/work-items 404s once the project is soft-deleted", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Still listed?",
    });

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date(), purgeAfter: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    const response = await app.request(
      `/api/projects/${project.id}/work-items`,
    );
    expect(response.status).toBe(404);
  });

  it("GET /api/projects/{projectId}/work-items: lists the project's items, oldest first by default (#310: default sort is key/asc)", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "First",
    });
    await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Second",
    });

    const response = await app.request(
      `/api/projects/${project.id}/work-items`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ title: string; number: number }>;
      page: { nextCursor: string | null; hasMore: boolean };
      meta: { total: number };
    };
    expect(body.data).toHaveLength(2);
    expect(body.data.map((i) => i.title)).toEqual(["First", "Second"]);
    expect(body.data.map((i) => i.number)).toEqual([1, 2]);
    expect(body.page.hasMore).toBe(false);
    expect(body.page.nextCursor).toBeNull();
    expect(body.meta.total).toBe(2);
  });

  it("#310: each item resolves stateName/stateCategory and a null assigneeName when unassigned", async () => {
    const { creator, project, type, state } =
      await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Resolve me",
    });

    const stateTemplate = await db.query.stateTemplateTable.findFirst({
      where: eq(schema.stateTemplateTable.id, state.stateTemplateId),
    });

    const response = await app.request(
      `/api/projects/${project.id}/work-items`,
    );
    const body = (await response.json()) as {
      data: Array<{
        stateName: string;
        stateCategory: string;
        assigneeId: string | null;
        assigneeName: string | null;
      }>;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.stateName).toBe(stateTemplate?.name);
    expect(body.data[0]?.stateCategory).toBe("backlog");
    expect(body.data[0]?.assigneeId).toBeNull();
    expect(body.data[0]?.assigneeName).toBeNull();
  });

  it("GET /api/projects/{projectId}/work-items: excludes archived and deleted items", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Will be archived",
    });
    const createdBody = (await created.json()) as { id: string };
    await db
      .update(schema.workItemTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.workItemTable.id, createdBody.id));

    const response = await app.request(
      `/api/projects/${project.id}/work-items`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown[] };
    expect(body.data).toHaveLength(0);
  });
});
