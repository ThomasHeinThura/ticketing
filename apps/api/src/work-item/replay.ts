import { can, reaches } from "@taskdesk/permissions";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import {
  parseReplayReceipt,
  replayResultUnavailable,
  replayTimestamp,
  sameJson,
  timestampEqual,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import {
  loadProjectAncestorIdsFor,
  loadProjectOwnerTeamIdFor,
} from "../project/hierarchy.repository";
import { hasProjectReadCapability } from "../utils/has-project-reach";
import {
  assertCallerHasCapability,
  capabilityCredential,
} from "../utils/require-workspace-capability";
import { resolveAssigneeEligibility } from "./assignee-eligibility";
import { replayedWorkItemRow } from "./move-replay";
import { resolveWorkItemProjectAuthority } from "./project-authority";
import {
  findLatestTransitionReplayEvidence,
  findLiveWorkItemReplayRow,
  findStateTemplateIdForReplay,
  findWorkItemProjectReplayState,
  findWorkItemReplayRow,
  findWorkItemReplayRowById,
  listWorkItemActorRoleIdsForReplay,
  type WorkItemReplayRow,
  workItemKeyAliasExistsForReplay,
} from "./replay.repository";
import {
  assignWorkItemBody,
  createWorkItemBody,
  setWorkItemParentBody,
  transitionWorkItemBody,
  updateWorkItemBody,
} from "./schema";

function unavailableWorkItemParentReplay(): never {
  replayResultUnavailable("work_item_parent_replay_result_unavailable");
}
function unavailableWorkItemAssignReplay(): never {
  replayResultUnavailable("work_item_assign_replay_result_unavailable");
}
function unavailableWorkItemTransitionReplay(): never {
  replayResultUnavailable("work_item_transition_replay_result_unavailable");
}
function unavailableWorkItemArchiveReplay(): never {
  replayResultUnavailable("work_item_archive_replay_result_unavailable");
}
function unavailableWorkItemRestoreReplay(): never {
  replayResultUnavailable("work_item_restore_replay_result_unavailable");
}
function unavailableWorkItemCreateReplay(): never {
  replayResultUnavailable("work_item_create_replay_result_unavailable");
}
function unavailableWorkItemUpdateReplay(): never {
  replayResultUnavailable("work_item_update_replay_result_unavailable");
}

async function parseBody<T>(
  c: Context,
  schema: {
    safeParse(
      value: unknown,
    ): { success: true; data: T } | { success: false; error?: unknown };
  },
  unavailable: () => never,
): Promise<T> {
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    unavailable();
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) unavailable();
  return parsed.data;
}

function replayScope(c: Context, unavailable: () => never) {
  const key = c.req.param("key");
  const workspaceId = c.get("workspaceId") as string | undefined;
  const userId = c.get("userId") as string | undefined;
  if (!key || !workspaceId || !userId) unavailable();
  return { key, workspaceId, userId };
}

function replayCreateScope(c: Context, unavailable: () => never) {
  const projectId = c.req.param("projectId");
  const workspaceId = c.get("workspaceId") as string | undefined;
  const userId = c.get("userId") as string | undefined;
  if (!projectId || !workspaceId || !userId) unavailable();
  return { projectId, workspaceId, userId };
}

function nullableTimestampEqual(
  serialized: string | null,
  value: Date | null,
): boolean {
  if (serialized === null) return value === null;
  return value !== null && timestampEqual(serialized, value);
}

