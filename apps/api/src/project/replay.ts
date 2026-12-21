import {
  BUILT_IN_ROLES,
  workspaceRoleSeesAllProjects,
} from "@taskdesk/permissions";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  replayTimestamp,
  revalidateIdempotent200,
  sameJson,
  utf8StoredForm,
} from "../middleware/replay-200";
import { revalidateParked200Replay } from "../middleware/replay-revalidation";
import { z } from "../openapi";
import { resolveCallerIdentity } from "../utils/has-project-reach";
import {
  inheritProjectStateSetBodySchema,
  projectSettingsInheritanceSchema,
} from "../workspace/project-settings-schema";
import listProjectStatesCtrl from "./controllers/list-project-states";
import {
  assertCanManageProspectiveParent,
  resolveRosterActor,
} from "./members/actor";
import { validateProjectMemberReplayReceipt } from "./members/replay";
import type { RosterEntry } from "./members/roster";
import {
  isWorkspaceMemberPerson,
  listProjectScopeRoles,
  loadProjectRoleCapabilities,
  ROSTER_ROLE_DEFINITIONS,
  userIsActiveUnsuspended,
} from "./members/roster.repository";
import {
  addProjectMemberBody,
  updateProjectMemberBody,
} from "./members/schema";
import { listProjectRoster } from "./members/service";
import { replayProjectRow } from "./reorder-replay";
import {
  findActiveDirectGrantForReplay,
  findCustomerAccessTargetReplayRow,
  findCustomerProjectAccessReplayRow,
  findDocumentLinkReplayRow,
  findProjectMemberAuditReplayEvidenceById,
  findProjectMemberReplayPerson,
  findProjectReplayRow,
  findStakeholderReplayRow,
} from "./replay.repository";
import { requireActiveProject } from "./require-active-project";
import {
  createProjectStateBody,
  createStakeholderBody,
  updateDocumentLinkBody,
  updateProjectOwnershipBody,
  updateProjectStateBody,
  updateStakeholderBody,
} from "./schema";
import { moveStateToPosition } from "./state-guard";

export function unavailableProjectReplay(): never {
  replayResultUnavailable("project_replay_result_unavailable");
}

function serialized(row: object): unknown {
  return JSON.parse(JSON.stringify(row));
}

function scope(c: Context) {
  const projectId = c.req.param("projectId") ?? c.req.param("id") ?? "";
  return { projectId, workspaceId: c.get("workspaceId") as string };
}

async function requireMutableProject(c: Context) {
  const { projectId, workspaceId } = scope(c);
  await requireActiveProject(projectId, workspaceId);
  return { projectId, workspaceId };
}

function projectReceipt(value: unknown) {
  return parseReplayReceipt(replayProjectRow, value, unavailableProjectReplay);
}

async function validateProjectRow(
  c: Context,
  value: unknown,
  expected: "archived" | "active" | "restored" | "ownership",
  input?: z.infer<typeof updateProjectOwnershipBody>,
) {
  const { projectId, workspaceId } = scope(c);
  const live = await findProjectReplayRow(workspaceId, projectId);
  if (!live || (expected !== "restored" && live.deletedAt !== null))
    throw new HTTPException(404, { message: "Project not found" });

  const receipt = projectReceipt(value);
  if (receipt.id !== projectId || receipt.workspaceId !== workspaceId)
    unavailableProjectReplay();
  if (
    (expected === "archived" && receipt.archivedAt === null) ||
    (expected === "active" && receipt.archivedAt !== null) ||
    (expected === "restored" &&
      (receipt.deletedAt !== null || receipt.purgeAfter !== null))
  )
    unavailableProjectReplay();
  if (input?.parentId !== undefined && receipt.parentId !== input.parentId)
    unavailableProjectReplay();
  if (
    input?.ownerTeamId !== undefined &&
    receipt.ownerTeamId !== input.ownerTeamId
  )
    unavailableProjectReplay();
  if (!sameJson(serialized(live), receipt)) unavailableProjectReplay();
}

