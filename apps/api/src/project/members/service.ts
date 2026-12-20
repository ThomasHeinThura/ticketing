import {
  BUILT_IN_ROLES,
  expandCapabilities,
  type ResolvedIdentity,
} from "@taskdesk/permissions";
import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../../audit/audit-writer";
import db from "../../database";
import type { Transaction } from "../../database/executor";
import { projectMembershipKeys } from "../../identity/membership-projection";
import { lockProjectMembershipScopes } from "../../identity/repository";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentWrite } from "../../middleware/idempotency.repository";
import { resolveIdentity } from "../../permissions/resolve-identity";
import { lockWorkspaceRoleAssignment } from "../../workspace/workspace-role-assignment.repository";
import { invalidateNativeAuthorization } from "../../ws";
import { descendantProjectIds, reachAncestorIds } from "../hierarchy";
import {
  findLiveProject,
  loadProjectAncestorIds,
  loadWorkspaceAncestry,
  lockProjectHierarchy,
} from "../hierarchy.repository";
import { resolveWorkspaceSelfAuthority } from "./actor";
import {
  buildRoster,
  decideRosterRemoval,
  previewReparentAccess,
  type RosterEntry,
  type RosterRoleRef,
} from "./roster";
import {
  findActiveDirectGrant,
  insertAdminProjectGrant,
  isWorkspaceMemberPerson,
  listProjectScopeRoles,
  listRosterCandidates,
  listRosterPersonIds,
  loadProjectNames,
  loadProjectRoleCapabilities,
  loadRosterRows,
  lockPersonsInOrder,
  ROSTER_ROLE_DEFINITIONS,
  ROSTER_ROLE_KEYS,
  resolveRosterRole,
  revokeDirectGrant,
  setAdminDirectGrantRole,
  setDirectGrantRole,
  userIsActiveUnsuspended,
} from "./roster.repository";

const CANNOT_GRANT_TO_SELF =
  "cannot_grant_to_self: you cannot add yourself or change your own role on a project roster";

export type RosterActor = {
  /** The acting person (`membership_grant.granted_by_person_id`). */
  personId: string;
  /** The actor's rank in this project (`callerRankInProject`). */
  rank: number;
  actorId: string;
  actorType: "person" | "api_key";
  /**
   * The capabilities the actor holds at this project, expanded (P4R1-M1). `null` for an instance
   * administrator, whose authority is not a capability list and who may grant any project role.
   */
  held: ReadonlySet<string> | null;
  /** Whether the caller holds `project:manage_members` on this project (including inherited grants). */
  canManageMembers: boolean;
  /** How this request authenticated; self-assignment requires `"session"`. */
  credential: ResolvedIdentity["credential"];
  /** Whether the actor holds an effective workspace owner/admin/manager grant here. */
  eligibleSelfWorkspaceRole: boolean;
  /** Expanded capabilities of only those eligible workspace grants (never project grants). */
  workspaceSelfHeld: ReadonlySet<string>;
  /** The highest rank among only those eligible workspace grants. */
  workspaceSelfRank: number;
};

type Scope = { workspaceId: string; projectId: string };

async function requireProject(tx: Transaction | typeof db, scope: Scope) {
  const project = await findLiveProject(tx, scope.workspaceId, scope.projectId);
  if (!project) throw new HTTPException(404, { message: "Project not found" });
  return project;
}

export async function loadRoster(
  executor: Transaction | typeof db,
  scope: Scope,
): Promise<RosterEntry[]> {
  const ancestorIds = await loadProjectAncestorIds(
    executor,
    scope.workspaceId,
    scope.projectId,
  );
  return loadRosterEntries(executor, scope, ancestorIds);
}

async function loadRosterEntries(
  executor: Transaction | typeof db,
  scope: Scope,
  ancestorIds: string[],
  personIds?: string[],
) {
  const ids = [scope.projectId, ...ancestorIds];
  const [rowsByProject, names] = await Promise.all([
    loadRosterRows(executor, ids, personIds),
    loadProjectNames(executor, scope.workspaceId, ancestorIds),
  ]);
  return buildRoster({
    direct: rowsByProject.get(scope.projectId) ?? [],
    ancestors: ancestorIds.map((id) => ({
      projectId: id,
      projectName: names.get(id) ?? id,
      rows: rowsByProject.get(id) ?? [],
    })),
  });
}