/** Exact persisted-row equality for a receipt that is itself a serialized full work-item row. */
export function workItemReplayRowMatches(
  receipt: z.infer<typeof replayedWorkItemRow>,
  row: WorkItemReplayRow,
): boolean {
  return (
    receipt.id === row.id &&
    receipt.projectId === row.projectId &&
    receipt.workspaceId === row.workspaceId &&
    receipt.typeId === row.typeId &&
    receipt.number === row.number &&
    receipt.key === row.key &&
    receipt.title === row.title &&
    sameJson(receipt.description, row.description) &&
    receipt.stateId === row.stateId &&
    receipt.priority === row.priority &&
    receipt.assigneeId === row.assigneeId &&
    receipt.requesterId === row.requesterId &&
    receipt.parentId === row.parentId &&
    receipt.serviceId === row.serviceId &&
    receipt.cycleId === row.cycleId &&
    receipt.moduleId === row.moduleId &&
    receipt.estimatePointId === row.estimatePointId &&
    nullableTimestampEqual(receipt.slaStartedAt, row.slaStartedAt) &&
    receipt.slaPolicyVersionId === row.slaPolicyVersionId &&
    nullableTimestampEqual(receipt.firstResponseAt, row.firstResponseAt) &&
    nullableTimestampEqual(receipt.resolvedAt, row.resolvedAt) &&
    receipt.position === row.position &&
    receipt.customerVisibility === row.customerVisibility &&
    nullableTimestampEqual(receipt.startDate, row.startDate) &&
    nullableTimestampEqual(receipt.dueDate, row.dueDate) &&
    nullableTimestampEqual(receipt.archivedAt, row.archivedAt) &&
    nullableTimestampEqual(receipt.deletedAt, row.deletedAt) &&
    receipt.version === row.version &&
    timestampEqual(receipt.createdAt, row.createdAt) &&
    timestampEqual(receipt.updatedAt, row.updatedAt)
  );
}

function requiredReplayValue<T>(
  value: T | null | undefined,
  unavailable: () => never,
): T {
  if (value === null || value === undefined) unavailable();
  return value as T;
}

async function requireLiveContainingProject(
  row: WorkItemReplayRow,
  workspaceId: string,
): Promise<void> {
  const project = await findWorkItemProjectReplayState(
    row.projectId,
    workspaceId,
  );
  if (!project || project.archivedAt !== null || project.deletedAt !== null)
    throw new HTTPException(404, { message: "Work item not found" });
}

/** Shared by the compatibility and versioned parent routes. */
export async function revalidateSetWorkItemParentReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableWorkItemParentReplay;
  const { key, workspaceId } = replayScope(c, unavailable);
  const body = await parseBody(c, setWorkItemParentBody, unavailable);
  const row = await findWorkItemReplayRow(key, workspaceId);
  if (!row || row.deletedAt !== null)
    throw new HTTPException(404, { message: "Work item not found" });
  await requireLiveContainingProject(row, workspaceId);
  const parent = await findLiveWorkItemReplayRow(body.parentKey, workspaceId);
  if (!parent)
    throw new HTTPException(404, { message: "Parent work item not found" });
  const receipt = parseReplayReceipt(replayedWorkItemRow, replay, unavailable);
  if (receipt.key !== key || receipt.workspaceId !== workspaceId) unavailable();
  if (!workItemReplayRowMatches(receipt, row)) unavailable();
  if (parent.id !== receipt.parentId || parent.projectId !== receipt.projectId)
    unavailable();
}

const replayedAssignment = z.strictObject({
  key: z.string(),
  assigneeId: z.string(),
  previousAssigneeId: z.string().nullable(),
  version: z.number().int().positive(),
});

