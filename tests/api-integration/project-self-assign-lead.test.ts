/**
 * 16 Dec 2026 design, `project:self_assign_lead`: a session-authenticated staff workspace
 * owner/admin/manager whose own eligible workspace grants hold `project:manage_members`,
 * `project:self_assign_lead`, and the full rank and capability parity of the target role may
 * write themselves onto a project roster as `project-lead`, and step down to
 * `project-member`. Every other credential, role, or roster shape is refused.
 *
 * Covers the 16 verification scenarios of the approved Revision 4 design
 * (`docs/superpowers/specs/2026-12-16-project-self-assign-lead-design.md` §6): eligible
 * self-add/promotion/step-down/idempotent retries, refusals (API key, impersonation-free
 * custom roles, inherited/external rows, viewer/custom targets, disabled capability, stale
 * workspace role), provenance (`granted_by_person_id` semantics), and workspace-removal
 * revocation of self-issued grants.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BUILT_IN_ROLES,
  can,
  defaultRolePayloads,
  expandCapabilities,
} from "@taskdesk/permissions";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { projectMembershipKeys } from "../../apps/api/src/identity/membership-projection";
import { createApp } from "../../apps/api/src/index";
import { canReadNativeInboxCandidate } from "../../apps/api/src/notification/native-inbox-reach";
import { findCurrentNotificationResource } from "../../apps/api/src/notification/repository";
import { resolveIdentity } from "../../apps/api/src/permissions/resolve-identity";
import { loadProjectAncestorIds } from "../../apps/api/src/project/hierarchy.repository";
import { resolveRosterActorAuthority } from "../../apps/api/src/project/members/actor";
import { resolveRosterRole } from "../../apps/api/src/project/members/roster.repository";
import {
  addProjectMember,
  listProjectMembers,
  updateProjectMemberRole,
} from "../../apps/api/src/project/members/service";
import deleteAccountData from "../../apps/api/src/user/controllers/delete-account-data";
import { projectAncestryFor } from "../../apps/api/src/utils/project-ancestry";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { seedWorkspaceBuiltInRoles } from "../../apps/api/src/workspace/built-in-roles.repository";
import { mockAnonymousSession } from "./helpers/auth";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import { signUpUser } from "./helpers/organization-http";
import { projectKey } from "./helpers/project-key";
import { makeApiKey } from "./helpers/reach-world";
import {
  createWorkspaceRoleNative,
  updateWorkspaceRoleNative,
} from "./helpers/workspace-role-write-http";
import { createWorkspaceNative } from "./helpers/workspace-write-http";

type App = ReturnType<typeof createApp>["app"];
type Actor = Awaited<ReturnType<typeof signUpUser>>;

type JsonBody = {
  callerPersonId?: string;
  selfAssignableRoleKeys?: string[];
  members?: Array<Record<string, unknown>>;
  [key: string]: unknown;
};

async function call(
  app: App,
  cookie: string,
  method: string,
  p: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const init = {
    method,
    headers: { "content-type": "application/json", cookie, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  const response =
    method === "GET"
      ? await app.request(p, init)
      : await csrfRequest(app, p, init, cookie);
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON body (plain-text error message)
  }
  return {
    status: response.status,
    text,
    json: (json ?? {}) as JsonBody,
  };
}

async function personIdOf(userId: string) {
  const [row] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId))
    .limit(1);
  if (!row) throw new Error("person not provisioned");
  return row.id;
}

type World = { app: App; owner: Actor; workspaceId: string };

async function newWorld(): Promise<World> {
  const { app } = createApp();
  const owner = await signUpUser(app);
  const ws = await createWorkspaceNative(app, owner.cookie, { name: "Acme" });
  expect(ws.status).toBe(200);
  return { app, owner, workspaceId: ((await ws.json()) as { id: string }).id };
}

/**
 * A workspace `manager`: canonical `role` rows are seeded at workspace creation; the legacy
 * `workspace_role` row the member writes still read is added here (same shape production
 * workspaces carry). The canonical row drives authority and carries `project:self_assign_lead`.
 */
async function addManager(world: World, workspaceId = world.workspaceId) {
  const actor = await signUpUser(world.app);
  await db
    .insert(schema.workspaceRoleTable)
    .values({
      workspaceId,
      role: "manager",
      permission: JSON.stringify(defaultRolePayloads.admin),
      isSystem: true,
    })
    .onConflictDoNothing();
  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: actor.user.id,
    role: "manager",
    joinedAt: new Date(),
  });
  return actor;
}

async function addMember(
  world: World,
  role: string,
  workspaceId = world.workspaceId,
) {
  const actor = await signUpUser(world.app);
  const added = await call(
    world.app,
    world.owner.cookie,
    "POST",
    `/api/workspace/${workspaceId}/members`,
    { userId: actor.user.id, role },
  );
  expect(added.status, JSON.stringify(added.json)).toBe(200);
  return actor;
}

async function createProject(
  world: World,
  actor: Actor,
  workspaceId = world.workspaceId,
) {
  const slug = projectKey();
  const response = await call(world.app, actor.cookie, "POST", "/api/project", {
    workspaceId,
    name: "P",
    icon: "Folder",
    slug,
  });
  return {
    status: response.status,
    id: ((response.json as { id?: string } | null)?.id ?? "") as string,
    slug,
  };
}

async function projectStatus(world: World, actor: Actor, projectId: string) {
  return (
    await call(world.app, actor.cookie, "GET", `/api/project/${projectId}`)
  ).status;
}

async function membersGet(world: World, actor: Actor, projectId: string) {
  const response = await call(
    world.app,
    actor.cookie,
    "GET",
    `/api/projects/${projectId}/members`,
  );
  return response;
}

function rosterEntry(json: JsonBody, personId: string) {
  return (json.members ?? []).find((entry) => entry.personId === personId);
}

/**
 * The `RosterActor` the members routes build for `user` on `projectId` — identical derivation
 * to `resolveRosterActor`, minus the HTTP context. Used to pin the dedicated refusal codes
 * (`422 person_not_eligible`, `403 cannot_grant_to_self`) where the reach middleware would
 * already have answered 403/404 before the service could run.
 */
async function actorFor(
  world: World,
  user: { id: string },
  projectId: string,
  credential: "session" | "api_key" = "session",
) {
  const identity = await resolveIdentity({
    userId: user.id,
    credential,
    ...(credential === "api_key"
      ? {
          apiKey: {
            enabled: true,
            ownerUserId: user.id,
            capabilities: ["project:read", "project:manage_members"],
          },
        }
      : {}),
  });
  if (!identity) throw new Error("identity not resolved");
  const [project] = await db
    .select({ organisationId: schema.projectTable.organisationId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, projectId))
    .limit(1);
  if (!project) throw new Error("project missing");
  const isInstanceAdmin = can(identity, "instance:admin", "instance", {
    instance: true,
  });
  const authority = resolveRosterActorAuthority(identity, {
    workspaceId: world.workspaceId,
    projectId,
    organisationId: project.organisationId,
    ancestorProjectIds: isInstanceAdmin
      ? []
      : await loadProjectAncestorIds(db, world.workspaceId, projectId),
    isInstanceAdmin,
  });
  return {
    personId: identity.personId,
    rank: authority.rank,
    actorId: user.id,
    actorType: "person" as const,
    held: authority.held,
    canManageMembers: authority.canManageMembers,
    credential: authority.credential,
    eligibleSelfWorkspaceRole: authority.eligibleSelfWorkspaceRole,
    workspaceSelfHeld: authority.workspaceSelfHeld,
    workspaceSelfRank: authority.workspaceSelfRank,
  };
}

/** The HTTPException a service call throws, or null when it returns normally. */
async function thrown(promise: Promise<unknown>) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error as { status?: number; message?: string };
  }
}

async function setWorkspaceRoleCapabilities(
  workspaceId: string,
  key: string,
  capabilities: readonly string[],
) {
  await db
    .update(schema.roleTable)
    .set({ capabilities: [...capabilities].sort(), updatedAt: new Date() })
    .where(
      and(
        eq(schema.roleTable.scope, "workspace"),
        eq(schema.roleTable.workspaceId, workspaceId),
        eq(schema.roleTable.key, key),
      ),
    );
}