async function validateArchive(c: Context, value: unknown) {
  await validateProjectRow(c, value, "archived");
}
async function validateUnarchive(c: Context, value: unknown) {
  await validateProjectRow(c, value, "active");
}
async function validateRestore(c: Context, value: unknown) {
  await validateProjectRow(c, value, "restored");
}
async function validateOwnership(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateProjectOwnershipBody,
    unavailableProjectReplay,
  );
  const { workspaceId } = scope(c);
  if (input.parentId !== undefined && input.parentId !== null)
    await assertCanManageProspectiveParent(c, {
      workspaceId,
      parentId: input.parentId,
    });
  await validateProjectRow(c, value, "ownership", input);
}

const replayedStakeholder = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  personId: z.string(),
  role: z.string(),
  escalationOrder: z.number(),
  escalationWaitMinutes: z.number(),
  active: z.boolean(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});

async function validateStakeholder(
  c: Context,
  value: unknown,
  validateInput: (
    receipt: z.infer<typeof replayedStakeholder>,
  ) => Promise<void> | void,
) {
  const { projectId } = await requireMutableProject(c);
  const receipt = parseReplayReceipt(
    replayedStakeholder,
    value,
    unavailableProjectReplay,
  );
  if (receipt.projectId !== projectId) unavailableProjectReplay();
  await validateInput(receipt);
  const live = await findStakeholderReplayRow(projectId, receipt.id);
  if (!live || !sameJson(serialized(live), receipt)) unavailableProjectReplay();
}

async function validateAddStakeholder(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createStakeholderBody,
    unavailableProjectReplay,
  );
  await validateStakeholder(c, value, (receipt) => {
    if (
      receipt.personId !== input.personId ||
      receipt.role !== utf8StoredForm(input.role) ||
      receipt.escalationOrder !== input.escalationOrder ||
      receipt.escalationWaitMinutes !== (input.escalationWaitMinutes ?? 0) ||
      receipt.active !== true
    )
      unavailableProjectReplay();
  });
}

async function validateUpdateStakeholder(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateStakeholderBody,
    unavailableProjectReplay,
  );
  const stakeholderId = c.req.param("stakeholderId") ?? "";
  await validateStakeholder(c, value, (receipt) => {
    if (
      receipt.id !== stakeholderId ||
      (input.role !== undefined &&
        receipt.role !== utf8StoredForm(input.role)) ||
      (input.escalationOrder !== undefined &&
        receipt.escalationOrder !== input.escalationOrder) ||
      (input.escalationWaitMinutes !== undefined &&
        receipt.escalationWaitMinutes !== input.escalationWaitMinutes)
    )
      unavailableProjectReplay();
  });
}

async function validateStandDownStakeholder(c: Context, value: unknown) {
  const stakeholderId = c.req.param("stakeholderId") ?? "";
  await validateStakeholder(c, value, (receipt) => {
    if (receipt.id !== stakeholderId || receipt.active !== false)
      unavailableProjectReplay();
  });
}

const replayedDocumentLink = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  url: z.string(),
  title: z.string(),
  kind: z.enum(["contract", "sow", "design", "handover", "other"]),
  description: z.string().nullable(),
  customerVisible: z.boolean(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});

async function validateUpdateDocumentLink(c: Context, value: unknown) {
  const { projectId } = await requireMutableProject(c);
  const documentLinkId = c.req.param("documentLinkId") ?? "";
  const live = await findDocumentLinkReplayRow(projectId, documentLinkId);
  if (!live)
    throw new HTTPException(404, { message: "Document link not found" });
  const input = await parseReplayBody(
    c,
    updateDocumentLinkBody,
    unavailableProjectReplay,
  );
  const receipt = parseReplayReceipt(
    replayedDocumentLink,
    value,
    unavailableProjectReplay,
  );
  if (
    receipt.projectId !== projectId ||
    receipt.id !== documentLinkId ||
    (input.url !== undefined && receipt.url !== utf8StoredForm(input.url)) ||
    (input.title !== undefined &&
      receipt.title !== utf8StoredForm(input.title)) ||
    (input.kind !== undefined && receipt.kind !== input.kind) ||
    (input.description !== undefined &&
      receipt.description !==
        (input.description?.trim()
          ? utf8StoredForm(input.description)
          : null)) ||
    (input.customerVisible !== undefined &&
      receipt.customerVisible !== input.customerVisible)
  )
    unavailableProjectReplay();
  if (!sameJson(serialized(live), receipt)) unavailableProjectReplay();
}

