import { createId } from "@paralleldrive/cuid2";
import {
  BUILT_IN_ROLES,
  type Capability,
  expandCapabilities,
  roleScopeTier,
} from "@taskdesk/permissions";
import { and, asc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { schema } from "../../database";
import type { Executor } from "../../database/executor";
import type { RosterRoleRef, RosterRow } from "./roster";

const { membershipTable, membershipGrantTable, personTable, roleTable } =
  schema;

/**
 * Project-scope roster roles. `project-lead` is seeded per workspace (migration 0124, written
 * on demand by `ensureProjectLeadRole`); `project-member` and `project-viewer` are the matching
 * system roles for the built-in `member` and `viewer` lists, created on first use the same way,
 * so adding a colleague to a roster never has to grant lead authority.
 */
export const ROSTER_ROLE_DEFINITIONS = {
  "project-lead": {
    name: "Project lead",
    builtIn: "lead",
    description: "Runs the project: manages members, assigns and triages work.",
  },
  "project-member": {
    name: "Project member",
    builtIn: "member",
    description:
      "Creates and updates work items, comments internally and takes work.",
  },
  "project-viewer": {
    name: "Project viewer",
    builtIn: "viewer",
    description: "Read-only access to the project.",
  },
} as const;
export type RosterRoleKey = keyof typeof ROSTER_ROLE_DEFINITIONS;
export const ROSTER_ROLE_KEYS = Object.keys(
  ROSTER_ROLE_DEFINITIONS,
) as RosterRoleKey[];

export function isRosterRoleKey(key: string): key is RosterRoleKey {
  return Object.hasOwn(ROSTER_ROLE_DEFINITIONS, key);
}

export async function listRosterPersonIds(
  executor: Executor,
  projectIds: string[],
  page: { limit: number; cursor?: string },
) {
  return await executor
    .selectDistinct({ personId: membershipTable.personId })
    .from(membershipTable)
    .where(
      and(
        eq(membershipTable.scope, "project"),
        inArray(membershipTable.scopeId, projectIds),
        page.cursor ? gt(membershipTable.personId, page.cursor) : undefined,
      ),
    )
    .orderBy(asc(membershipTable.personId))
    .limit(page.limit);
}

/** Project-scope `membership` rows of the given projects, joined with person and role. */
export async function loadRosterRows(
  executor: Executor,
  projectIds: readonly string[],
  personIds?: string[],
): Promise<Map<string, RosterRow[]>> {
  const out = new Map<string, RosterRow[]>();
  if (projectIds.length === 0 || personIds?.length === 0) return out;
  const rows = await executor
    .select({
      membershipId: membershipTable.id,
      projectId: membershipTable.scopeId,
      personId: personTable.id,
      displayName: sql<
        string | null
      >`coalesce(${personTable.displayName}, ${schema.userTable.name})`,
      active: personTable.active,
      jobTitle: personTable.jobTitle,
      roleId: roleTable.id,
      roleKey: roleTable.key,
      roleName: roleTable.name,
      roleRank: roleTable.rank,
      hasDirectGrant: sql<boolean>`exists (
        select 1 from ${membershipGrantTable} g
        where g.person_id = ${membershipTable.personId}
          and g.scope = 'project'
          and g.scope_id = ${membershipTable.scopeId}
          and g.source_kind = 'direct'
          and g.revoked_at is null
      )`,
      hasCurrentDirectGrant: sql<boolean>`exists (
        select 1 from ${membershipGrantTable} g
        where g.membership_id = ${membershipTable.id}
          and g.person_id = ${membershipTable.personId}
          and g.scope = 'project'
          and g.scope_id = ${membershipTable.scopeId}
          and g.role_id = ${membershipTable.roleId}
          and g.source_kind = 'direct'
          and g.revoked_at is null
      )`,
    })
    .from(membershipTable)
    .innerJoin(personTable, eq(personTable.id, membershipTable.personId))
    .innerJoin(roleTable, eq(roleTable.id, membershipTable.roleId))
    .leftJoin(schema.userTable, eq(schema.userTable.id, personTable.userId))
    .where(
      and(
        eq(membershipTable.scope, "project"),
        inArray(membershipTable.scopeId, [...projectIds]),
        personIds ? inArray(membershipTable.personId, personIds) : undefined,
      ),
    )
    .orderBy(asc(personTable.id));
  for (const { projectId, ...row } of rows) {
    const list = out.get(projectId);
    if (list) list.push(row);
    else out.set(projectId, [row]);
  }
  return out;
}

export async function loadProjectNames(
  executor: Executor,
  workspaceId: string,
  projectIds: readonly string[],
): Promise<Map<string, string>> {
  if (projectIds.length === 0) return new Map();
  const rows = await executor
    .select({ id: schema.projectTable.id, name: schema.projectTable.name })
    .from(schema.projectTable)
    .where(
      and(
        eq(schema.projectTable.workspaceId, workspaceId),
        inArray(schema.projectTable.id, [...projectIds]),
      ),
    );
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** The workspace's project-scope roles (any key), lowest rank first. */
export async function listProjectScopeRoles(
  executor: Executor,
  workspaceId: string,
): Promise<
  Array<RosterRoleRef & { isSystem: boolean; description: string | null }>
> {
  const rows = await executor
    .select({
      roleId: roleTable.id,
      roleKey: roleTable.key,
      roleName: roleTable.name,
      roleRank: roleTable.rank,
      isSystem: roleTable.isSystem,
      description: roleTable.description,
    })
    .from(roleTable)
    .where(
      and(
        eq(roleTable.scope, "project"),
        eq(roleTable.workspaceId, workspaceId),
      ),
    )
    .orderBy(asc(roleTable.rank), asc(roleTable.key));
  return rows;
}

/**
 * The role to grant for `key`: an existing project-scope role of the workspace, or - for the
 * three canonical roster keys only - a system role created on first use. A same-keyed row that
 * is not `is_system` is never trusted (fail closed), exactly like `ensureProjectLeadRole`.
 */
export async function resolveRosterRole(
  executor: Executor,
  workspaceId: string,
  key: string,
): Promise<RosterRoleRef | null> {
  const find = async () => {
    const [row] = await executor
      .select({
        roleId: roleTable.id,
        roleKey: roleTable.key,
        roleName: roleTable.name,
        roleRank: roleTable.rank,
        isSystem: roleTable.isSystem,
      })
      .from(roleTable)
      .where(
        and(
          eq(roleTable.scope, "project"),
          eq(roleTable.workspaceId, workspaceId),
          eq(roleTable.key, key),
        ),
      )
      // A role delete holds this row FOR UPDATE: wait for it, then re-read (gone is `null`).
      .for("share")
      .limit(1);
    return row;
  };
  let row = await find();
  if (!row && isRosterRoleKey(key)) {
    const definition = ROSTER_ROLE_DEFINITIONS[key];
    const builtIn = BUILT_IN_ROLES[definition.builtIn];
    await executor
      .insert(roleTable)
      .values({
        id: createId(),
        scope: "project",
        workspaceId,
        key,
        name: definition.name,
        description: definition.description,
        rank: builtIn.rank,
        capabilities: [...builtIn.capabilities],
        isSystem: true,
        isEditable: true,
      })
      .onConflictDoNothing();
    row = await find();
  }
  if (!row?.isSystem) return null;
  const { isSystem: _isSystem, ...ref } = row;
  return ref;
}

/** The person row, locked `FOR UPDATE` (first in the repo-wide lock order). */
export async function lockPersonById(executor: Executor, personId: string) {
  const [person] = await lockPersonsInOrder(executor, [personId]);
  return person;
}

/**
 * Lock one or more person rows in ascending `id` order (first in the repo-wide lock order)
 * so concurrent peer mutations writing `granted_by_person_id` cannot deadlock on person
 * foreign-key checks.
 */
export async function lockPersonsInOrder(
  executor: Executor,
  personIds: readonly string[],
  lock: "update" | "share" | "key share" = "update",
) {
  const uniqueIds = [
    ...new Set(personIds.filter((id) => id.length > 0)),
  ].sort();
  if (uniqueIds.length === 0) return [];
  return executor
    .select({
      id: personTable.id,
      userId: personTable.userId,
      side: personTable.side,
      active: personTable.active,
      organisationId: personTable.organisationId,
    })
    .from(personTable)
    .where(inArray(personTable.id, uniqueIds))
    .orderBy(asc(personTable.id))
    .for(lock);
}

/** Use the same workspace, person, then project order as project settings writes. */
export async function lockProjectCustomerAccessTarget(
  executor: Executor,
  input: {
    workspaceId: string;
    projectId: string;
    personId: string;
    actorPersonId: string;
  },
) {
  const [workspace] = await executor
    .select({ id: schema.workspaceTable.id })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, input.workspaceId))
    .for("share");
  if (!workspace) return undefined;
  // `FOR SHARE` keeps the workspace -> person -> project order while allowing the
  // `FOR KEY SHARE` lock portal writes take through person foreign keys.
  const people = await lockPersonsInOrder(
    executor,
    [input.personId, input.actorPersonId],
    "share",
  );
  if (!people.some((person) => person.id === input.personId)) return undefined;
  const [row] = await executor
    .select({ organisationId: schema.projectTable.organisationId })
    .from(schema.projectTable)
    .innerJoin(
      schema.personTable,
      eq(schema.personTable.organisationId, schema.projectTable.organisationId),
    )
    .where(
      and(
        eq(schema.projectTable.id, input.projectId),
        eq(schema.projectTable.workspaceId, input.workspaceId),
        eq(schema.personTable.id, input.personId),
        eq(schema.personTable.side, "customer"),
        eq(schema.personTable.active, true),
        eq(schema.personTable.isPlaceholder, false),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.projectTable.archivedAt),
      ),
    )
    .for("update", { of: schema.projectTable });
  return row;
}