async function managerCapsWithout(workspaceId: string, ...removed: string[]) {
  await setWorkspaceRoleCapabilities(
    workspaceId,
    "manager",
    BUILT_IN_ROLES.manager.capabilities.filter(
      (name) => !removed.includes(name),
    ),
  );
}

async function workspaceRoleRow(workspaceId: string, key: string) {
  const [row] = await db
    .select({
      id: schema.roleTable.id,
      key: schema.roleTable.key,
      rank: schema.roleTable.rank,
      capabilities: schema.roleTable.capabilities,
      isSystem: schema.roleTable.isSystem,
      isEditable: schema.roleTable.isEditable,
    })
    .from(schema.roleTable)
    .where(
      and(
        eq(schema.roleTable.scope, "workspace"),
        eq(schema.roleTable.workspaceId, workspaceId),
        eq(schema.roleTable.key, key),
      ),
    )
    .limit(1);
  return row;
}

async function directGrants(personId: string, projectId?: string) {
  return db
    .select({
      id: schema.membershipGrantTable.id,
      scopeId: schema.membershipGrantTable.scopeId,
      sourceKind: schema.membershipGrantTable.sourceKind,
      directOrigin: schema.membershipGrantTable.directOrigin,
      grantedBy: schema.membershipGrantTable.grantedByPersonId,
      revokedAt: schema.membershipGrantTable.revokedAt,
      revocationReason: schema.membershipGrantTable.revocationReason,
      membershipId: schema.membershipGrantTable.membershipId,
      roleKey: schema.roleTable.key,
    })
    .from(schema.membershipGrantTable)
    .innerJoin(
      schema.roleTable,
      eq(schema.roleTable.id, schema.membershipGrantTable.roleId),
    )
    .where(
      and(
        eq(schema.membershipGrantTable.personId, personId),
        eq(schema.membershipGrantTable.scope, "project"),
        projectId === undefined
          ? undefined
          : eq(schema.membershipGrantTable.scopeId, projectId),
      ),
    );
}

async function projectMemberships(personId: string, projectId: string) {
  return db
    .select({ id: schema.membershipTable.id, roleKey: schema.roleTable.key })
    .from(schema.membershipTable)
    .innerJoin(
      schema.roleTable,
      eq(schema.roleTable.id, schema.membershipTable.roleId),
    )
    .where(
      and(
        eq(schema.membershipTable.personId, personId),
        eq(schema.membershipTable.scope, "project"),
        eq(schema.membershipTable.scopeId, projectId),
      ),
    );
}

async function auditRows(projectId: string) {
  return db
    .select({
      action: schema.auditLogTable.action,
      actorType: schema.auditLogTable.actorType,
      actorId: schema.auditLogTable.actorId,
      entityId: schema.auditLogTable.entityId,
      workspaceId: schema.auditLogTable.workspaceId,
      projectId: schema.auditLogTable.projectId,
      before: schema.auditLogTable.before,
      after: schema.auditLogTable.after,
    })
    .from(schema.auditLogTable)
    .where(eq(schema.auditLogTable.projectId, projectId))
    .orderBy(schema.auditLogTable.seq);
}

async function typeIdFor(workspaceId: string) {
  const [row] = await db
    .select({ id: schema.workItemTypeTable.id })
    .from(schema.workItemTypeTable)
    .where(eq(schema.workItemTypeTable.workspaceId, workspaceId))
    .limit(1);
  if (!row) throw new Error("no default work item type");
  return row.id;
}

/** An IdP `jit_default` workspace grant on the canonical `manager` role row. */
async function insertIdpWorkspaceManagerGrant(
  world: World,
  user: { id: string; email: string },
  personId: string,
) {
  const manager = await workspaceRoleRow(world.workspaceId, "manager");
  if (!manager) throw new Error("manager role row missing");
  const [ownerPerson] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, world.owner.user.id));
  if (!ownerPerson) throw new Error("owner person missing");
  const connectionId = `idp-conn-${randomUUID()}`;
  await db.insert(schema.identityConnectionTable).values({
    id: connectionId,
    providerType: "entra",
    portalScope: "agent",
    organisationId: null,
    defaultWorkspaceId: world.workspaceId,
    displayName: "Agent Entra",
    issuer: "https://login.microsoftonline.com/tenant/v2.0",
    tenantId: "12345678-1234-4234-8234-123456789012",
    clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    clientSecret: Buffer.from("fixture-secret"),
    redirectUri: "http://localhost:1337/api/auth/identity/cb",
    scopes: ["openid"],
    claimMapping: { version: 1, displayName: "name" },
    domainBindings: [],
    jitPolicy: { enabled: true, default_role_id: manager.id },
    maxRoleRank: 60,
    enabled: true,
    createdBy: ownerPerson.id,
    updatedBy: ownerPerson.id,
  });
  const [externalIdentity] = await db
    .insert(schema.externalIdentityTable)
    .values({
      identityConnectionId: connectionId,
      personId,
      userId: user.id,
      issuer: "https://login.microsoftonline.com/tenant/v2.0",
      subject: `subject-${randomUUID()}`,
      userNameSnapshot: "idp-manager",
      emailSnapshot: user.email,
      active: true,
      provisionedVia: "jit",
    })
    .returning();
  if (!externalIdentity) throw new Error("external identity fixture");
  const [grant] = await db
    .insert(schema.membershipGrantTable)
    .values({
      personId,
      externalIdentityId: externalIdentity.id,
      identityConnectionId: connectionId,
      scope: "workspace",
      scopeId: world.workspaceId,
      roleId: manager.id,
      sourceKind: "jit_default",
      seesAll: false,
    })
    .returning();
  if (!grant) throw new Error("idp grant fixture");
  await db.transaction((tx) =>
    projectMembershipKeys(tx, [
      { personId, scope: "workspace", scopeId: world.workspaceId },
    ]),
  );
  return grant;
}

beforeEach(async () => {
  await resetTestDatabase();
});