/**
 * The expanded capabilities a `project-lead` / `project-member` target role carries (from the
 * stored row, or the compiled built-in when the canonical row is not materialized yet), and
 * whether the caller's eligible workspace grants could accept it.
 */
async function targetRoleAuthority(
  executor: Transaction | typeof db,
  key: "project-lead" | "project-member",
  row: { roleId: string; roleRank: number; isSystem: boolean } | undefined,
): Promise<{ roleRank: number; capabilities: ReadonlySet<string> } | null> {
  if (row !== undefined && !row.isSystem) return null;
  const builtIn = BUILT_IN_ROLES[ROSTER_ROLE_DEFINITIONS[key].builtIn];
  return {
    roleRank: row?.roleRank ?? builtIn.rank,
    capabilities:
      row !== undefined
        ? await loadProjectRoleCapabilities(executor, row.roleId)
        : expandCapabilities(builtIn.capabilities, { tier: "workspace" }),
  };
}

function meetsTarget(
  self: {
    workspaceSelfHeld: ReadonlySet<string>;
    workspaceSelfRank: number;
  },
  target: { roleRank: number; capabilities: ReadonlySet<string> },
): boolean {
  return (
    target.roleRank <= self.workspaceSelfRank &&
    [...target.capabilities].every((name) => self.workspaceSelfHeld.has(name))
  );
}

/** The materialized `project-lead`/`project-member` role on a write path (already `isSystem`). */
async function meetsTargetRole(
  tx: Transaction,
  self: {
    workspaceSelfHeld: ReadonlySet<string>;
    workspaceSelfRank: number;
  },
  role: RosterRoleRef,
): Promise<boolean> {
  return meetsTarget(self, {
    roleRank: role.roleRank,
    capabilities: await loadProjectRoleCapabilities(tx, role.roleId),
  });
}

/** Current direct-plus-inherited roster projection used by roster mutation responses. */
export async function listProjectRoster(scope: Scope) {
  await requireProject(db, scope);
  return loadRoster(db, scope);
}

/** `GET /api/projects/{projectId}/members` */
export async function listProjectMembers(scope: Scope, actor?: RosterActor) {
  const project = await requireProject(db, scope);
  const [members, existing] = await Promise.all([
    loadRoster(db, scope),
    listProjectScopeRoles(db, scope.workspaceId),
  ]);
  const byKey = new Map(existing.map((role) => [role.roleKey, role]));
  // The canonical keys are always offered; one not yet created has `roleId: null` and is
  // created on first use. Any other project-scope role the workspace holds is listed too.
  const roles = [
    ...ROSTER_ROLE_KEYS.map((key) => {
      const row = byKey.get(key);
      const built = ROSTER_ROLE_DEFINITIONS[key];
      return {
        roleKey: key,
        roleName: row?.roleName ?? built.name,
        roleRank: row?.roleRank ?? builtInRank(key),
        roleId: row?.roleId ?? null,
        roleDescription: built.description as string | null,
        isSystem: true,
      };
    }),
    ...existing
      .filter((role) => !ROSTER_ROLE_KEYS.includes(role.roleKey as never))
      .map((role) => ({
        roleKey: role.roleKey,
        roleName: role.roleName,
        roleRank: role.roleRank,
        roleId: role.roleId as string | null,
        roleDescription: role.description,
        isSystem: role.isSystem,
      })),
  ].sort(
    (a, b) => a.roleRank - b.roleRank || a.roleKey.localeCompare(b.roleKey),
  );
  const selfAssignableRoleKeys =
    actor && project.archivedAt === null
      ? await computeSelfAssignableRoleKeys(db, scope, actor, members, byKey)
      : [];
  return {
    members,
    roles,
    callerRank: actor?.rank ?? 0,
    canManageMembers: actor?.canManageMembers ?? false,
    callerPersonId: actor?.personId,
    selfAssignableRoleKeys,
  };
}