/** Re-check the conditional assignment authority and the exact committed assignment outcome. */
export async function revalidateAssignWorkItemReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableWorkItemAssignReplay;
  const { key, workspaceId, userId } = replayScope(c, unavailable);
  const body = await parseBody(c, assignWorkItemBody, unavailable);
  const workItemId = requiredReplayValue(
    c.get("workItemId") as string | undefined,
    unavailable,
  );
  const projectId = requiredReplayValue(
    c.get("projectId") as string | undefined,
    unavailable,
  );
  const authority = await resolveWorkItemProjectAuthority(
    c,
    userId,
    workspaceId,
    projectId,
    workItemId,
  );
  const allowed =
    authority !== null &&
    (authority.can("work_item:assign") ||
      (authority.identity.personId === body.assigneeId &&
        authority.can("work_item:update")));
  if (!allowed) {
    throw new HTTPException(403, { message: "Insufficient permissions" });
  }

  const current = await findWorkItemReplayRow(key, workspaceId);
  if (!current || current.deletedAt !== null)
    throw new HTTPException(404, { message: "Work item not found" });
  await requireLiveContainingProject(current, workspaceId);
  const receipt = parseReplayReceipt(replayedAssignment, replay, unavailable);
  if (receipt.key !== key || receipt.assigneeId !== body.assigneeId)
    unavailable();
  const row = current;
  if (
    row.id !== workItemId ||
    row.projectId !== projectId ||
    row.assigneeId !== receipt.assigneeId ||
    row.version !== receipt.version ||
    row.archivedAt !== null ||
    row.deletedAt !== null
  )
    unavailable();

  // A redundant assign of the current holder is a genuine no-op and stays valid even if
  // that holder has since left the roster or been deactivated (AS-8). A changed holder is
  // proof that the original write assigned someone new, so AS-5 eligibility is live again.
  if (receipt.previousAssigneeId !== receipt.assigneeId) {
    const eligibility = await resolveAssigneeEligibility(
      db,
      row.projectId,
      receipt.assigneeId,
    );
    if (!eligibility.eligible) {
      throw new HTTPException(400, {
        message:
          eligibility.reason === "not_on_roster"
            ? "That person is not on this project's roster -- add them to the project first"
            : "That person is deactivated and cannot be assigned work",
      });
    }
  }
}

const replayedTransition = z.strictObject({
  key: z.string(),
  stateId: z.string(),
  assigneeId: z.string().nullable(),
  resolvedAt: replayTimestamp.nullable(),
  version: z.number().int().positive(),
});

/** Re-check transition identity/capability reach plus the exact persisted transition outcome. */
export async function revalidateTransitionWorkItemReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableWorkItemTransitionReplay;
  const { key, workspaceId, userId } = replayScope(c, unavailable);
  const body = await parseBody(c, transitionWorkItemBody, unavailable);

  const session = c.get("session") as {
    impersonatedBy?: string | null;
  } | null;
  const identity = await resolveRequestIdentity({
    userId,
    apiKey: c.get("apiKey"),
    impersonatedBy: session?.impersonatedBy,
  });
  if (!identity) throw new HTTPException(403, { message: "Forbidden" });

  const row = await findWorkItemReplayRow(key, workspaceId);
  if (!row || row.deletedAt !== null)
    throw new HTTPException(404, { message: "Work item not found" });
  await requireLiveContainingProject(row, workspaceId);

  const receipt = parseReplayReceipt(replayedTransition, replay, unavailable);
  if (receipt.key !== key) unavailable();

  const evidence = await findLatestTransitionReplayEvidence(row.id);
  if (!evidence)
    replayResultUnavailable("work_item_transition_replay_result_unavailable");
  if (
    evidence.newStateId !== receipt.stateId ||
    evidence.transitionId === null ||
    evidence.workflowVersionId === null ||
    evidence.edgeToStateTemplateId !== body.toStateTemplateId
  )
    unavailable();
  if (evidence.edgeRoleId !== null) {
    const roles = await listWorkItemActorRoleIdsForReplay(
      identity.personId,
      workspaceId,
      row.projectId,
    );
    if (!roles.includes(evidence.edgeRoleId)) {
      throw new HTTPException(409, {
        message:
          "No transition matches the requested target for this actor from the work item's current state",
      });
    }
  }
  if (
    row.stateId !== receipt.stateId ||
    row.assigneeId !== receipt.assigneeId ||
    !nullableTimestampEqual(receipt.resolvedAt, row.resolvedAt) ||
    row.version !== receipt.version ||
    row.archivedAt !== null
  )
    unavailable();
  const state = await findStateTemplateIdForReplay(receipt.stateId);
  if (!state || state.stateTemplateId !== body.toStateTemplateId) unavailable();
}