const replayedProjectState = z.strictObject({
  id: z.string(),
  stateTemplateId: z.string(),
  name: z.string(),
  group: z.enum(["backlog", "unstarted", "started", "completed", "cancelled"]),
  position: z.number().int(),
  isDefault: z.boolean(),
});
const replayedProjectStates = z.array(replayedProjectState);

type ProjectStateReceipt = z.infer<typeof replayedProjectState>;

async function validateStateList(
  c: Context,
  value: unknown,
  validateReceipt: (rows: ProjectStateReceipt[]) => void,
) {
  const { projectId, workspaceId } = await requireMutableProject(c);
  const receipt = parseReplayReceipt(
    replayedProjectStates,
    value,
    unavailableProjectReplay,
  );
  validateReceipt(receipt);
  // Pre-transactional historical state receipts superseded between commit and
  // readback deliberately fail closed with 409 within the 24-hour key TTL.
  const live = await listProjectStatesCtrl(projectId, workspaceId);
  if (!sameJson(live, receipt)) unavailableProjectReplay();
}

async function validateCreateState(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createProjectStateBody,
    unavailableProjectReplay,
  );
  await validateStateList(c, value, (rows) => {
    if (!rows.some((row) => row.stateTemplateId === input.stateTemplateId))
      unavailableProjectReplay();
  });
}

async function validateUpdateState(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateProjectStateBody,
    unavailableProjectReplay,
  );
  const stateId = c.req.param("stateId") ?? "";
  await validateStateList(c, value, (rows) => {
    const row = rows.find((candidate) => candidate.id === stateId);
    if (!row) unavailableProjectReplay();
    if (input.position !== undefined) {
      const order = moveStateToPosition(
        rows.map((candidate) => candidate.id),
        stateId,
        input.position,
      );
      if (!order || row.position !== order.indexOf(stateId))
        unavailableProjectReplay();
    }
    if (input.isDefault !== undefined && row.isDefault !== true)
      unavailableProjectReplay();
  });
}

async function validateArchiveState(c: Context, value: unknown) {
  const stateId = c.req.param("stateId") ?? "";
  await validateStateList(c, value, (rows) => {
    if (rows.some((row) => row.id === stateId)) unavailableProjectReplay();
  });
}

// Deliberate compatibility policy (R2-M2/R2-M5): pre-#1469 full-roster and
// unattributed bounded receipts cannot prove prior-role rank or operation attribution.
// They fail closed with 409 inside the 24-hour idempotency TTL rather than revalidate
// against whichever membership row happens to be newest.
const CANNOT_GRANT_TO_SELF =
  "cannot_grant_to_self: you cannot add yourself or change your own role on a project roster";

type ReplayRosterActor = Awaited<ReturnType<typeof resolveRosterActor>>;

async function findReplayProjectRole(workspaceId: string, roleKey: string) {
  const row = (await listProjectScopeRoles(db, workspaceId)).find(
    (role) => role.roleKey === roleKey,
  );
  if (!row?.isSystem) {
    throw new HTTPException(422, { message: "project_role_not_found" });
  }
  return row;
}

async function requireReplayEligiblePerson(
  current: { workspaceId: string; projectId: string },
  personId: string,
) {
  const person = await findProjectMemberReplayPerson(personId);
  if (!person) throw new HTTPException(404, { message: "Person not found" });
  if (
    person.side !== "staff" ||
    !person.active ||
    !(await userIsActiveUnsuspended(db, person.userId)) ||
    !(await isWorkspaceMemberPerson(db, current.workspaceId, person.userId))
  ) {
    throw new HTTPException(422, {
      message:
        "person_not_eligible: only active staff members of this workspace can join a project roster",
    });
  }
  return person;
}