describe("project:self_assign_lead — eligible self-writes", () => {
  it("Scenario 1: the same manager can self-assign in an enabled workspace but not a disabled one", async () => {
    const world = await newWorld();
    const wsB = await createWorkspaceNative(world.app, world.owner.cookie, {
      name: "Bravo",
    });
    const workspaceBId = ((await wsB.json()) as { id: string }).id;
    const manager = await addManager(world);
    // Same person is a `manager` in workspace B too.
    await db
      .insert(schema.workspaceRoleTable)
      .values({
        workspaceId: workspaceBId,
        role: "manager",
        permission: JSON.stringify(defaultRolePayloads.admin),
        isSystem: true,
      })
      .onConflictDoNothing();
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: workspaceBId,
      userId: manager.user.id,
      role: "manager",
      joinedAt: new Date(),
    });
    const personId = await personIdOf(manager.user.id);

    const projectA = await createProject(world, world.owner);
    const projectB = await createProject(world, world.owner, workspaceBId);
    expect(projectA.status).toBe(200);
    expect(projectB.status).toBe(200);

    // Workspace A (enabled): offered and accepted.
    const rosterA = await membersGet(world, manager, projectA.id);
    expect(rosterA.status).toBe(200);
    expect(rosterA.json.callerPersonId).toBe(personId);
    expect(rosterA.json.selfAssignableRoleKeys).toEqual(["project-lead"]);
    const add = await call(
      world.app,
      manager.cookie,
      "POST",
      `/api/projects/${projectA.id}/members`,
      { personId, roleKey: "project-lead" },
    );
    expect(add.status, JSON.stringify(add.json)).toBe(200);
    const grants = await directGrants(personId, projectA.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      sourceKind: "direct",
      directOrigin: "admin",
      grantedBy: personId,
      roleKey: "project-lead",
      revokedAt: null,
    });

    // Workspace B (self_assign_lead removed): nothing offered, self-write refused.
    await managerCapsWithout(workspaceBId, "project:self_assign_lead");
    const rosterB = await membersGet(world, manager, projectB.id);
    expect(rosterB.status).toBe(200);
    expect(rosterB.json.selfAssignableRoleKeys).toEqual([]);
    const refused = await call(
      world.app,
      manager.cookie,
      "POST",
      `/api/projects/${projectB.id}/members`,
      { personId, roleKey: "project-lead" },
    );
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("cannot_grant_to_self");
  });

  it("Scenario 14: an existing project-lead on the project stays intact", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const member = await addMember(world, "member");
    const project = await createProject(world, world.owner);
    const memberPersonId = await personIdOf(member.user.id);
    const managerPersonId = await personIdOf(manager.user.id);

    const granted = await call(
      world.app,
      world.owner.cookie,
      "POST",
      `/api/projects/${project.id}/members`,
      { personId: memberPersonId, roleKey: "project-lead" },
    );
    expect(granted.status).toBe(200);

    const add = await call(
      world.app,
      manager.cookie,
      "POST",
      `/api/projects/${project.id}/members`,
      { personId: managerPersonId, roleKey: "project-lead" },
    );
    expect(add.status).toBe(200);

    const roster = await membersGet(world, manager, project.id);
    const entryMember = rosterEntry(roster.json, memberPersonId);
    const entryManager = rosterEntry(roster.json, managerPersonId);
    expect(entryMember).toMatchObject({
      roleKey: "project-lead",
      source: "direct",
    });
    expect(entryManager).toMatchObject({
      roleKey: "project-lead",
      source: "direct",
    });
    // The pre-existing grant was not re-issued or re-provenanced.
    const memberGrant = (await directGrants(memberPersonId, project.id))[0];
    expect(memberGrant?.grantedBy).not.toBe(memberPersonId);
    expect(memberGrant?.revokedAt).toBeNull();
  });

  it("Scenario 13: stepping down keeps the additive workspace-wide authority", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const other = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);

    expect(
      (
        await call(
          world.app,
          manager.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);

    const down = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(down.status).toBe(200);
    const roster = await membersGet(world, manager, project.id);
    expect(rosterEntry(roster.json, personId)).toMatchObject({
      roleKey: "project-member",
      source: "direct",
    });
    // Step-down left the self-issued provenance in place.
    expect((await directGrants(personId, project.id))[0]).toMatchObject({
      directOrigin: "admin",
      grantedBy: personId,
      roleKey: "project-member",
    });
    // Workspace-wide reach is unchanged by the project-role step-down.
    expect(await projectStatus(world, manager, other.id)).toBe(200);
  });

  it("Scenario 15: an ordinary project-lead (workspace member) is offered nothing for themselves", async () => {
    const world = await newWorld();
    const member = await addMember(world, "member");
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(member.user.id);
    expect(
      (
        await call(
          world.app,
          world.owner.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);

    const roster = await membersGet(world, member, project.id);
    expect(roster.status).toBe(200);
    expect(roster.json.callerPersonId).toBe(personId);
    expect(roster.json.selfAssignableRoleKeys).toEqual([]);
    const patch = await call(
      world.app,
      member.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(patch.status).toBe(403);
  });

  it("Scenario 16: membership.changed audits carry actor, target person and before/after roles", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);

    expect(
      (
        await call(
          world.app,
          manager.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          world.app,
          manager.cookie,
          "PATCH",
          `/api/projects/${project.id}/members/${personId}`,
          { roleKey: "project-member" },
        )
      ).status,
    ).toBe(200);

    const rows = (await auditRows(project.id)).filter(
      (row) => row.action === "membership.changed" && row.entityId === personId,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      actorType: "person",
      actorId: manager.user.id,
      workspaceId: world.workspaceId,
      projectId: project.id,
      after: {
        source: "project_roster",
        change: "added",
        role: "project-lead",
        granted: true,
      },
    });
    expect(rows[0]?.before).toBeNull();
    expect(rows[1]).toMatchObject({
      actorType: "person",
      actorId: manager.user.id,
      after: {
        source: "project_roster",
        change: "role_changed",
        role: "project-member",
        granted: true,
      },
    });
    expect((rows[1]?.before as { role?: string } | null)?.role).toBe(
      "project-lead",
    );
  });

  it("Scenario 16 (creation paths): sees_all holders still get no creator grant; plain creators still do", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const ownerProject = await createProject(world, world.owner);
    const managerProject = await createProject(world, manager);
    expect(ownerProject.status).toBe(200);
    expect(managerProject.status).toBe(200);

    const ownerPersonId = await personIdOf(world.owner.user.id);
    const managerPersonId = await personIdOf(manager.user.id);
    // sees_all = true path: the owner's project mints no project_creator grant.
    expect(await directGrants(ownerPersonId, ownerProject.id)).toEqual([]);
    // sees_all = false path: the manager's project still mints one.
    const grants = await directGrants(managerPersonId, managerProject.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      directOrigin: "project_creator",
      grantedBy: null,
      roleKey: "project-lead",
    });
  });
});