/** Validate the exact archived row a successful archive wrote. */
export async function revalidateArchiveWorkItemReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableWorkItemArchiveReplay;
  const { key, workspaceId } = replayScope(c, unavailable);
  const row = await findWorkItemReplayRow(key, workspaceId);
  if (!row || row.deletedAt !== null)
    throw new HTTPException(404, { message: "Work item not found" });
  await requireLiveContainingProject(row, workspaceId);
  const receipt = parseReplayReceipt(replayedWorkItemRow, replay, unavailable);
  if (receipt.key !== key || receipt.workspaceId !== workspaceId) unavailable();
  if (!workItemReplayRowMatches(receipt, row)) unavailable();
  if (receipt.archivedAt === null || receipt.deletedAt !== null)
    unavailableWorkItemArchiveReplay();
}

/** Validate the exact active row a successful restore wrote. */
export async function revalidateRestoreWorkItemReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableWorkItemRestoreReplay;
  const { key, workspaceId } = replayScope(c, unavailable);
  const row = await findWorkItemReplayRow(key, workspaceId);
  if (!row) throw new HTTPException(404, { message: "Work item not found" });
  await requireLiveContainingProject(row, workspaceId);
  const receipt = parseReplayReceipt(replayedWorkItemRow, replay, unavailable);
  if (receipt.key !== key || receipt.workspaceId !== workspaceId) unavailable();
  if (!workItemReplayRowMatches(receipt, row)) unavailable();
  // A row deleted again after the restore remains an intentional replay conflict,
  // while a wholly missing row is the ordinary missing-resource 404 above.
  if (receipt.deletedAt !== null) unavailableWorkItemRestoreReplay();
}

/**
 * Re-prove the create write's authority on a parked `POST /projects/{projectId}/work-items`
 * replay. The receipt is the full created row; the item is re-resolved by its stable `id`
 * because a later move may have changed both its project and key. Read reach is evaluated in
 * the item's CURRENT project (and an unreachable move is the same 404 as deletion), while
 * create and initial-field authority are evaluated in the ORIGINAL project named by the
 * receipt/path, exactly the project the fresh write was authorised against. A rekeyed ordinary
 * move is recognised through its persisted old-key alias rather than mistaken for receipt drift.
 */
export async function revalidateCreateWorkItemReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableWorkItemCreateReplay;
  const { projectId, workspaceId, userId } = replayCreateScope(c, unavailable);
  const body = await parseBody(c, createWorkItemBody, unavailable);
  const receipt = parseReplayReceipt(replayedWorkItemRow, replay, unavailable);
  if (receipt.projectId !== projectId || receipt.workspaceId !== workspaceId)
    unavailable();

  const row = await findWorkItemReplayRowById(receipt.id, workspaceId);
  if (!row || row.deletedAt !== null)
    throw new HTTPException(404, { message: "Work item not found" });
  const project = await findWorkItemProjectReplayState(
    row.projectId,
    workspaceId,
  );
  if (!project || project.archivedAt !== null || project.deletedAt !== null)
    throw new HTTPException(404, { message: "Work item not found" });

  const session = c.get("session") as {
    impersonatedBy?: string | null;
  } | null;
  const identity = await resolveRequestIdentity({
    userId,
    apiKey: c.get("apiKey"),
    impersonatedBy: session?.impersonatedBy,
  });
  if (!identity) throw new HTTPException(403, { message: "Forbidden" });

  // Read disclosure is decided where the item lives NOW. This deliberately runs before key
  // consistency: an ordinary move into a project the caller cannot reach is a 404, never a
  // receipt conflict that would disclose the move's existence.
  const currentAncestorProjectIds = await loadProjectAncestorIdsFor(
    c,
    db,
    identity,
    workspaceId,
    row.projectId,
  );
  const currentOwnerTeamId = await loadProjectOwnerTeamIdFor(
    db,
    identity,
    workspaceId,
    row.projectId,
  );
  const currentReadFacts = {
    projectId: row.projectId,
    workspaceId,
    organisationId: project.organisationId,
    ancestorProjectIds: currentAncestorProjectIds,
    ownerTeamId: currentOwnerTeamId,
    workItemId: row.id,
  };
  if (identity.side !== "staff" || !reaches(identity, currentReadFacts))
    throw new HTTPException(404, { message: "Work item not found" });
  if (
    !hasProjectReadCapability(
      identity,
      "work_item:read",
      "work_item",
      currentReadFacts,
    )
  )
    throw new HTTPException(403, { message: "Insufficient permissions" });

  if (
    row.key !== receipt.key &&
    !(await workItemKeyAliasExistsForReplay(receipt.key, row.id))
  )
    unavailable();

  // Create authority and initial-field authority belong to the project the write originally
  // targeted, even when the item has since moved. The path and receipt were bound to that
  // project above; a caller whose role was narrowed there must face the same 403 the write
  // would produce today.
  const originalAncestorProjectIds =
    row.projectId === projectId
      ? currentAncestorProjectIds
      : await loadProjectAncestorIdsFor(
          c,
          db,
          identity,
          workspaceId,
          projectId,
        );
  const originalTarget = {
    projectId,
    workItemProjectId: projectId,
    workspaceId,
    ancestorProjectIds: originalAncestorProjectIds,
  };
  if (!can(identity, "work_item:create", "project", originalTarget))
    throw new HTTPException(403, { message: "Insufficient permissions" });
  if (
    (body.startDate !== undefined ||
      body.dueDate !== undefined ||
      body.labelIds !== undefined ||
      body.requesterId !== undefined ||
      body.customerVisibility !== undefined) &&
    !can(identity, "work_item:update", "work_item", originalTarget)
  )
    throw new HTTPException(403, {
      message:
        "Initial dates, labels, requester and customer visibility require work item update permission",
    });
  if (
    body.priority !== undefined &&
    !can(identity, "work_item:set_priority", "work_item", originalTarget)
  )
    throw new HTTPException(403, {
      message: "Initial priority requires work item priority permission",
    });
  if (
    body.assigneeId !== undefined &&
    !can(identity, "work_item:assign", "work_item", originalTarget) &&
    !(
      identity.personId === body.assigneeId &&
      can(identity, "work_item:update", "work_item", originalTarget)
    )
  )
    throw new HTTPException(403, {
      message: "Insufficient assignment permissions",
    });
}

/**
 * Re-prove a parked `PATCH /work-items/{key}` replay: the receipt must bind to the same live
 * row, and a body that set `priority` re-faces the exact field-level gate the fresh PATCH
 * applies (`assertCallerHasCapability`, the same resolution, so the two cannot drift).
 */
export async function revalidateUpdateWorkItemReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableWorkItemUpdateReplay;
  const { key, workspaceId, userId } = replayScope(c, unavailable);
  const body = await parseBody(c, updateWorkItemBody, unavailable);
  const row = await findWorkItemReplayRow(key, workspaceId);
  if (!row || row.deletedAt !== null)
    throw new HTTPException(404, { message: "Work item not found" });
  await requireLiveContainingProject(row, workspaceId);
  if (body.priority !== undefined) {
    await assertCallerHasCapability(
      workspaceId,
      userId,
      "work_item:set_priority",
      capabilityCredential(c.get("apiKey")),
    );
  }
  const receipt = parseReplayReceipt(replayedWorkItemRow, replay, unavailable);
  if (
    receipt.id !== row.id ||
    receipt.key !== key ||
    receipt.workspaceId !== workspaceId
  )
    unavailable();
}