/** Whether the person's login is a member of the workspace (people are added from there). */
export async function isWorkspaceMemberPerson(
  executor: Executor,
  workspaceId: string,
  userId: string | null,
): Promise<boolean> {
  if (userId === null) return false;
  const [row] = await executor
    .select({ id: schema.workspaceUserTable.id })
    .from(schema.workspaceUserTable)
    .where(
      and(
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
        eq(schema.workspaceUserTable.userId, userId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export async function findActiveDirectGrant(
  executor: Executor,
  personId: string,
  projectId: string,
) {
  const [row] = await executor
    .select({
      id: membershipGrantTable.id,
      roleId: membershipGrantTable.roleId,
      directOrigin: membershipGrantTable.directOrigin,
      grantedByPersonId: membershipGrantTable.grantedByPersonId,
    })
    .from(membershipGrantTable)
    .where(
      and(
        eq(membershipGrantTable.personId, personId),
        eq(membershipGrantTable.scope, "project"),
        eq(membershipGrantTable.scopeId, projectId),
        eq(membershipGrantTable.sourceKind, "direct"),
        isNull(membershipGrantTable.revokedAt),
      ),
    )
    .for("update")
    .limit(1);
  return row;
}

/** An admin-made direct grant (`direct_origin = 'admin'` requires the granting person). */
export async function insertAdminProjectGrant(
  executor: Executor,
  input: {
    personId: string;
    projectId: string;
    roleId: string;
    grantedByPersonId: string;
  },
): Promise<void> {
  await executor.insert(membershipGrantTable).values({
    id: createId(),
    personId: input.personId,
    scope: "project",
    scopeId: input.projectId,
    roleId: input.roleId,
    sourceKind: "direct",
    directOrigin: "admin",
    grantedByPersonId: input.grantedByPersonId,
    seesAll: false,
  });
}

export async function setDirectGrantRole(
  executor: Executor,
  grantId: string,
  roleId: string,
): Promise<void> {
  await executor
    .update(membershipGrantTable)
    .set({ roleId, updatedAt: new Date() })
    .where(eq(membershipGrantTable.id, grantId));
}

/**
 * Role change plus provenance on an `direct_origin = 'admin'` grant: the granting person is
 * rewritten so a self-promotion is marked self-issued, and another administrator's edit
 * supersedes self-issuance as an independent admin-issued grant.
 */
export async function setAdminDirectGrantRole(
  executor: Executor,
  grantId: string,
  roleId: string,
  grantedByPersonId: string,
): Promise<void> {
  await executor
    .update(membershipGrantTable)
    .set({ roleId, grantedByPersonId, updatedAt: new Date() })
    .where(eq(membershipGrantTable.id, grantId));
}

export async function revokeDirectGrant(
  executor: Executor,
  grantId: string,
): Promise<void> {
  const now = new Date();
  await executor
    .update(membershipGrantTable)
    .set({
      revokedAt: now,
      revocationReason: "direct_removed",
      membershipId: null,
      updatedAt: now,
    })
    .where(eq(membershipGrantTable.id, grantId));
}

function activeUserCondition() {
  return sql<boolean>`(
    ${schema.userTable.banned} is not true
    or (${schema.userTable.banExpires} is not null and ${schema.userTable.banExpires} <= now())
  )`;
}

/** Whether the login exists and is not under a live ban (expired suspensions do not count). */
export async function userIsActiveUnsuspended(
  executor: Executor,
  userId: string | null,
): Promise<boolean> {
  if (userId === null) return false;
  const [row] = await executor
    .select({ id: schema.userTable.id })
    .from(schema.userTable)
    .where(and(eq(schema.userTable.id, userId), activeUserCondition()))
    .limit(1);
  return row !== undefined;
}

export type RosterCandidate = {
  personId: string;
  displayName: string | null;
  email: string | null;
  workspaceRole: string;
};

type RosterCandidatePage = {
  limit: number;
  cursor?: string;
  excludeUserId: string;
};

/** Active staff people of the workspace (by workspace membership) with no direct roster row. */
export function listRosterCandidates(
  executor: Executor,
  workspaceId: string,
  projectId: string,
): Promise<RosterCandidate[]>;
export function listRosterCandidates(
  executor: Executor,
  workspaceId: string,
  projectId: string,
  page: RosterCandidatePage,
): Promise<Omit<RosterCandidate, "email">[]>;
export async function listRosterCandidates(
  executor: Executor,
  workspaceId: string,
  projectId: string,
  page?: RosterCandidatePage,
) {
  const selection = {
    personId: personTable.id,
    displayName: sql<
      string | null
    >`coalesce(${personTable.displayName}, ${schema.userTable.name})`,
    workspaceRole: schema.workspaceUserTable.role,
  };
  const query = (
    page
      ? executor.selectDistinctOn([personTable.id], selection)
      : executor.select({ ...selection, email: schema.userTable.email })
  )
    .from(schema.workspaceUserTable)
    .innerJoin(
      personTable,
      eq(personTable.userId, schema.workspaceUserTable.userId),
    )
    .innerJoin(
      schema.userTable,
      eq(schema.userTable.id, schema.workspaceUserTable.userId),
    )
    .where(
      and(
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
        eq(personTable.side, "staff"),
        eq(personTable.active, true),
        activeUserCondition(),
        page?.cursor ? gt(personTable.id, page.cursor) : undefined,
        page
          ? ne(schema.workspaceUserTable.userId, page.excludeUserId)
          : undefined,
        sql`not exists (
          select 1 from ${membershipTable} m
          where m.person_id = ${personTable.id}
            and m.scope = 'project' and m.scope_id = ${projectId}
            and exists (
              select 1 from ${membershipGrantTable} g
              where g.person_id = m.person_id and g.scope = 'project'
                and g.scope_id = m.scope_id and g.source_kind = 'direct'
                and g.revoked_at is null
            )
        )`,
      ),
    )
    .orderBy(
      ...(page
        ? [asc(personTable.id), asc(schema.workspaceUserTable.role)]
        : [asc(personTable.displayName), asc(personTable.id)]),
    );
  return await (page ? query.limit(page.limit) : query);
}

/**
 * The expanded capability closure of a project-scope role row (P4R1-M1). Read from the row, never
 * from the built-in list, so an edited `project-lead` is compared as it now stands.
 */
export async function loadProjectRoleCapabilities(
  executor: Executor,
  roleId: string,
): Promise<Set<Capability>> {
  const [row] = await executor
    .select({ capabilities: roleTable.capabilities })
    .from(roleTable)
    .where(eq(roleTable.id, roleId))
    .limit(1);
  const stored = Array.isArray(row?.capabilities)
    ? row.capabilities.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  return expandCapabilities(stored, { tier: roleScopeTier("project") });
}