async function assertReplayCanGrant(
  actor: ReplayRosterActor,
  workspaceId: string,
  roleKey: string,
  targetPersonId: string,
  allowSelf = false,
) {
  if (targetPersonId === actor.personId && !allowSelf) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  const role = await findReplayProjectRole(workspaceId, roleKey);
  if (role.roleRank > actor.rank) {
    throw new HTTPException(403, {
      message:
        "role_exceeds_caller_authority: you cannot grant a role above your own rank",
    });
  }
  if (actor.held === null) return role;
  const wanted = await loadProjectRoleCapabilities(db, role.roleId);
  const missing = [...wanted].filter((name) => !actor.held?.has(name));
  if (missing.length > 0) {
    throw new HTTPException(403, {
      message: `role_exceeds_caller_authority: you cannot grant capabilities you do not hold (${missing.slice(0, 5).join(", ")})`,
    });
  }
  return role;
}

async function assertReplaySelfRoleAuthority(
  actor: ReplayRosterActor,
  workspaceId: string,
  roleKey: string,
  adding: boolean,
) {
  if (actor.credential !== "session") {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  const role = await findReplayProjectRole(workspaceId, roleKey);
  const validRole = adding
    ? roleKey === "project-lead"
    : roleKey === "project-lead" || roleKey === "project-member";
  if (
    !validRole ||
    !actor.eligibleSelfWorkspaceRole ||
    !actor.workspaceSelfHeld.has("project:manage_members") ||
    (roleKey === "project-lead" &&
      !actor.workspaceSelfHeld.has("project:self_assign_lead"))
  ) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  const capabilities = await loadProjectRoleCapabilities(db, role.roleId);
  if (
    role.roleRank > actor.workspaceSelfRank ||
    [...capabilities].some((name) => !actor.workspaceSelfHeld.has(name))
  ) {
    throw new HTTPException(403, {
      message:
        "role_exceeds_caller_authority: you cannot grant a role above your own rank",
    });
  }
}

async function roleRankForReplay(workspaceId: string, roleKey: string | null) {
  if (roleKey === null) return null;
  const row = (await listProjectScopeRoles(db, workspaceId)).find(
    (role) => role.roleKey === roleKey,
  );
  if (row) return row.roleRank;
  const builtInKey =
    roleKey === "project-lead"
      ? ROSTER_ROLE_DEFINITIONS["project-lead"].builtIn
      : roleKey === "project-member"
        ? ROSTER_ROLE_DEFINITIONS["project-member"].builtIn
        : roleKey === "project-viewer"
          ? ROSTER_ROLE_DEFINITIONS["project-viewer"].builtIn
          : null;
  return builtInKey === null ? null : BUILT_IN_ROLES[builtInKey].rank;
}

async function requireRosterManager(c: Context) {
  const current = scope(c);
  const actor = await resolveRosterActor(c, current);
  if (!actor.canManageMembers)
    throw new HTTPException(403, { message: "Insufficient permissions" });
  return { ...current, actor };
}

function revalidateRosterReplay(
  validate: (
    c: Context,
    receipt: unknown,
  ) => Promise<RosterEntry[] | undefined>,
): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (
      !c.res.headers.has("idempotent-replayed") ||
      c.res.status < 200 ||
      c.res.status >= 300 ||
      c.res.status === 202
    )
      return;
    try {
      if (c.res.status !== 200) unavailableProjectReplay();
      let receipt: unknown;
      try {
        receipt = await c.res.clone().json();
      } catch {
        unavailableProjectReplay();
      }
      const hydrated = await validate(c, receipt);
      if (hydrated !== undefined) {
        const headers = new Headers(c.res.headers);
        headers.delete("content-length");
        // Hono merges context headers into a replacement response; clear the parked
        // response's byte count before assigning the hydrated roster.
        c.header("Content-Length", undefined);
        c.res = new Response(JSON.stringify(hydrated), {
          status: 200,
          headers,
        });
      }
    } catch (error) {
      c.header("idempotent-replayed");
      throw error;
    }
  };
}

async function rosterAuditEvidence(input: {
  auditId: string | undefined;
  workspaceId: string;
  projectId: string;
  personId: string;
}) {
  if (input.auditId === undefined) unavailableProjectReplay();
  const evidence = await findProjectMemberAuditReplayEvidenceById({
    auditId: input.auditId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    personId: input.personId,
  });
  if (!evidence) unavailableProjectReplay();
  return evidence;
}