describe("project:self_assign_lead — capability and rank gates", () => {
  it("Scenario 3: manage_members removed from the workspace role refuses self-writes, including step-down from a lead grant that carries it", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);
    expect(
      (
        await call(
          world.app,
          manager.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);

    await managerCapsWithout(world.workspaceId, "project:manage_members");

    const roster = await membersGet(world, manager, project.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual([]);
    // Step-down is refused too: the project-lead row's own manage_members cannot
    // substitute for the missing workspace-held capability.
    const down = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(down.status).toBe(403);
    expect(down.text).toContain("cannot_grant_to_self");

    const other = await createProject(world, world.owner);
    const add = await call(
      world.app,
      manager.cookie,
      "POST",
      `/api/projects/${other.id}/members`,
      { personId, roleKey: "project-lead" },
    );
    expect(add.status).toBe(403);
  });

  it("Scenario 4: a manager narrowed below project-lead parity is refused role_exceeds_caller_authority", async () => {
    const narrowed = BUILT_IN_ROLES.manager.capabilities.filter(
      (name) => name !== "work_item:assign",
    );
    expect(
      expandCapabilities(narrowed, { tier: "workspace" }).has(
        "work_item:assign",
      ),
    ).toBe(false);

    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);
    await setWorkspaceRoleCapabilities(world.workspaceId, "manager", narrowed);

    const add = await call(
      world.app,
      manager.cookie,
      "POST",
      `/api/projects/${project.id}/members`,
      { personId, roleKey: "project-lead" },
    );
    expect(add.status).toBe(403);
    expect(add.text).toContain("role_exceeds_caller_authority");
    expect(await directGrants(personId, project.id)).toEqual([]);
  });

  it("Scenario 5: a project-lead rank above the caller's workspace rank is refused", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);

    // Materialize the project-lead role row, then raise its rank past manager (60).
    const role = await resolveRosterRole(db, world.workspaceId, "project-lead");
    if (!role?.roleId) throw new Error("project-lead role not materialized");
    await db
      .update(schema.roleTable)
      .set({ rank: 95, updatedAt: new Date() })
      .where(eq(schema.roleTable.id, role.roleId));

    const add = await call(
      world.app,
      manager.cookie,
      "POST",
      `/api/projects/${project.id}/members`,
      { personId, roleKey: "project-lead" },
    );
    expect(add.status).toBe(403);
    expect(add.text).toContain("role_exceeds_caller_authority");
    // A GET in the same state offers nothing either.
    const roster = await membersGet(world, manager, project.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual([]);
  });

  it("Scenario 6: a capability revoked after the roster was loaded is refused by the locked re-resolution", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const manager2 = await addManager(world);
    const project = await createProject(world, world.owner);
    const scope = { projectId: project.id, workspaceId: world.workspaceId };
    const personId = await personIdOf(manager.user.id);
    const person2Id = await personIdOf(manager2.user.id);
    // Start manager as project-member (PATCH path); leave manager2 off-roster (POST path).
    expect(
      (
        await call(
          world.app,
          world.owner.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-member" },
        )
      ).status,
    ).toBe(200);
    // Capture stale actors while the workspace role still grants project:self_assign_lead.
    const staleOnRoster = await actorFor(world, manager.user, project.id);
    const staleOffRoster = await actorFor(world, manager2.user, project.id);
    expect(
      staleOnRoster.workspaceSelfHeld.has("project:self_assign_lead"),
    ).toBe(true);
    expect(
      staleOffRoster.workspaceSelfHeld.has("project:self_assign_lead"),
    ).toBe(true);
    // The "open dropdown" read still offers project-lead.
    const before = await membersGet(world, manager, project.id);
    expect(before.json.selfAssignableRoleKeys).toEqual(["project-lead"]);

    // The workspace role loses self_assign_lead after actor resolution, before the writes land.
    await managerCapsWithout(world.workspaceId, "project:self_assign_lead");

    // Stale actor snapshots passed directly to both write services are refused inside tx.
    const stalePatchErr = await thrown(
      updateProjectMemberRole(
        scope,
        { personId, roleKey: "project-lead" },
        staleOnRoster,
      ),
    );
    expect(stalePatchErr?.status).toBe(403);
    expect(stalePatchErr?.message).toContain("cannot_grant_to_self");

    const stalePostErr = await thrown(
      addProjectMember(
        scope,
        { personId: person2Id, roleKey: "project-lead" },
        staleOffRoster,
      ),
    );
    expect(stalePostErr?.status).toBe(403);
    expect(stalePostErr?.message).toContain("cannot_grant_to_self");
    expect(await directGrants(person2Id, project.id)).toEqual([]);

    const promote = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-lead" },
    );
    expect(promote.status).toBe(403);
    expect(promote.text).toContain("cannot_grant_to_self");
    expect((await directGrants(personId, project.id))[0]?.roleKey).toBe(
      "project-member",
    );
    // The same-role project-member retry stays allowed without self_assign_lead.
    const retry = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(retry.status).toBe(200);
  });

  it("Scenario 8: a custom role identical to manager is refused by the role editor and at runtime", async () => {
    const world = await newWorld();
    const managerRole = await workspaceRoleRow(world.workspaceId, "manager");
    if (!managerRole) throw new Error("manager role row missing");
    const memberRole = await workspaceRoleRow(world.workspaceId, "member");
    if (!memberRole) throw new Error("member role row missing");

    // API surface: creating a role whose closure includes self_assign_lead refuses.
    const create = await createWorkspaceRoleNative(
      world.app,
      world.owner.cookie,
      world.workspaceId,
      {
        role: "Manager Clone",
        capabilities: [...BUILT_IN_ROLES.manager.capabilities],
      },
    );
    expect(create.status).toBe(400);
    expect(JSON.stringify(await create.json())).toContain("invalid_capability");

    // Cloning from manager succeeds but strips self_assign_lead.
    const clone = await createWorkspaceRoleNative(
      world.app,
      world.owner.cookie,
      world.workspaceId,
      { role: "Manager Clone", cloneFromRoleId: managerRole.id },
    );
    expect(clone.status, await clone.clone().text()).toBe(200);
    const cloned = (await clone.json()) as { id: string; role: string };
    const clonedRow = await workspaceRoleRow(world.workspaceId, cloned.role);
    expect(clonedRow?.capabilities).not.toContain("project:self_assign_lead");

    // Legacy `permission` body and capabilities updates putting self_assign_lead on an
    // ineligible built-in (`member`) or a custom role both answer 400 invalid_capability.
    const legacyMemberUpdate = await updateWorkspaceRoleNative(
      world.app,
      world.owner.cookie,
      world.workspaceId,
      memberRole.id,
      { permission: { project: ["self_assign_lead"] } },
    );
    expect(legacyMemberUpdate.status).toBe(400);
    expect(await legacyMemberUpdate.text()).toContain("invalid_capability");

    for (const body of [
      { capabilities: ["project:read", "project:self_assign_lead"] },
      { permission: { project: ["self_assign_lead"] } },
    ] as const) {
      const res = await updateWorkspaceRoleNative(
        world.app,
        world.owner.cookie,
        world.workspaceId,
        cloned.id,
        body,
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("invalid_capability");
    }

    // Runtime: a member holding a custom row that nonetheless carries the capability
    // (written directly, bypassing the refused API path) is still denied.
    const actor = await signUpUser(world.app);
    await db.insert(schema.roleTable).values({
      id: `role-${randomUUID()}`,
      scope: "workspace",
      workspaceId: world.workspaceId,
      key: "manager-copy",
      name: "Manager Copy",
      rank: 60,
      capabilities: [...BUILT_IN_ROLES.manager.capabilities],
      isSystem: false,
      isEditable: true,
    });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: world.workspaceId,
      userId: actor.user.id,
      role: "manager-copy",
      joinedAt: new Date(),
    });
    const personId = await personIdOf(actor.user.id);

    // The custom role is not an eligible workspace role even though its
    // capabilities are identical: it never sees all projects, so the project is
    // out of reach entirely (404) until a roster manager adds the person.
    const project = await createProject(world, world.owner);
    const add = await call(
      world.app,
      actor.cookie,
      "POST",
      `/api/projects/${project.id}/members`,
      { personId, roleKey: "project-lead" },
    );
    expect(add.status).toBe(404);

    // On the roster as project-member (added by the owner), self-promotion is
    // refused with the dedicated code. (The HTTP PATCH is refused even earlier by
    // the manage_members capability gate; the service call pins the code.)
    expect(
      (
        await call(
          world.app,
          world.owner.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-member" },
        )
      ).status,
    ).toBe(200);
    const promote = await call(
      world.app,
      actor.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-lead" },
    );
    expect(promote.status).toBe(403);
    const serviceRefusal = await thrown(
      updateProjectMemberRole(
        { projectId: project.id, workspaceId: world.workspaceId },
        { personId, roleKey: "project-lead" },
        await actorFor(world, actor.user, project.id),
      ),
    );
    expect(serviceRefusal?.status).toBe(403);
    expect(serviceRefusal?.message).toContain("cannot_grant_to_self");
    const roster = await membersGet(world, actor, project.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual([]);
  });
});