/**
 * Which canonical roles the caller may assign to themselves on this roster, per the governing
 * rule: a session-authenticated staff workspace owner/admin/manager whose own eligible
 * workspace grants hold `project:manage_members` and cover the full rank and capabilities of
 * the target role. Anything else answers `[]`.
 */
async function computeSelfAssignableRoleKeys(
  executor: Transaction | typeof db,
  scope: Scope,
  actor: RosterActor,
  members: RosterEntry[],
  byKey: Map<string, { roleId: string; roleRank: number; isSystem: boolean }>,
): Promise<string[]> {
  if (
    actor.credential !== "session" ||
    !actor.eligibleSelfWorkspaceRole ||
    !actor.workspaceSelfHeld.has("project:manage_members") ||
    !(await isWorkspaceMemberPerson(executor, scope.workspaceId, actor.actorId))
  ) {
    return [];
  }
  const self = {
    workspaceSelfHeld: actor.workspaceSelfHeld,
    workspaceSelfRank: actor.workspaceSelfRank,
  };
  const target = async (key: "project-lead" | "project-member") => {
    const authority = await targetRoleAuthority(executor, key, byKey.get(key));
    return authority !== null && meetsTarget(self, authority);
  };
  const entry = members.find((member) => member.personId === actor.personId);
  if (
    entry !== undefined &&
    (entry.source !== "direct" || entry.managedExternally)
  ) {
    return [];
  }
  if (entry === undefined || entry.roleKey === "project-member") {
    return actor.workspaceSelfHeld.has("project:self_assign_lead") &&
      (await target("project-lead"))
      ? ["project-lead"]
      : [];
  }
  if (entry.roleKey === "project-lead") {
    return (await target("project-member")) ? ["project-member"] : [];
  }
  return [];
}

function builtInRank(key: (typeof ROSTER_ROLE_KEYS)[number]): number {
  return key === "project-lead" ? 50 : key === "project-member" ? 40 : 20;
}

export async function listProjectMembersPage(
  scope: Scope,
  limit: number,
  cursor?: string,
) {
  await requireProject(db, scope);
  const ancestors = await loadProjectAncestorIds(
    db,
    scope.workspaceId,
    scope.projectId,
  );
  const people = await listRosterPersonIds(
    db,
    [scope.projectId, ...ancestors],
    { limit: limit + 1, cursor },
  );
  const ids = people.slice(0, limit).map(({ personId }) => personId);
  const entries = await loadRosterEntries(db, scope, ancestors, ids);
  const byId = new Map(entries.map((entry) => [entry.personId, entry]));
  return {
    items: ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    }),
    nextCursor: people.length > limit ? (ids.at(-1) ?? null) : null,
  };
}

export async function listProjectMemberCandidatesPage(
  scope: Scope,
  userId: string,
  limit: number,
  cursor?: string,
) {
  await requireProject(db, scope);
  const rows = await listRosterCandidates(
    db,
    scope.workspaceId,
    scope.projectId,
    {
      limit: limit + 1,
      cursor,
      excludeUserId: userId,
    },
  );
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.personId ?? null) : null,
  };
}

/** `GET /api/projects/{projectId}/members/candidates` */
export async function listProjectMemberCandidates(scope: Scope) {
  await requireProject(db, scope);
  return listRosterCandidates(db, scope.workspaceId, scope.projectId);
}

async function auditRoster(
  tx: Transaction,
  scope: Scope,
  actor: RosterActor,
  target: { personId: string; organisationId: string },
  detail: {
    change: "added" | "role_changed" | "removed";
    before: RosterRoleRef | null;
    after: RosterRoleRef | null;
  },
) {
  return appendAuditLog(tx, {
    actorId: actor.actorId,
    actorType: actor.actorType,
    organisationId: target.organisationId,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    action: "membership.changed",
    entityType: "membership",
    entityId: target.personId,
    before: detail.before
      ? {
          scope: "project",
          scopeId: scope.projectId,
          role: detail.before.roleKey,
        }
      : null,
    after: {
      source: "project_roster",
      change: detail.change,
      scope: "project",
      scopeId: scope.projectId,
      role: detail.after?.roleKey ?? null,
      granted: detail.after !== null,
    },
  });
}