async function validateJoinProjectReplay(
  c: Context,
  value: unknown,
): Promise<RosterEntry[] | undefined> {
  await validateJoinEligibility(c);
  const current = scope(c);
  const actor = await resolveRosterActor(c, current);
  await requireReplayEligiblePerson(current, actor.personId);
  const bounded = validateProjectMemberReplayReceipt(value, {
    projectId: current.projectId,
    personId: actor.personId,
    action: "added",
  });
  if (bounded?.outcome === undefined) unavailableProjectReplay();
  if (bounded.outcome === "changed") {
    const evidence = await rosterAuditEvidence({
      auditId: bounded.auditId,
      workspaceId: current.workspaceId,
      projectId: current.projectId,
      personId: actor.personId,
    });
    if (
      evidence.actorId !== actor.actorId ||
      evidence.actorType !== actor.actorType ||
      evidence.change !== "added" ||
      evidence.granted !== "true" ||
      evidence.afterRole !== "project-member"
    )
      unavailableProjectReplay();
    await assertReplayCanGrant(
      actor,
      current.workspaceId,
      "project-member",
      actor.personId,
      true,
    );
    if (
      !(await findActiveDirectGrantForReplay(actor.personId, current.projectId))
    )
      unavailableProjectReplay();
  }
  const live = await listProjectRoster(current);
  if (
    !live.some(
      (member) =>
        member.personId === actor.personId && member.source === "direct",
    )
  )
    unavailableProjectReplay();
  return live;
}

async function validateAddProjectMember(
  c: Context,
  value: unknown,
): Promise<RosterEntry[] | undefined> {
  const current = await requireRosterManager(c);
  const input = await parseReplayBody(
    c,
    addProjectMemberBody,
    unavailableProjectReplay,
  );
  const selfWrite = input.personId === current.actor.personId;
  if (selfWrite) {
    if (current.actor.credential !== "session") {
      throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
    }
    await requireActiveProject(current.projectId, current.workspaceId);
    await requireReplayEligiblePerson(current, input.personId);
    await assertReplaySelfRoleAuthority(
      current.actor,
      current.workspaceId,
      input.roleKey,
      true,
    );
  } else {
    await requireReplayEligiblePerson(current, input.personId);
    await assertReplayCanGrant(
      current.actor,
      current.workspaceId,
      input.roleKey,
      input.personId,
    );
  }
  const bounded = validateProjectMemberReplayReceipt(value, {
    projectId: current.projectId,
    personId: input.personId,
    action: "added",
  });
  if (bounded?.outcome !== "changed" || bounded.auditId === undefined)
    unavailableProjectReplay();
  const evidence = await rosterAuditEvidence({
    auditId: bounded.auditId,
    workspaceId: current.workspaceId,
    projectId: current.projectId,
    personId: input.personId,
  });
  if (
    evidence.actorId !== current.actor.actorId ||
    evidence.actorType !== current.actor.actorType ||
    evidence.change !== "added" ||
    evidence.granted !== "true" ||
    evidence.afterRole !== input.roleKey
  )
    unavailableProjectReplay();
  const live = await listProjectRoster(current);
  const liveRow = live.find(
    (member) =>
      member.personId === input.personId && member.source === "direct",
  );
  if (selfWrite && liveRow?.managedExternally) {
    throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
  }
  if (
    !(await findActiveDirectGrantForReplay(
      input.personId,
      current.projectId,
    )) ||
    liveRow?.roleKey !== input.roleKey
  )
    unavailableProjectReplay();
  return live;
}