describe("project:self_assign_lead — credential, membership and roster refusals", () => {
  it("an API-key credential never self-writes (cannot_grant_to_self)", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);

    mockAnonymousSession();
    const key = await makeApiKey(manager.user.id, {
      project: ["read", "share", "update"],
      member: ["create", "update"],
      work_item: ["read", "create", "update", "assign"],
    });
    const post = await world.app.request(
      `/api/projects/${project.id}/members`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key },
        body: JSON.stringify({ personId, roleKey: "project-lead" }),
      },
    );
    expect(post.status).toBe(403);
    expect(await directGrants(personId, project.id)).toEqual([]);

    // The dedicated code: a key credential is refused before identity re-resolution.
    const actor = await actorFor(world, manager.user, project.id, "api_key");
    const error = await thrown(
      addProjectMember(
        { projectId: project.id, workspaceId: world.workspaceId },
        { personId, roleKey: "project-lead" },
        actor,
      ),
    );
    expect(error?.status).toBe(403);
    expect(error?.message).toContain("cannot_grant_to_self");
    const patchError = await thrown(
      updateProjectMemberRole(
        { projectId: project.id, workspaceId: world.workspaceId },
        { personId, roleKey: "project-member" },
        actor,
      ),
    );
    expect(patchError?.status).toBe(403);
    expect(patchError?.message).toContain("cannot_grant_to_self");
  });

  it("Scenario 7: an instance admin without an eligible workspace role is refused at every level", async () => {
    const world = await newWorld();
    const instanceAdmin = await signUpUser(world.app);
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, instanceAdmin.user.id));
    const personId = await personIdOf(instanceAdmin.user.id);
    const project = await createProject(world, world.owner);
    const scope = { projectId: project.id, workspaceId: world.workspaceId };

    // HTTP: the roster route's project:read policy refuses the instance admin outright.
    const roster = await membersGet(world, instanceAdmin, project.id);
    expect(roster.status).toBe(403);

    // Service surface: nothing is self-assignable and a self-POST is
    // person_not_eligible (the user is not a workspace member).
    const actor = await actorFor(world, instanceAdmin.user, project.id);
    const listing = await listProjectMembers(scope, actor);
    expect(listing.selfAssignableRoleKeys).toEqual([]);
    const error = await thrown(
      addProjectMember(scope, { personId, roleKey: "project-lead" }, actor),
    );
    expect(error?.status).toBe(422);
    expect(error?.message).toContain("person_not_eligible");

    // Now a plain workspace member: still no eligible workspace grant.
    const added = await call(
      world.app,
      world.owner.cookie,
      "POST",
      `/api/workspace/${world.workspaceId}/members`,
      { userId: instanceAdmin.user.id, role: "member" },
    );
    expect(added.status).toBe(200);
    const refused = await thrown(
      addProjectMember(
        scope,
        { personId, roleKey: "project-lead" },
        await actorFor(world, instanceAdmin.user, project.id),
      ),
    );
    expect(refused?.status).toBe(403);
    expect(refused?.message).toContain("cannot_grant_to_self");
  });

  it("Scenario 9a: an externally managed roster row offers nothing and refuses self-change", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);

    // A direct roster membership row with no direct grant = identity-provider managed.
    const role = await resolveRosterRole(db, world.workspaceId, "project-lead");
    if (!role?.roleId) throw new Error("project-lead role missing");
    await db.insert(schema.membershipTable).values({
      personId,
      scope: "project",
      scopeId: project.id,
      roleId: role.roleId,
      seesAll: false,
    });

    const roster = await membersGet(world, manager, project.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual([]);
    expect(rosterEntry(roster.json, personId)).toMatchObject({
      source: "direct",
      managedExternally: true,
    });

    const patch = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(patch.status).toBe(403);
    expect(patch.text).toContain("cannot_grant_to_self");
  });

  it("Scenario 9b: a manager qualified through an IdP-mapped grant still self-assigns; an IdP-only person without workspace_member admission does not", async () => {
    const world = await newWorld();
    const project = await createProject(world, world.owner);

    // Native `member` workspace_member row + IdP `manager` grant.
    const mixed = await addMember(world, "member");
    const mixedPersonId = await personIdOf(mixed.user.id);
    await insertIdpWorkspaceManagerGrant(world, mixed.user, mixedPersonId);
    const roster = await membersGet(world, mixed, project.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual(["project-lead"]);
    const add = await call(
      world.app,
      mixed.cookie,
      "POST",
      `/api/projects/${project.id}/members`,
      { personId: mixedPersonId, roleKey: "project-lead" },
    );
    expect(add.status).toBe(200);

    // IdP grant alone, with no workspace_member row: the mapped manager grant is a
    // qualifying self-authority grant (eligibleSelfWorkspaceRole), but workspace_member
    // admission is still required, so nothing is assignable and the write is refused.
    const idpOnly = await signUpUser(world.app);
    await ensureStaffPersonForUser(idpOnly.user.id);
    const idpOnlyPersonId = await personIdOf(idpOnly.user.id);
    await insertIdpWorkspaceManagerGrant(world, idpOnly.user, idpOnlyPersonId);
    const scope = { projectId: project.id, workspaceId: world.workspaceId };
    const actor = await actorFor(world, idpOnly.user, project.id);
    expect(actor.eligibleSelfWorkspaceRole).toBe(true);
    const listing = await listProjectMembers(scope, actor);
    expect(listing.selfAssignableRoleKeys).toEqual([]);
    const error = await thrown(
      addProjectMember(
        scope,
        { personId: idpOnlyPersonId, roleKey: "project-lead" },
        actor,
      ),
    );
    expect(error?.status).toBe(422);
    expect(error?.message).toContain("person_not_eligible");
    // Over HTTP the same caller never even reaches the service (out of reach).
    const refused = await call(
      world.app,
      idpOnly.cookie,
      "POST",
      `/api/projects/${project.id}/members`,
      { personId: idpOnlyPersonId, roleKey: "project-lead" },
    );
    expect([403, 404]).toContain(refused.status);
  });

  it("Scenario 10: an inherited-only roster row offers nothing and refuses the self-override", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const parent = await createProject(world, world.owner);
    const child = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);

    // Direct membership on the parent; the child only inherits it.
    expect(
      (
        await call(
          world.app,
          world.owner.cookie,
          "POST",
          `/api/projects/${parent.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);
    const reparent = await call(
      world.app,
      world.owner.cookie,
      "PATCH",
      `/api/projects/${child.id}/ownership`,
      { parentId: parent.id },
    );
    expect(reparent.status, reparent.text).toBe(200);

    const roster = await membersGet(world, manager, child.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual([]);
    expect(rosterEntry(roster.json, personId)).toMatchObject({
      source: "inherited",
      roleKey: "project-lead",
    });
    const patch = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${child.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(patch.status).toBe(403);
    expect(patch.text).toContain("cannot_grant_to_self");
  });

  it("Scenario 10 (race): a self-write racing a re-parent never mints a child override", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const parent = await createProject(world, world.owner);
    const child = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);
    expect(
      (
        await call(
          world.app,
          world.owner.cookie,
          "POST",
          `/api/projects/${parent.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);

    const [reparent, selfPatch] = await Promise.all([
      call(
        world.app,
        world.owner.cookie,
        "PATCH",
        `/api/projects/${child.id}/ownership`,
        { parentId: parent.id },
      ),
      call(
        world.app,
        manager.cookie,
        "PATCH",
        `/api/projects/${child.id}/members/${personId}`,
        { roleKey: "project-member" },
      ),
    ]);
    expect(reparent.status).toBe(200);
    // Either ordering refuses the self-write: 404 before the row inherits,
    // 403 once it is an inherited entry.
    expect([403, 404]).toContain(selfPatch.status);
    // No self-created direct override may exist on the child.
    expect(
      (await projectMemberships(personId, child.id)).every(
        (row) => row.roleKey !== "project-member",
      ),
    ).toBe(true);
    const grants = (await directGrants(personId, child.id)).filter(
      (grant) => grant.revokedAt === null,
    );
    expect(grants).toEqual([]);
  });

  it("Scenario 11: two simultaneous POSTs mint exactly one grant and one audit row", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);

    const [first, second] = await Promise.all([
      call(
        world.app,
        manager.cookie,
        "POST",
        `/api/projects/${project.id}/members`,
        {
          personId,
          roleKey: "project-lead",
        },
      ),
      call(
        world.app,
        manager.cookie,
        "POST",
        `/api/projects/${project.id}/members`,
        {
          personId,
          roleKey: "project-lead",
        },
      ),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const grants = await directGrants(personId, project.id);
    expect(grants).toHaveLength(1);
    const audits = (await auditRows(project.id)).filter(
      (row) => row.action === "membership.changed" && row.entityId === personId,
    );
    expect(audits).toHaveLength(1);
  });

  it("Scenario 11 (PATCH): two simultaneous promotions are idempotent with one audit row", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);
    expect(
      (
        await call(
          world.app,
          world.owner.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-member" },
        )
      ).status,
    ).toBe(200);

    const [first, second] = await Promise.all([
      call(
        world.app,
        manager.cookie,
        "PATCH",
        `/api/projects/${project.id}/members/${personId}`,
        { roleKey: "project-lead" },
      ),
      call(
        world.app,
        manager.cookie,
        "PATCH",
        `/api/projects/${project.id}/members/${personId}`,
        { roleKey: "project-lead" },
      ),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const grants = (await directGrants(personId, project.id)).filter(
      (grant) => grant.revokedAt === null,
    );
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      roleKey: "project-lead",
      grantedBy: personId,
    });
    const roleChanges = (await auditRows(project.id)).filter(
      (row) =>
        row.action === "membership.changed" &&
        row.entityId === personId &&
        (row.after as { change?: string } | null)?.change === "role_changed",
    );
    expect(roleChanges).toHaveLength(1);
  });

  it("concurrent peer non-self PATCH edits do not deadlock on granting person FK locks", async () => {
    const world = await newWorld();
    const adminA = await addMember(world, "admin");
    const adminB = await addMember(world, "admin");
    const personA = await personIdOf(adminA.user.id);
    const personB = await personIdOf(adminB.user.id);
    const project = await createProject(world, world.owner);

    for (const personId of [personA, personB]) {
      expect(
        (
          await call(
            world.app,
            world.owner.cookie,
            "POST",
            `/api/projects/${project.id}/members`,
            { personId, roleKey: "project-member" },
          )
        ).status,
      ).toBe(200);
    }

    const [editB, editA] = await Promise.all([
      call(
        world.app,
        adminA.cookie,
        "PATCH",
        `/api/projects/${project.id}/members/${personB}`,
        { roleKey: "project-lead" },
      ),
      call(
        world.app,
        adminB.cookie,
        "PATCH",
        `/api/projects/${project.id}/members/${personA}`,
        { roleKey: "project-lead" },
      ),
    ]);
    expect(editB.status).toBe(200);
    expect(editA.status).toBe(200);
    expect((await directGrants(personB, project.id))[0]).toMatchObject({
      roleKey: "project-lead",
      grantedBy: personA,
    });
    expect((await directGrants(personA, project.id))[0]).toMatchObject({
      roleKey: "project-lead",
      grantedBy: personB,
    });
  });

  it("refuses deactivated person on self-POST with 422 person_not_eligible and blocks archived project self-writes with 409", async () => {
    const world = await newWorld();
    const deactivated = await addManager(world);
    const activeMgr = await addManager(world);
    const projectA = await createProject(world, world.owner);
    const projectB = await createProject(world, world.owner);
    const deactPersonId = await personIdOf(deactivated.user.id);
    const mgrPersonId = await personIdOf(activeMgr.user.id);

    const freshActor = await actorFor(world, deactivated.user, projectA.id);
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.id, deactPersonId));
    const postErr = await thrown(
      addProjectMember(
        { projectId: projectA.id, workspaceId: world.workspaceId },
        { personId: deactPersonId, roleKey: "project-lead" },
        freshActor,
      ),
    );
    expect(postErr?.status).toBe(422);
    expect(postErr?.message).toContain("person_not_eligible");

    // Prepare projectB with activeMgr as project-lead before archiving both projects.
    expect(
      (
        await call(
          world.app,
          activeMgr.cookie,
          "POST",
          `/api/projects/${projectB.id}/members`,
          { personId: mgrPersonId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);
    for (const p of [projectA, projectB]) {
      expect(
        (
          await call(
            world.app,
            world.owner.cookie,
            "PUT",
            `/api/project/${p.id}/archive`,
          )
        ).status,
      ).toBe(200);
    }

    expect(
      (await membersGet(world, activeMgr, projectA.id)).json
        .selfAssignableRoleKeys,
    ).toEqual([]);
    expect(
      (await membersGet(world, activeMgr, projectB.id)).json
        .selfAssignableRoleKeys,
    ).toEqual([]);

    const archivedPost = await call(
      world.app,
      activeMgr.cookie,
      "POST",
      `/api/projects/${projectA.id}/members`,
      { personId: mgrPersonId, roleKey: "project-lead" },
    );
    expect(archivedPost.status).toBe(409);
    expect(archivedPost.text).toContain("Project is archived");

    const archivedPatch = await call(
      world.app,
      activeMgr.cookie,
      "PATCH",
      `/api/projects/${projectB.id}/members/${mgrPersonId}`,
      { roleKey: "project-member" },
    );
    expect(archivedPatch.status).toBe(409);
    expect(archivedPatch.text).toContain("Project is archived");
  });
});