/**
 * A roster grant needs more than rank (`RL-3`, `RL-4`): the caller must hold every capability of
 * the role at this project's scope, so a rank-55 custom role that carries only `manage_members`
 * cannot mint `project-lead`; and nobody grants or changes their own role on a roster, which is
 * how a narrowed lead would promote themselves (P4R1-M1). Same subset rule as the workspace
 * guard (`role-assignment-guard.ts`).
 */
async function assertCanGrant(
  tx: Transaction,
  actor: RosterActor,
  role: RosterRoleRef,
  targetPersonId: string,
  allowSelf = false,
) {
  if (targetPersonId === actor.personId && !allowSelf) {
    throw new HTTPException(403, {
      message:
        "cannot_grant_to_self: you cannot add yourself or change your own role on a project roster",
    });
  }
  if (role.roleRank > actor.rank) {
    throw new HTTPException(403, {
      message:
        "role_exceeds_caller_authority: you cannot grant a role above your own rank",
    });
  }
  if (actor.held === null) return;
  const wanted = await loadProjectRoleCapabilities(tx, role.roleId as string);
  const missing = [...wanted].filter((name) => !actor.held?.has(name));
  if (missing.length > 0) {
    throw new HTTPException(403, {
      message: `role_exceeds_caller_authority: you cannot grant capabilities you do not hold (${missing.slice(0, 5).join(", ")})`,
    });
  }
}

async function requireTargetPerson(
  tx: Transaction,
  personId: string,
  alsoLockPersonId?: string,
) {
  // Person rows first (sorted ascending by id), then grants inside projectMembershipKeys.
  const locked = await lockPersonsInOrder(
    tx,
    alsoLockPersonId ? [personId, alsoLockPersonId] : [personId],
  );
  const person = locked.find((row) => row.id === personId);
  if (!person) throw new HTTPException(404, { message: "Person not found" });
  return person;
}

async function requireEligiblePerson(
  tx: Transaction,
  scope: Scope,
  person: { side: string; active: boolean; userId: string | null },
) {
  // PR-8: staff only. Inactive people cannot be added (AS-5 would refuse them anyway).
  if (
    person.side !== "staff" ||
    !person.active ||
    !(await userIsActiveUnsuspended(tx, person.userId)) ||
    !(await isWorkspaceMemberPerson(tx, scope.workspaceId, person.userId))
  ) {
    throw new HTTPException(422, {
      message:
        "person_not_eligible: only active staff members of this workspace can join a project roster",
    });
  }
}

/**
 * Re-resolve the actor's identity inside the locked transaction and derive fresh
 * self-assignment authority from the live workspace grants. The locked person row must still
 * be the actor's own (`liveIdentity.personId === person.id`); anything else refuses.
 */