async function validateUpdateProjectMember(
  c: Context,
  value: unknown,
): Promise<RosterEntry[] | undefined> {
  const current = await requireRosterManager(c);
  const input = await parseReplayBody(
    c,
    updateProjectMemberBody,
    unavailableProjectReplay,
  );
  const personId = c.req.param("personId") ?? "";
  const selfWrite = personId === current.actor.personId;
  if (selfWrite) {
    if (current.actor.credential !== "session") {
      throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
    }
    await requireActiveProject(current.projectId, current.workspaceId);
    await requireReplayEligiblePerson(current, personId);
    await assertReplaySelfRoleAuthority(
      current.actor,
      current.workspaceId,
      input.roleKey,
      false,
    );
  } else {
    await requireReplayEligiblePerson(current, personId);
    await assertReplayCanGrant(
      current.actor,
      current.workspaceId,
      input.roleKey,
      personId,
    );
  }
  const bounded = validateProjectMemberReplayReceipt(value, {
    projectId: current.projectId,
    personId,
    action: "updated",
  });
  if (bounded?.outcome !== "changed" && bounded?.outcome !== "noop")
    unavailableProjectReplay();
  if (bounded.outcome === "changed") {
    const evidence = await rosterAuditEvidence({
      auditId: bounded.auditId,
      workspaceId: current.workspaceId,
      projectId: current.projectId,
      personId,
    });
    if (
      evidence.actorId !== current.actor.actorId ||
      evidence.actorType !== current.actor.actorType ||
      evidence.change !== "role_changed" ||
      evidence.afterRole !== input.roleKey ||
      evidence.beforeRole === null
    )
      unavailableProjectReplay();
    if (selfWrite) {
      const validSelfTransition =
        (evidence.beforeRole === "project-member" &&
          input.roleKey === "project-lead") ||
        (evidence.beforeRole === "project-lead" &&
          input.roleKey === "project-member");
      if (!validSelfTransition) unavailableProjectReplay();
    } else {
      const priorRank = await roleRankForReplay(
        current.workspaceId,
        evidence.beforeRole,
      );
      if (priorRank === null) unavailableProjectReplay();
      if (priorRank > current.actor.rank) {
        throw new HTTPException(403, {
          message:
            "role_exceeds_caller_authority: you cannot change a member whose role is above your own rank",
        });
      }
    }
  }
  const live = await listProjectRoster(current);
  const liveRow = live.find(
    (member) => member.personId === personId && member.source === "direct",
  );
  if (selfWrite) {
    if (liveRow?.managedExternally) {
      throw new HTTPException(403, { message: CANNOT_GRANT_TO_SELF });
    }
    if (
      !(await findActiveDirectGrantForReplay(personId, current.projectId)) ||
      liveRow?.roleKey !== input.roleKey
    )
      unavailableProjectReplay();
  } else {
    if (
      bounded.outcome === "changed" &&
      !(await findActiveDirectGrantForReplay(personId, current.projectId))
    )
      unavailableProjectReplay();
    // A non-self noop may match an IdP-backed direct row without an explicit grant,
    // matching the writer's override-row semantics.
    if (liveRow?.roleKey !== input.roleKey) unavailableProjectReplay();
  }
  return live;
}

async function validateRemoveProjectMember(
  c: Context,
  value: unknown,
): Promise<RosterEntry[] | undefined> {
  const personId = c.req.param("personId") ?? "";
  const current = await requireRosterManager(c);
  const bounded = validateProjectMemberReplayReceipt(value, {
    projectId: current.projectId,
    personId,
    action: "removed",
  });
  if (bounded?.outcome !== "changed" || bounded.auditId === undefined)
    unavailableProjectReplay();
  const evidence = await rosterAuditEvidence({
    auditId: bounded.auditId,
    workspaceId: current.workspaceId,
    projectId: current.projectId,
    personId,
  });
  if (
    evidence.actorId !== current.actor.actorId ||
    evidence.actorType !== current.actor.actorType ||
    evidence.change !== "removed" ||
    evidence.granted !== "false" ||
    evidence.beforeRole === null
  )
    unavailableProjectReplay();
  const rank = await roleRankForReplay(
    current.workspaceId,
    evidence.beforeRole,
  );
  if (rank === null) unavailableProjectReplay();
  if (rank > current.actor.rank) {
    throw new HTTPException(403, {
      message:
        "role_exceeds_caller_authority: you cannot remove a member whose role is above your own rank",
    });
  }
  const live = await listProjectRoster(current);
  if (await findActiveDirectGrantForReplay(personId, current.projectId))
    unavailableProjectReplay();
  if (
    live.some(
      (member) =>
        member.personId === personId &&
        member.source === "direct" &&
        !member.managedExternally,
    )
  )
    unavailableProjectReplay();
  return live;
}