describe("project:self_assign_lead — demotion, IdP loss and workspace removal", () => {
  it("Scenario 12a: disabling the capability preserves membership, reach and controlled step-down", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const other = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);
    expect(
      (
        await call(
          world.app,
          manager.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);

    await managerCapsWithout(world.workspaceId, "project:self_assign_lead");

    // Membership, additive reach and step-down survive.
    expect(await projectStatus(world, manager, project.id)).toBe(200);
    expect(await projectStatus(world, manager, other.id)).toBe(200);
    const roster = await membersGet(world, manager, project.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual(["project-member"]);

    const down = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(down.status).toBe(200);
    // Promotion back up is now refused, while the same-role retry stays a no-op.
    const promote = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-lead" },
    );
    expect(promote.status).toBe(403);
    expect(promote.text).toContain("cannot_grant_to_self");
    const retry = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(retry.status).toBe(200);
  });

  it("Scenario 12b: losing the last qualifying workspace grant ends eligibility but keeps the direct roster grant", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, world.owner);
    const other = await createProject(world, world.owner);
    const personId = await personIdOf(manager.user.id);
    expect(
      (
        await call(
          world.app,
          manager.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);

    // Native demotion manager -> member while remaining a workspace member.
    const demote = await call(
      world.app,
      world.owner.cookie,
      "PATCH",
      `/api/workspace/${world.workspaceId}/members/${manager.user.id}/role`,
      { role: "member" },
    );
    expect(demote.status).toBe(200);

    // Workspace-wide reach is gone; the explicit direct grant keeps this project.
    expect(await projectStatus(world, manager, other.id)).toBe(404);
    expect(await projectStatus(world, manager, project.id)).toBe(200);
    const roster = await membersGet(world, manager, project.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual([]);
    expect(rosterEntry(roster.json, personId)).toMatchObject({
      source: "direct",
      roleKey: "project-lead",
    });
    const patch = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(patch.status).toBe(403);
  });

  it("Scenario 12c: a native member + IdP manager loses self-assignment when the IdP grant is revoked", async () => {
    const world = await newWorld();
    const mixed = await addMember(world, "member");
    const personId = await personIdOf(mixed.user.id);
    const grant = await insertIdpWorkspaceManagerGrant(
      world,
      mixed.user,
      personId,
    );
    const project = await createProject(world, world.owner);
    expect(
      (
        await call(
          world.app,
          mixed.cookie,
          "POST",
          `/api/projects/${project.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);

    // The IdP grant is revoked: the last qualifying workspace grant is lost.
    await db
      .update(schema.membershipGrantTable)
      .set({
        revokedAt: new Date(),
        revocationReason: "claim_removed",
        updatedAt: new Date(),
      })
      .where(eq(schema.membershipGrantTable.id, grant.id));
    await db.transaction((tx) =>
      projectMembershipKeys(tx, [
        { personId, scope: "workspace", scopeId: world.workspaceId },
      ]),
    );

    const roster = await membersGet(world, mixed, project.id);
    expect(roster.json.selfAssignableRoleKeys).toEqual([]);
    // The direct grant keeps project reach but confers no self-write authority.
    expect(await projectStatus(world, mixed, project.id)).toBe(200);
    const patch = await call(
      world.app,
      mixed.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(patch.status).toBe(403);
  });

  it("Scenario 12d: workspace removal revokes only the departing person's self-issued grants", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const other = await addManager(world);
    const personId = await personIdOf(manager.user.id);
    const otherPersonId = await personIdOf(other.user.id);

    // P1: both managers self-assign; P2: owner grants manager (admin-issued).
    const p1 = await createProject(world, world.owner);
    const p2 = await createProject(world, world.owner);
    const p3 = await createProject(world, world.owner);
    for (const actor of [manager, other]) {
      const actorPersonId = await personIdOf(actor.user.id);
      expect(
        (
          await call(
            world.app,
            actor.cookie,
            "POST",
            `/api/projects/${p1.id}/members`,
            { personId: actorPersonId, roleKey: "project-lead" },
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await call(
          world.app,
          world.owner.cookie,
          "POST",
          `/api/projects/${p2.id}/members`,
          { personId, roleKey: "project-member" },
        )
      ).status,
    ).toBe(200);
    // P3: manager self-assigns, then another administrator re-assigns — the
    // grant becomes admin-issued (granted_by_person_id = owner person).
    expect(
      (
        await call(
          world.app,
          manager.cookie,
          "POST",
          `/api/projects/${p3.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);
    const ownerPatch = await call(
      world.app,
      world.owner.cookie,
      "PATCH",
      `/api/projects/${p3.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(ownerPatch.status).toBe(200);
    const ownerPersonId = await personIdOf(world.owner.user.id);
    expect((await directGrants(personId, p3.id))[0]).toMatchObject({
      directOrigin: "admin",
      grantedBy: ownerPersonId,
      roleKey: "project-member",
    });

    // Second workspace: the same person self-assigns on a project there.
    const wsB = await createWorkspaceNative(world.app, world.owner.cookie, {
      name: "Bravo",
    });
    const workspaceBId = ((await wsB.json()) as { id: string }).id;
    await db
      .insert(schema.workspaceRoleTable)
      .values({
        workspaceId: workspaceBId,
        role: "manager",
        permission: JSON.stringify(defaultRolePayloads.admin),
        isSystem: true,
      })
      .onConflictDoNothing();
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: workspaceBId,
      userId: manager.user.id,
      role: "manager",
      joinedAt: new Date(),
    });
    const q = await createProject(world, world.owner, workspaceBId);
    expect(
      (
        await call(
          world.app,
          manager.cookie,
          "POST",
          `/api/projects/${q.id}/members`,
          { personId, roleKey: "project-lead" },
        )
      ).status,
    ).toBe(200);

    // Reach before removal: a work item notification on P1 is readable.
    const created = await call(
      world.app,
      world.owner.cookie,
      "POST",
      `/api/projects/${p1.id}/work-items`,
      { typeId: await typeIdFor(world.workspaceId), title: "probe" },
    );
    expect(created.status).toBe(200);
    const workItemId = (created.json as { id?: string }).id as string;
    const workItemKey = (created.json as { key?: string }).key as string;
    const canRead = async () => {
      const identity = await resolveIdentity({
        userId: manager.user.id,
        credential: "session",
      });
      if (!identity) throw new Error("identity not resolved");
      const resource = await db.transaction((tx) =>
        findCurrentNotificationResource(tx, {
          resourceType: "work_item",
          resourceId: workItemId,
          eventKind: "work_item.unblocked",
          canonicalWorkItem: { id: workItemId, key: workItemKey },
        }),
      );
      return canReadNativeInboxCandidate(
        identity,
        {
          userId: manager.user.id,
          personId,
          resourceType: "work_item",
          resourceId: workItemId,
          kind: "work_item.unblocked",
        },
        resource ?? undefined,
        await projectAncestryFor(db, identity, world.workspaceId, p1.id),
      );
    };
    expect(await canRead()).toBe(true);

    const removed = await call(
      world.app,
      world.owner.cookie,
      "DELETE",
      `/api/workspace/${world.workspaceId}/members/${manager.user.id}`,
    );
    expect(removed.status).toBe(200);

    // (a) another user's self-issued grant in the same workspace: intact.
    expect((await directGrants(otherPersonId, p1.id))[0]).toMatchObject({
      revokedAt: null,
      grantedBy: otherPersonId,
    });
    // (b) the departing person's self-issued grant in the second workspace: intact.
    expect((await directGrants(personId, q.id))[0]?.revokedAt).toBeNull();
    // (c) admin-issued and admin-updated grants in the removed workspace: intact.
    expect((await directGrants(personId, p2.id))[0]?.revokedAt).toBeNull();
    expect((await directGrants(personId, p3.id))[0]?.revokedAt).toBeNull();
    // Only the departing person's self-issued grant on P1 is revoked.
    const revoked = await directGrants(personId, p1.id);
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({
      revokedAt: expect.any(Date),
      revocationReason: "direct_removed",
      membershipId: null,
    });
    expect(await projectMemberships(personId, p1.id)).toEqual([]);
    // Reach and native-inbox read through the revoked grant end immediately.
    expect(await projectStatus(world, manager, p1.id)).toBe(404);
    expect(await canRead()).toBe(false);
    const revokeAudit = (await auditRows(p1.id)).filter(
      (row) =>
        row.action === "membership.changed" &&
        (row.after as { reason?: string } | null)?.reason ===
          "workspace_membership_ended",
    );
    expect(revokeAudit).toHaveLength(1);
    expect(revokeAudit[0]).toMatchObject({
      actorType: "system",
      actorId: null,
      entityId: personId,
      after: {
        source: "project_roster",
        scope: "project",
        scopeId: p1.id,
        role: "project-lead",
        granted: false,
      },
    });
  });

  it("Scenario 12d (leave + erasure + /join): self-issued grants are revoked through every membership-end writer", async () => {
    const world = await newWorld();
    const leaver = await addManager(world);
    const erased = await addManager(world);
    const leaverPersonId = await personIdOf(leaver.user.id);
    const erasedPersonId = await personIdOf(erased.user.id);
    const projectA = await createProject(world, world.owner);
    const projectJoin = await createProject(world, world.owner);
    const projectB = await createProject(world, world.owner);
    for (const [actor, personId, project] of [
      [leaver, leaverPersonId, projectA],
      [erased, erasedPersonId, projectB],
    ] as const) {
      expect(
        (
          await call(
            world.app,
            actor.cookie,
            "POST",
            `/api/projects/${project.id}/members`,
            { personId, roleKey: "project-lead" },
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await call(
          world.app,
          leaver.cookie,
          "POST",
          `/api/projects/${projectJoin.id}/join`,
        )
      ).status,
    ).toBe(200);
    expect(
      (await directGrants(leaverPersonId, projectJoin.id))[0],
    ).toMatchObject({
      directOrigin: "admin",
      grantedBy: leaverPersonId,
      roleKey: "project-member",
      revokedAt: null,
    });

    const left = await call(
      world.app,
      leaver.cookie,
      "POST",
      `/api/workspace/${world.workspaceId}/leave`,
    );
    expect(left.status).toBe(200);
    expect(
      (await directGrants(leaverPersonId, projectA.id))[0]?.revokedAt,
    ).toEqual(expect.any(Date));
    expect(
      (await directGrants(leaverPersonId, projectJoin.id))[0],
    ).toMatchObject({
      revokedAt: expect.any(Date),
      revocationReason: "direct_removed",
      membershipId: null,
    });

    await deleteAccountData(erased.user.id);
    const erasedGrants = await directGrants(erasedPersonId, projectB.id);
    expect(erasedGrants.every((grant) => grant.revokedAt !== null)).toBe(true);
  });

  it("Scenario 12e: stepping down from a project_creator grant preserves origin and null granter, and audits member role on removal", async () => {
    const world = await newWorld();
    const manager = await addManager(world);
    const project = await createProject(world, manager);
    expect(project.status).toBe(200);
    const personId = await personIdOf(manager.user.id);
    expect((await directGrants(personId, project.id))[0]).toMatchObject({
      directOrigin: "project_creator",
      grantedBy: null,
      roleKey: "project-lead",
    });

    const down = await call(
      world.app,
      manager.cookie,
      "PATCH",
      `/api/projects/${project.id}/members/${personId}`,
      { roleKey: "project-member" },
    );
    expect(down.status).toBe(200);
    expect((await directGrants(personId, project.id))[0]).toMatchObject({
      directOrigin: "project_creator",
      grantedBy: null,
      roleKey: "project-member",
      revokedAt: null,
    });

    const removed = await call(
      world.app,
      world.owner.cookie,
      "DELETE",
      `/api/workspace/${world.workspaceId}/members/${manager.user.id}`,
    );
    expect(removed.status).toBe(200);
    expect((await directGrants(personId, project.id))[0]).toMatchObject({
      revokedAt: expect.any(Date),
      revocationReason: "direct_removed",
    });
    const revokeAudit = (await auditRows(project.id)).filter(
      (row) =>
        row.action === "membership.changed" &&
        (row.after as { reason?: string } | null)?.reason ===
          "workspace_membership_ended",
    );
    expect(revokeAudit).toHaveLength(1);
    expect(revokeAudit[0]?.after).toMatchObject({
      source: "project_creator",
      scope: "project",
      scopeId: project.id,
      role: "project-member",
      granted: false,
    });
  });
});

describe("project:self_assign_lead — seed and migration carriers", () => {
  it("Scenario 2 (boot seed): an editable admin role deliberately saved with [] is never overwritten", async () => {
    const world = await newWorld();
    // Deliberate save: an editable admin row with an empty capability set.
    await db
      .update(schema.roleTable)
      .set({
        capabilities: [],
        isEditable: true,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.roleTable.scope, "workspace"),
          eq(schema.roleTable.workspaceId, world.workspaceId),
          eq(schema.roleTable.key, "admin"),
        ),
      );
    await seedWorkspaceBuiltInRoles(db, world.workspaceId);
    const row = await workspaceRoleRow(world.workspaceId, "admin");
    expect(row?.capabilities).toEqual([]);
  });

  it("Scenario 2 (0250 migration SQL): backfills uncustomized owner/admin/manager, preserves customized roles, and normalizes stock project-lead descriptions", async () => {
    const worldA = await newWorld();
    const worldB = await newWorld();
    const worldC = await newWorld();
    const worldD = await newWorld();
    const at0250 = (caps: readonly string[]) =>
      caps.filter((name) => name !== "project:self_assign_lead").sort();

    // Pre-0250 uncustomized states: worldA holds owner (without self_assign_lead),
    // admin (expanded closure), and manager (declared array); worldC holds declared admin with
    // `organisation:manage` appended out of order and manager as expanded closure.
    await setWorkspaceRoleCapabilities(
      worldA.workspaceId,
      "owner",
      at0250(BUILT_IN_ROLES.owner.capabilities),
    );
    await setWorkspaceRoleCapabilities(
      worldA.workspaceId,
      "admin",
      at0250([
        ...expandCapabilities(BUILT_IN_ROLES.admin.capabilities, {
          tier: "workspace",
        }),
      ]),
    );
    await setWorkspaceRoleCapabilities(
      worldA.workspaceId,
      "manager",
      at0250(BUILT_IN_ROLES.manager.capabilities),
    );
    await db
      .update(schema.roleTable)
      .set({
        capabilities: [
          ...at0250(BUILT_IN_ROLES.admin.capabilities).filter(
            (name) => name !== "organisation:manage",
          ),
          "organisation:manage",
        ],
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.roleTable.scope, "workspace"),
          eq(schema.roleTable.workspaceId, worldC.workspaceId),
          eq(schema.roleTable.key, "admin"),
        ),
      );
    await setWorkspaceRoleCapabilities(
      worldC.workspaceId,
      "manager",
      at0250([
        ...expandCapabilities(BUILT_IN_ROLES.manager.capabilities, {
          tier: "workspace",
        }),
      ]),
    );
    await db.insert(schema.roleTable).values({
      id: `role-${randomUUID()}`,
      scope: "workspace",
      workspaceId: worldA.workspaceId,
      key: "custom-ops",
      name: "Custom Ops",
      rank: 45,
      capabilities: ["project:manage_members"],
      isSystem: false,
      isEditable: true,
    });

    // Customized / empty carrier rows: worldB has an empty owner carrier (is_editable=false),
    // an empty editable admin, and a narrowed manager; worldD has a customized superset admin
    // carrying an extra capability outside the admin closure (`workspace:transfer_ownership`).
    await setWorkspaceRoleCapabilities(worldB.workspaceId, "owner", []);
    await db
      .update(schema.roleTable)
      .set({ capabilities: [], isEditable: true, updatedAt: new Date() })
      .where(
        and(
          eq(schema.roleTable.scope, "workspace"),
          eq(schema.roleTable.workspaceId, worldB.workspaceId),
          eq(schema.roleTable.key, "admin"),
        ),
      );
    await managerCapsWithout(
      worldB.workspaceId,
      "project:manage_members",
      "project:self_assign_lead",
    );
    await setWorkspaceRoleCapabilities(worldD.workspaceId, "admin", [
      ...at0250(BUILT_IN_ROLES.admin.capabilities),
      "workspace:transfer_ownership",
    ]);

    // Materialize project-lead rows carrying the two stock strings (worldA, worldB) and a
    // custom admin-edited description (worldC).
    const leadA = await resolveRosterRole(
      db,
      worldA.workspaceId,
      "project-lead",
    );
    const leadB = await resolveRosterRole(
      db,
      worldB.workspaceId,
      "project-lead",
    );
    const leadC = await resolveRosterRole(
      db,
      worldC.workspaceId,
      "project-lead",
    );
    if (!leadA || !leadB || !leadC)
      throw new Error("project-lead rows missing");
    await db
      .update(schema.roleTable)
      .set({
        description:
          "Runs the project: manages members and settings, assigns and triages work.",
      })
      .where(eq(schema.roleTable.id, leadA.roleId));
    await db
      .update(schema.roleTable)
      .set({
        description:
          "Project-scope lead granted to the creator of a project (rbac.md built-in lead capabilities).",
      })
      .where(eq(schema.roleTable.id, leadB.roleId));
    await db
      .update(schema.roleTable)
      .set({ description: "Custom lead description kept across 0250." })
      .where(eq(schema.roleTable.id, leadC.roleId));

    const migrationSql = readFileSync(
      resolve(
        import.meta.dirname,
        "../../apps/api/drizzle/0250_project_self_assign_lead.sql",
      ),
      "utf8",
    );
    const statements = migrationSql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (let pass = 0; pass < 2; pass++) {
      for (const stmt of statements) {
        await db.execute(sql.raw(stmt));
      }
    }

    for (const key of ["owner", "admin", "manager"] as const) {
      const caps = ((await workspaceRoleRow(worldA.workspaceId, key))
        ?.capabilities ?? []) as string[];
      expect(
        caps.filter((c) => c === "project:self_assign_lead"),
        key,
      ).toEqual(["project:self_assign_lead"]);
    }
    for (const key of ["admin", "manager"] as const) {
      expect(
        (await workspaceRoleRow(worldC.workspaceId, key))?.capabilities,
        `worldC ${key}`,
      ).toContain("project:self_assign_lead");
    }
    for (const key of ["lead", "member", "viewer", "custom-ops"] as const) {
      expect(
        (await workspaceRoleRow(worldA.workspaceId, key))?.capabilities,
        key,
      ).not.toContain("project:self_assign_lead");
    }
    expect(
      (await workspaceRoleRow(worldB.workspaceId, "owner"))?.capabilities,
    ).toEqual([]);
    expect(
      (await workspaceRoleRow(worldB.workspaceId, "admin"))?.capabilities,
    ).toEqual([]);
    expect(
      (await workspaceRoleRow(worldB.workspaceId, "manager"))?.capabilities,
    ).not.toContain("project:self_assign_lead");
    expect(
      (await workspaceRoleRow(worldD.workspaceId, "admin"))?.capabilities,
    ).not.toContain("project:self_assign_lead");
    await seedWorkspaceBuiltInRoles(db, worldB.workspaceId);
    expect(
      (await workspaceRoleRow(worldB.workspaceId, "owner"))?.capabilities,
    ).toContain("project:self_assign_lead");
    expect(
      (await workspaceRoleRow(worldB.workspaceId, "admin"))?.capabilities,
    ).toEqual([]);

    const descOf = async (id: string) =>
      (
        await db
          .select({ description: schema.roleTable.description })
          .from(schema.roleTable)
          .where(eq(schema.roleTable.id, id))
      )[0]?.description;
    expect(await descOf(leadA.roleId)).toBe(
      "Runs the project: manages members, assigns and triages work.",
    );
    expect(await descOf(leadB.roleId)).toBe(
      "Runs the project: manages members, assigns and triages work.",
    );
    expect(await descOf(leadC.roleId)).toBe(
      "Custom lead description kept across 0250.",
    );
  });
});