async function liveSelfAuthority(
  tx: Transaction,
  scope: Scope,
  actor: RosterActor,
  person: { id: string },
) {
  if (actor.credential !== "session") {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  const liveIdentity = await resolveIdentity(
    { userId: actor.actorId, credential: "session" },
    tx,
  );
  if (!liveIdentity || liveIdentity.personId !== person.id) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  return resolveWorkspaceSelfAuthority(liveIdentity, scope.workspaceId);
}

/**
 * Locks for a roster self-write, in the repo-wide order: workspace role assignment, project
 * hierarchy, project row, target person, ancestors, then the project + ancestor membership
 * scopes. Returns the locked person and the fresh self-authority re-resolved under those locks.
 */
async function lockSelfWrite(
  tx: Transaction,
  scope: Scope,
  personId: string,
  actor: RosterActor,
  options?: { checkEligibilityFirst?: boolean },
) {
  await lockWorkspaceRoleAssignment(tx, scope.workspaceId);
  await lockProjectHierarchy(tx, scope.workspaceId);
  const project = await requireProject(tx, scope);
  if (project.archivedAt !== null) {
    throw new HTTPException(409, { message: "Project is archived" });
  }
  const person = await requireTargetPerson(tx, personId);
  const ancestorIds = await loadProjectAncestorIds(
    tx,
    scope.workspaceId,
    scope.projectId,
  );
  if (
    !(await lockProjectMembershipScopes(tx, [scope.projectId, ...ancestorIds]))
  )
    throw new HTTPException(404, { message: "Project not found" });
  if (options?.checkEligibilityFirst) {
    await requireEligiblePerson(tx, scope, person);
  }
  const self = await liveSelfAuthority(tx, scope, actor, person);
  return { person, self };
}

/** `POST /api/projects/{projectId}/members` with `input.personId === actor.personId`. */
async function addSelfProjectMember(
  tx: Transaction,
  scope: Scope,
  input: { personId: string; roleKey: string },
  actor: RosterActor,
) {
  const { person, self } = await lockSelfWrite(
    tx,
    scope,
    input.personId,
    actor,
    { checkEligibilityFirst: true },
  );
  if (await findActiveDirectGrant(tx, person.id, scope.projectId)) {
    throw new HTTPException(409, {
      message: "already_member: this person is already on the project roster",
    });
  }
  const role = await resolveRosterRole(tx, scope.workspaceId, input.roleKey);
  if (!role) {
    throw new HTTPException(422, { message: "project_role_not_found" });
  }
  if (
    (await loadRoster(tx, scope)).some((entry) => entry.personId === person.id)
  ) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  if (
    input.roleKey !== "project-lead" ||
    !self.eligibleSelfWorkspaceRole ||
    !self.workspaceSelfHeld.has("project:manage_members") ||
    !self.workspaceSelfHeld.has("project:self_assign_lead")
  ) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  if (!(await meetsTargetRole(tx, self, role))) {
    throw new HTTPException(403, {
      message:
        "role_exceeds_caller_authority: you cannot grant a role above your own rank",
    });
  }
  await insertAdminProjectGrant(tx, {
    personId: person.id,
    projectId: scope.projectId,
    roleId: role.roleId,
    grantedByPersonId: actor.personId,
  });
  await projectMembershipKeys(tx, [
    { personId: person.id, scope: "project", scopeId: scope.projectId },
  ]);
  const audit = await auditRoster(
    tx,
    scope,
    actor,
    { personId: person.id, organisationId: person.organisationId },
    {
      change: "added",
      before: null,
      after: role,
    },
  );
  return audit.id;
}

/** `PATCH /api/projects/{projectId}/members/{personId}` where the person is the actor. */
async function updateSelfProjectMemberRole(
  tx: Transaction,
  scope: Scope,
  input: { personId: string; roleKey: string },
  actor: RosterActor,
) {
  const { person, self } = await lockSelfWrite(
    tx,
    scope,
    input.personId,
    actor,
  );
  const roster = await loadRoster(tx, scope);
  const current = roster.find((entry) => entry.personId === person.id);
  if (!current) {
    throw new HTTPException(404, {
      message: "Member not found on this project",
    });
  }
  if (current.source !== "direct" || current.managedExternally) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  await requireEligiblePerson(tx, scope, person);
  if (
    !self.eligibleSelfWorkspaceRole ||
    !self.workspaceSelfHeld.has("project:manage_members")
  ) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  const role = await resolveRosterRole(tx, scope.workspaceId, input.roleKey);
  if (!role) {
    throw new HTTPException(422, { message: "project_role_not_found" });
  }
  const sameRole = current.roleId === role.roleId;
  const allowedTransition = sameRole
    ? input.roleKey === "project-lead" || input.roleKey === "project-member"
    : (current.roleKey === "project-member" &&
        input.roleKey === "project-lead") ||
      (current.roleKey === "project-lead" &&
        input.roleKey === "project-member");
  if (
    !allowedTransition ||
    (input.roleKey === "project-lead" &&
      !self.workspaceSelfHeld.has("project:self_assign_lead"))
  ) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  if (!(await meetsTargetRole(tx, self, role))) {
    throw new HTTPException(403, {
      message:
        "role_exceeds_caller_authority: you cannot grant a role above your own rank",
    });
  }
  if (sameRole) return undefined;
  const selfPromotion =
    current.roleKey === "project-member" && input.roleKey === "project-lead";

  const grant = await findActiveDirectGrant(tx, person.id, scope.projectId);
  if (grant && selfPromotion && grant.directOrigin === "admin") {
    // Mark the promotion self-issued (`granted_by_person_id = person_id`).
    await setAdminDirectGrantRole(tx, grant.id, role.roleId, actor.personId);
  } else if (grant) {
    // `project_creator` provenance and step-down keep the existing granting person.
    await setDirectGrantRole(tx, grant.id, role.roleId);
  } else {
    await insertAdminProjectGrant(tx, {
      personId: person.id,
      projectId: scope.projectId,
      roleId: role.roleId,
      grantedByPersonId: actor.personId,
    });
  }
  await projectMembershipKeys(tx, [
    { personId: person.id, scope: "project", scopeId: scope.projectId },
  ]);
  const audit = await auditRoster(
    tx,
    scope,
    actor,
    { personId: person.id, organisationId: person.organisationId },
    {
      change: "role_changed",
      before: current,
      after: role,
    },
  );
  return audit.id;
}

/** `POST /api/projects/{projectId}/members` */
export async function addProjectMember(
  scope: Scope,
  input: { personId: string; roleKey: string },
  actor: RosterActor,
  options: { selfJoin?: boolean } = {},
  reservation?: IdempotentWriteReservation,
) {
  const selfWrite =
    options.selfJoin !== true && input.personId === actor.personId;
  // Refuse keyed or impersonated self-writes before any identity re-resolution.
  if (selfWrite && actor.credential !== "session") {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  const roster = await db.transaction(async (tx) => {
    const completeReplay = (outcome: "changed" | "noop", auditId?: string) =>
      completeIdempotentWrite(tx, reservation, {
        __kind: "project_member_replay",
        projectId: scope.projectId,
        personId: input.personId,
        action: "added",
        outcome,
        ...(auditId === undefined ? {} : { auditId }),
      });
    if (selfWrite) {
      const auditId = await addSelfProjectMember(tx, scope, input, actor);
      await completeReplay("changed", auditId);
      return loadRoster(tx, scope);
    }
    await requireProject(tx, scope);
    const person = await requireTargetPerson(
      tx,
      input.personId,
      options.selfJoin ? undefined : actor.personId,
    );
    if (!(await lockProjectMembershipScopes(tx, [scope.projectId])))
      throw new HTTPException(404, { message: "Project not found" });
    await requireEligiblePerson(tx, scope, person);
    if (options.selfJoin) {
      if (
        input.personId !== actor.personId ||
        input.roleKey !== "project-member"
      )
        throw new HTTPException(403, {
          message: "Invalid self-join target or role",
        });
      if (
        (await loadRoster(tx, scope)).some(
          (entry) => entry.personId === person.id && entry.source === "direct",
        )
      ) {
        await completeReplay("noop");
        return loadRoster(tx, scope);
      }
    }
    const role = await resolveRosterRole(tx, scope.workspaceId, input.roleKey);
    if (!role) {
      throw new HTTPException(422, { message: "project_role_not_found" });
    }
    await assertCanGrant(tx, actor, role, person.id, options.selfJoin === true);
    if (await findActiveDirectGrant(tx, person.id, scope.projectId)) {
      throw new HTTPException(409, {
        message: "already_member: this person is already on the project roster",
      });
    }
    await insertAdminProjectGrant(tx, {
      personId: person.id,
      projectId: scope.projectId,
      roleId: role.roleId,
      grantedByPersonId: actor.personId,
    });
    await projectMembershipKeys(tx, [
      { personId: person.id, scope: "project", scopeId: scope.projectId },
    ]);
    const audit = await auditRoster(
      tx,
      scope,
      actor,
      { personId: person.id, organisationId: person.organisationId },
      {
        change: "added",
        before: null,
        after: role,
      },
    );
    await completeReplay("changed", audit.id);
    return loadRoster(tx, scope);
  });
  await invalidateNativeAuthorization({ projectId: scope.projectId });
  return roster;
}

/**
 * `PATCH /api/projects/{projectId}/members/{personId}` (PR-3): change a role. On a person who
 * is only inherited (or only held by an identity-provider mapping) this writes the explicit
 * child row that overrides it.
 */
export async function updateProjectMemberRole(
  scope: Scope,
  input: { personId: string; roleKey: string },
  actor: RosterActor,
  reservation?: IdempotentWriteReservation,
) {
  const selfWrite = input.personId === actor.personId;
  // Refuse keyed or impersonated self-writes before any identity re-resolution.
  if (selfWrite && actor.credential !== "session") {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  const roster = await db.transaction(async (tx) => {
    const completeReplay = (outcome: "changed" | "noop", auditId?: string) =>
      completeIdempotentWrite(tx, reservation, {
        __kind: "project_member_replay",
        projectId: scope.projectId,
        personId: input.personId,
        action: "updated",
        outcome,
        ...(auditId === undefined ? {} : { auditId }),
      });
    if (selfWrite) {
      const auditId = await updateSelfProjectMemberRole(
        tx,
        scope,
        input,
        actor,
      );
      if (auditId !== undefined) {
        await completeReplay("changed", auditId);
      } else {
        await completeReplay("noop");
      }
      return loadRoster(tx, scope);
    }
    await requireProject(tx, scope);
    const person = await requireTargetPerson(
      tx,
      input.personId,
      actor.personId,
    );
    if (!(await lockProjectMembershipScopes(tx, [scope.projectId])))
      throw new HTTPException(404, { message: "Project not found" });
    const roster = await loadRoster(tx, scope);
    const current = roster.find((entry) => entry.personId === person.id);
    if (!current) {
      throw new HTTPException(404, {
        message: "Member not found on this project",
      });
    }
    if (current.roleRank > actor.rank) {
      throw new HTTPException(403, {
        message:
          "role_exceeds_caller_authority: you cannot change a member whose role is above your own rank",
      });
    }
    const role = await resolveRosterRole(tx, scope.workspaceId, input.roleKey);
    if (!role) {
      throw new HTTPException(422, { message: "project_role_not_found" });
    }
    await assertCanGrant(tx, actor, role, person.id);
    if (current.source === "direct" && current.roleId === role.roleId) {
      await completeReplay("noop");
      return loadRoster(tx, scope);
    }

    const grant = await findActiveDirectGrant(tx, person.id, scope.projectId);
    if (grant && grant.directOrigin === "admin") {
      // Another administrator's re-assignment supersedes self-issuance.
      await setAdminDirectGrantRole(tx, grant.id, role.roleId, actor.personId);
    } else if (grant) {
      // `project_creator` grants keep their origin and null granting person.
      await setDirectGrantRole(tx, grant.id, role.roleId);
    } else {
      await insertAdminProjectGrant(tx, {
        personId: person.id,
        projectId: scope.projectId,
        roleId: role.roleId,
        grantedByPersonId: actor.personId,
      });
    }
    await projectMembershipKeys(tx, [
      { personId: person.id, scope: "project", scopeId: scope.projectId },
    ]);
    const audit = await auditRoster(
      tx,
      scope,
      actor,
      { personId: person.id, organisationId: person.organisationId },
      {
        change: "role_changed",
        before: current,
        after: role,
      },
    );
    await completeReplay("changed", audit.id);
    return loadRoster(tx, scope);
  });
  await invalidateNativeAuthorization({ projectId: scope.projectId });
  return roster;
}

/**
 * `DELETE /api/projects/{projectId}/members/{personId}` (PR-4): removes a DIRECT row only. An
 * inherited membership answers 409 `inherited_membership` naming the ancestor to remove it at.
 */
export async function removeProjectMember(
  scope: Scope,
  input: { personId: string },
  actor: RosterActor,
  reservation?: IdempotentWriteReservation,
) {
  const roster = await db.transaction(async (tx) => {
    await requireProject(tx, scope);
    const person = await requireTargetPerson(tx, input.personId);
    if (!(await lockProjectMembershipScopes(tx, [scope.projectId])))
      throw new HTTPException(404, { message: "Project not found" });
    const { parents, deleted } = await loadWorkspaceAncestry(
      tx,
      scope.workspaceId,
    );
    const ancestorIds = reachAncestorIds(parents, deleted, scope.projectId);
    const rowsByProject = await loadRosterRows(tx, [
      scope.projectId,
      ...ancestorIds,
    ]);
    const directRow = (rowsByProject.get(scope.projectId) ?? []).find(
      (row) => row.personId === person.id,
    );
    const verdict = decideRosterRemoval({
      directRow,
      ancestorIdsNearestFirst: ancestorIds,
      ancestorMemberOf: new Set(
        ancestorIds.filter((id) =>
          (rowsByProject.get(id) ?? []).some(
            (row) => row.personId === person.id,
          ),
        ),
      ),
    });
    if (!verdict.allowed) {
      if (verdict.code === "not_on_roster") {
        throw new HTTPException(404, {
          message: "Member not found on this project",
        });
      }
      if (verdict.code === "inherited_membership") {
        throw new HTTPException(409, {
          message: `inherited_membership: inherited from project ${verdict.inheritedFrom}; remove this person at that parent project`,
        });
      }
      throw new HTTPException(409, {
        message:
          "managed_membership: this membership comes from an identity-provider mapping; change the mapping instead",
      });
    }
    if (directRow && directRow.roleRank > actor.rank) {
      throw new HTTPException(403, {
        message:
          "role_exceeds_caller_authority: you cannot remove a member whose role is above your own rank",
      });
    }
    const grant = await findActiveDirectGrant(tx, person.id, scope.projectId);
    if (!grant) {
      throw new HTTPException(409, {
        message: "pending_action_target_changed",
      });
    }
    await revokeDirectGrant(tx, grant.id);
    await projectMembershipKeys(tx, [
      { personId: person.id, scope: "project", scopeId: scope.projectId },
    ]);
    const audit = await auditRoster(
      tx,
      scope,
      actor,
      { personId: person.id, organisationId: person.organisationId },
      {
        change: "removed",
        before: directRow ?? null,
        after: null,
      },
    );
    await completeIdempotentWrite(tx, reservation, {
      __kind: "project_member_replay",
      projectId: scope.projectId,
      personId: input.personId,
      action: "removed",
      outcome: "changed",
      auditId: audit.id,
    });
    return loadRoster(tx, scope);
  });
  await invalidateNativeAuthorization({ projectId: scope.projectId });
  return roster;
}

/**
 * `GET /api/projects/{projectId}/ownership/preview?parentId=` : who gains and loses access if
 * the project is re-parented (edge-case table, "Project moved to a different parent"). Same
 * ancestor reach rules as the roster; nothing is written.
 */
export async function previewReparent(
  scope: Scope,
  newParentId: string | null,
) {
  const project = await requireProject(db, scope);
  const { parents, deleted } = await loadWorkspaceAncestry(
    db,
    scope.workspaceId,
  );
  const moved = new Map(parents);
  moved.set(scope.projectId, newParentId);
  const oldAncestors = reachAncestorIds(parents, deleted, scope.projectId);
  const newAncestors =
    newParentId === null
      ? []
      : reachAncestorIds(moved, deleted, scope.projectId);
  const ids = [...new Set([scope.projectId, ...oldAncestors, ...newAncestors])];
  const [rowsByProject, names] = await Promise.all([
    loadRosterRows(db, ids),
    loadProjectNames(db, scope.workspaceId, ids),
  ]);
  const directPersonIds = new Set(
    (rowsByProject.get(scope.projectId) ?? []).map((row) => row.personId),
  );
  const descendantCount = descendantProjectIds(parents, scope.projectId).length;
  return {
    projectId: scope.projectId,
    currentParentId: project.parentId,
    newParentId,
    descendantProjectCount: descendantCount,
    ...previewReparentAccess({
      parents,
      deleted,
      projectId: scope.projectId,
      newParentId,
      directPersonIds,
      rowsByProject,
      projectNames: names,
    }),
  };
}