async function validateJoinEligibility(c: Context) {
  const current = scope(c);
  const identity = await resolveCallerIdentity(c, c.get("userId"));
  if (
    identity?.credential !== "session" ||
    identity.side !== "staff" ||
    !identity.authority.some(
      (grant) =>
        grant.scope === "workspace" &&
        grant.scopeId === current.workspaceId &&
        workspaceRoleSeesAllProjects(grant.roleKey),
    )
  )
    throw new HTTPException(403, { message: "Forbidden" });
}

const replayedCustomerAccess = z.strictObject({ granted: z.boolean() });

async function validateCustomerAccess(
  c: Context,
  value: unknown,
  granted: boolean,
) {
  const receipt = parseReplayReceipt(
    replayedCustomerAccess,
    value,
    unavailableProjectReplay,
  );
  if (receipt.granted !== granted) unavailableProjectReplay();
  const current = await requireRosterManager(c);
  const personId = c.req.param("personId") ?? "";
  const target = await findCustomerAccessTargetReplayRow(
    current.workspaceId,
    current.projectId,
    personId,
  );
  if (!target)
    throw new HTTPException(404, { message: "Project or customer not found" });
  const row = await findCustomerProjectAccessReplayRow(
    current.projectId,
    personId,
  );
  if ((row !== undefined) !== granted) unavailableProjectReplay();
}

const replayedInheritance = projectSettingsInheritanceSchema;

async function validateStateSet(c: Context, value: unknown) {
  const { projectId } = await requireMutableProject(c);
  await parseReplayBody(
    c,
    inheritProjectStateSetBodySchema,
    unavailableProjectReplay,
  );
  const receipt = parseReplayReceipt(
    replayedInheritance,
    value,
    unavailableProjectReplay,
  );
  if (receipt.projectId !== projectId || receipt.states.mode !== "inherit")
    unavailableProjectReplay();
  // Statically importing this projection would close a module cycle: settings-inheritance
  // owns the projection and also installs this validator on its route. The import happens
  // only when a replay is being revalidated, after both modules have finished initialising.
  const { readProjectSettingsInheritanceForReplay } = await import(
    "./settings-inheritance"
  );
  const live = await readProjectSettingsInheritanceForReplay(projectId);
  if (!sameJson(live, receipt)) unavailableProjectReplay();
}

export const revalidateArchiveProjectReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateArchive,
);
export const revalidateUnarchiveProjectReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateUnarchive,
);
export const revalidateRestoreProjectReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateRestore,
);
export const revalidateAddStakeholderReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateAddStakeholder,
);
export const revalidateUpdateStakeholderReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateUpdateStakeholder,
);
export const revalidateStandDownStakeholderReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateStandDownStakeholder,
);
// The document-link validator is target-first: it resolves the live document link
// before examining the receipt, so a missing link keeps the ordinary 404 even when
// the parked body no longer parses. `revalidateParked200Replay` (unlike
// `revalidateIdempotent200`) passes an unparseable body through as `undefined`
// instead of failing closed first, which is what lets that target-first order
// decide; a present link with a malformed receipt still fails closed with 409 in
// the strict receipt parser.
export const revalidateUpdateDocumentLinkReplay = revalidateParked200Replay(
  validateUpdateDocumentLink,
);
export const revalidateCreateProjectStateReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateCreateState,
);
export const revalidateUpdateProjectStateReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateUpdateState,
);
export const revalidateArchiveProjectStateReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateArchiveState,
);
export const revalidateProjectOwnershipReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateOwnership,
);
export const revalidateGrantProjectCustomerReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  (c, value) => validateCustomerAccess(c, value, true),
);
export const revalidateRevokeProjectCustomerReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  (c, value) => validateCustomerAccess(c, value, false),
);
export const revalidateJoinProjectReplay = revalidateRosterReplay(
  validateJoinProjectReplay,
);
export const revalidateAddProjectMemberReplay = revalidateRosterReplay(
  validateAddProjectMember,
);
export const revalidateUpdateProjectMemberReplay = revalidateRosterReplay(
  validateUpdateProjectMember,
);
export const revalidateRemoveProjectMemberReplay = revalidateRosterReplay(
  validateRemoveProjectMember,
);
export const revalidateProjectStateSetReplay = revalidateIdempotent200(
  unavailableProjectReplay,
  validateStateSet,
);
