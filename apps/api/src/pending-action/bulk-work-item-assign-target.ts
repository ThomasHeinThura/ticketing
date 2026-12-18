import {
  can,
  evaluatePolicy,
  type ResolvedIdentity,
  reaches,
  workspaceScopeFromRequest,
} from "@taskdesk/permissions";
import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../audit/audit-writer";
import db, { type schema } from "../database";
import { resolveIdentity } from "../permissions/resolve-identity";
import { policyRegistry } from "../policy-registry";
import {
  projectAncestryFor,
  projectOwnerTeamFor,
} from "../utils/project-ancestry";
import {
  type AssignWorkItemEffects,
  assignWorkItemInTransaction,
  publishAssignedWorkItem,
} from "../work-item/controllers/assign-work-item";
import {
  type BulkAssignTarget,
  findBulkAssignReadTargets,
  findBulkAssignTarget,
  findPersonUser,
  findRosteredPersonUser,
  findWorkspaceOrganisationId,
  hasActiveWorkspaceMembership,
  lockBulkAssignProjects,
} from "./bulk-work-item-assign.repository";
import {
  approveClickDeletion,
  type ClickDeletionApprovalInput,
} from "./click-deletion-executor";
import {
  failOnExecutorError,
  transientExecutionRefusal,
} from "./execution-failure";
import {
  type ActionRequiredAccessInput,
  type RequiredAccessDecision,
  resolvePendingActionCredentialIdentity,
} from "./required-access";
import {
  type CreatePendingActionInput,
  createPendingAction,
  type PendingActionTransaction,
} from "./service";

export const BULK_WORK_ITEM_ASSIGN_ROUTE = "POST /api/work-items/bulk" as const;
export const BULK_WORK_ITEM_ASSIGN_TARGET = "work_item_bulk_assign" as const;

export type BulkAssignResult = {
  succeeded: string[];
  failed: Array<{ id: string; reason: string }>;
};

class NoEligibleBulkAssignTargets extends Error {
  constructor(readonly failed: BulkAssignResult["failed"]) {
    super("No eligible bulk assign targets");
  }
}

function ordinaryObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The flat route's own policy (`work_item:read` at workspace scope, `scopeSource:
 * "request"`) plus reach -- the batch-level gate the direct route also applies before
 * per-item checks. Per-item `work_item:assign` is verified per target below, exactly as
 * `workItemBulkAuthoriser` decides it for the direct path.
 */
export function batchAssignRouteAccess(
  identity: ResolvedIdentity,
  workspaceId: string,
): RequiredAccessDecision {
  const route = policyRegistry.get(BULK_WORK_ITEM_ASSIGN_ROUTE);
  if (
    route?.kind !== "capability" ||
    !("capability" in route.policy) ||
    route.policy.capability !== "work_item:read" ||
    route.policy.scope !== "workspace" ||
    route.policy.scopeSource !== "request" ||
    route.policy.reach !== "required"
  )
    return { allowed: false, failure: "unsupported", status: 403 };
  const inReach =
    identity.reach.kind === "all" ||
    (identity.reach.kind !== "organisation" &&
      ((identity.reach.kind === "membership_with_workspaces" &&
        identity.reach.workspaceIds.includes(workspaceId)) ||
        identity.memberships.some(
          (m) => m.scope === "workspace" && m.scopeId === workspaceId,
        )));
  const decision = evaluatePolicy(route.policy, {
    identity,
    target: { workspaceId },
    scope: workspaceScopeFromRequest({ workspaceId }),
    inReach,
  });
  if (!decision.allowed)
    return {
      allowed: false,
      failure: decision.status === 404 ? "reach" : "capability",
      status: decision.status,
    };
  return { allowed: true };
}

/**
 * The same two questions `workItemBulkAuthoriser` answers per item on the direct path --
 * project reach, then `work_item:assign` at the item's own project authority -- evaluated
 * against the persisted credential's resolved identity (whose API-key ceiling is already
 * intersected by `resolvePendingActionCredentialIdentity`).
 */
async function workItemAssignAccess(
  executor: typeof db | PendingActionTransaction,
  identity: ResolvedIdentity,
  target: BulkAssignTarget,
): Promise<RequiredAccessDecision> {
  const ancestorProjectIds = await projectAncestryFor(
    executor,
    identity,
    target.workspaceId,
    target.projectId,
  );
  const ownerTeamId = await projectOwnerTeamFor(
    executor,
    identity,
    target.workspaceId,
    target.projectId,
  );
  if (
    !reaches(identity, {
      projectId: target.projectId,
      workspaceId: target.workspaceId,
      organisationId: target.projectOrganisationId,
      ancestorProjectIds,
      ownerTeamId,
    })
  )
    return { allowed: false, failure: "reach", status: 404 };
  return can(identity, "work_item:assign", "work_item", {
    workItemId: target.id,
    workItemProjectId: target.projectId,
    workspaceId: target.workspaceId,
    ancestorProjectIds,
  })
    ? { allowed: true }
    : { allowed: false, failure: "capability", status: 403 };
}

/** The requested assign parameters and target fingerprint frozen per key at request time;
 * read back verbatim at approval so the conditional write still guards assignee drift
 * (AS-3's expected-holder contract survives the approval delay) and PA-6's stale-target
 * rule can refuse an item edited between request and approval. */
function readBulkAssignVersion(stored: unknown):
  | {
      projectId: string;
      organisationId: string | null;
      version: number;
      assigneeId: string;
      expectedAssigneeId: string | null;
    }
  | undefined {
  const record = ordinaryObject(stored);
  if (
    !record ||
    typeof record.projectId !== "string" ||
    !(
      record.organisationId === null ||
      typeof record.organisationId === "string"
    ) ||
    typeof record.version !== "number" ||
    !Number.isSafeInteger(record.version) ||
    typeof record.assigneeId !== "string" ||
    !(
      record.expectedAssigneeId === null ||
      typeof record.expectedAssigneeId === "string"
    )
  )
    return undefined;
  return record as {
    projectId: string;
    organisationId: string | null;
    version: number;
    assigneeId: string;
    expectedAssigneeId: string | null;
  };
}

export async function resolveBulkWorkItemAssignRequestScope(
  tx: PendingActionTransaction,
  input: CreatePendingActionInput,
) {
  if (
    !input.workspaceId ||
    input.projectId != null ||
    // MC-7: the pending-action path exists only above the direct route's 50-item cap.
    input.targetIds.length <= 50 ||
    input.targetIds.length > 500 ||
    new Set(input.targetIds).size !== input.targetIds.length ||
    !input.bulkAssign ||
    typeof input.bulkAssign.assigneeId !== "string" ||
    input.bulkAssign.assigneeId.length === 0
  )
    throw new HTTPException(400, { message: "Invalid bulk assign targets" });
  if (input.credentialType !== "api_key" || input.origin !== "mcp")
    throw new HTTPException(403, {
      message: "pending_action_credential_unsupported",
    });
  const identity = await resolvePendingActionCredentialIdentity(tx, {
    requestedByPersonId: input.requesterPersonId,
    credentialType: input.credentialType,
    credentialId: input.credentialId,
  });
  if (!("authority" in identity))
    throw new HTTPException(403, { message: "Forbidden" });
  const access = batchAssignRouteAccess(identity, input.workspaceId);
  if (!access.allowed)
    throw new HTTPException(access.status === 404 ? 404 : 403, {
      message: "Forbidden",
    });
  const workspaceOrganisationId = await findWorkspaceOrganisationId(
    tx,
    input.workspaceId,
  );
  const actor = await findPersonUser(tx, input.requesterPersonId);
  if (
    !workspaceOrganisationId ||
    !actor ||
    (input.actorId !== actor.userId &&
      !(
        input.actorType === "person" &&
        input.actorId === input.requesterPersonId
      ))
  )
    throw new HTTPException(403, { message: "Forbidden" });
  if (
    input.organisationId !== undefined &&
    input.organisationId !== workspaceOrganisationId
  )
    throw new HTTPException(404, { message: "Work item not found" });

  const bulkAssign = input.bulkAssign;

  const targets: BulkAssignTarget[] = [];
  const failed: BulkAssignResult["failed"] = [];
  for (const key of [...input.targetIds].sort()) {
    const target = await findBulkAssignTarget(tx, input.workspaceId, key);
    const permission = target
      ? await workItemAssignAccess(tx, identity, target)
      : undefined;
    if (!target || !permission?.allowed)
      failed.push({
        id: key,
        reason:
          permission?.failure === "capability"
            ? "Insufficient permissions"
            : "Work item not found",
      });
    else targets.push(target);
  }
  if (!targets.length) throw new NoEligibleBulkAssignTargets(failed);
  // The summary names the assignee only when that person belongs to at least one
  // eligible target project's roster (including ancestors) -- anyone off-roster resolves
  // to no name rather than leaking into the stored summary (and every later read of it).
  const assignee = await findRosteredPersonUser(
    tx,
    bulkAssign.assigneeId,
    input.workspaceId,
    targets.map((t) => t.projectId),
  );
  const projects = new Map<
    string,
    { id: string; name: string; count: number }
  >();
  for (const target of targets) {
    const project = projects.get(target.projectId) ?? {
      id: target.projectId,
      name: target.projectName,
      count: 0,
    };
    project.count++;
    projects.set(project.id, project);
  }
  const executionTargetIds = targets.map((t) => t.key);
  return {
    workspaceId: input.workspaceId,
    projectId: null,
    organisationId: workspaceOrganisationId,
    actorName: actor.name,
    executionTargetIds,
    summary: {
      operation: "assign",
      selectedCount: input.targetIds.length,
      affectedCount: targets.length,
      assignee: {
        personId: bulkAssign.assigneeId,
        name: assignee?.name ?? null,
      },
      selection: { kind: "keys", keys: executionTargetIds },
      projects: [...projects.values()],
      representativeTargets: targets.slice(0, 10).map((t) => ({
        key: t.key,
        title: t.title,
        projectName: t.projectName,
      })),
      failed,
      requesterName: actor.name,
    },
    targetVersions: Object.fromEntries(
      targets.map((t) => [
        t.key,
        {
          projectId: t.projectId,
          organisationId: t.projectOrganisationId,
          version: t.version,
          assigneeId: bulkAssign.assigneeId,
          expectedAssigneeId:
            bulkAssign.expectedCurrentAssigneeIds?.[t.key] ?? null,
        },
      ]),
    ),
  };
}

export async function requestBulkWorkItemAssign(
  input: CreatePendingActionInput,
) {
  try {
    return { kind: "pending" as const, data: await createPendingAction(input) };
  } catch (error) {
    if (!(error instanceof NoEligibleBulkAssignTargets)) throw error;
    await appendAuditLog(db, {
      actorId: input.actorId,
      actorType: input.actorType,
      workspaceId: input.workspaceId ?? null,
      action: "bulk.performed",
      entityType: "workspace",
      entityId: input.workspaceId ?? "",
      before: null,
      after: {
        operation: "assign",
        requested: input.targetIds.length,
        succeeded: 0,
        failed: error.failed.length,
      },
    });
    return {
      kind: "empty" as const,
      data: {
        succeeded: [],
        failed: error.failed,
      } satisfies BulkAssignResult,
    };
  }
}

export async function evaluateBulkWorkItemAssignAccess(
  tx: PendingActionTransaction,
  input: ActionRequiredAccessInput,
  identity: ResolvedIdentity,
  readOnly = false,
): Promise<RequiredAccessDecision> {
  if (
    input.action !== "mcp_destructive" ||
    input.targetType !== BULK_WORK_ITEM_ASSIGN_TARGET ||
    input.routeKey !== BULK_WORK_ITEM_ASSIGN_ROUTE ||
    input.confirmationRequired !== "click" ||
    !input.workspaceId ||
    input.projectId !== null ||
    // row.targetIds stores only the request-time eligible keys (the >50 cap is on the
    // request itself, enforced in resolveBulkWorkItemAssignRequestScope).
    !input.targetIds.length
  )
    return { allowed: false, failure: "unsupported", status: 403 };
  const routeAccess = batchAssignRouteAccess(identity, input.workspaceId);
  if (!routeAccess.allowed) return routeAccess;
  if (
    identity.reach.kind !== "all" &&
    !(await hasActiveWorkspaceMembership(
      tx,
      identity.userId,
      input.workspaceId,
    ))
  )
    return { allowed: false, failure: "reach", status: 404 };
  const workspaceOrganisationId = await findWorkspaceOrganisationId(
    tx,
    input.workspaceId,
  );
  if (
    !workspaceOrganisationId ||
    workspaceOrganisationId !== input.organisationId
  )
    return { allowed: false, failure: "target_scope", status: 409 };
  const versions = ordinaryObject(input.targetVersions);
  if (!versions || Object.keys(versions).length !== input.targetIds.length)
    return { allowed: false, failure: "target_version", status: 409 };
  const sortedKeys = [...input.targetIds].sort();
  const storedByKey = new Map<
    string,
    NonNullable<ReturnType<typeof readBulkAssignVersion>>
  >();
  for (const key of sortedKeys) {
    const stored = readBulkAssignVersion(versions[key]);
    if (!stored)
      return { allowed: false, failure: "target_version", status: 409 };
    storedByKey.set(key, stored);
  }
  if (!readOnly) {
    await lockBulkAssignProjects(
      tx,
      input.workspaceId,
      [...storedByKey.values()].map((s) => s.projectId),
    );
  }
  for (const key of sortedKeys) {
    const stored = storedByKey.get(key);
    if (!stored)
      return { allowed: false, failure: "target_version", status: 409 };
    const target = await findBulkAssignTarget(tx, input.workspaceId, key, {
      lock: !readOnly,
    });
    if (
      !target ||
      stored.projectId !== target.projectId ||
      stored.organisationId !== target.projectOrganisationId
    )
      return { allowed: false, failure: "target_scope", status: 409 };
    const permission = await workItemAssignAccess(tx, identity, target);
    if (!permission.allowed) return permission;
    // PA-6 step 3: a work item edited since the request fails closed -- the approval
    // is invalidated `version_changed` and the caller sees `409 pending_action_target_changed`.
    if (stored.version !== target.version)
      return { allowed: false, failure: "target_version", status: 409 };
  }
  return { allowed: true };
}

/**
 * Read-path reach guard for the pending-action GET/list projections: the stored summary
 * carries each target's title and the assignee name, so it is returned only while the
 * viewer is still the requester AND still reaches and may read every stored target.
 * Any failure answers `undefined` -- the caller redacts the summary and drops target ids.
 */
export async function bulkWorkItemAssignReadSummary(
  row: typeof schema.pendingActionTable.$inferSelect,
  executor: typeof db | PendingActionTransaction,
  viewer?: ResolvedIdentity,
): Promise<Record<string, unknown> | undefined> {
  const person = await findPersonUser(executor, row.requestedByPersonId);
  const identity =
    viewer ??
    (person?.userId
      ? await resolveIdentity(
          { userId: person.userId, credential: "session" },
          executor,
        )
      : null);
  if (
    !identity ||
    identity.personId !== row.requestedByPersonId ||
    !row.workspaceId ||
    !row.targetIds.length
  )
    return undefined;
  // Require active workspace membership (matching `requireWorkItemReach`) as well as
  // workspace-level route access so a stale project role after workspace removal cannot read.
  const hasWorkspaceMembership =
    identity.reach.kind === "all" ||
    (identity.memberships.some(
      (m) => m.scope === "workspace" && m.scopeId === row.workspaceId,
    ) &&
      (await hasActiveWorkspaceMembership(
        executor,
        identity.userId,
        row.workspaceId,
      )));
  if (
    !hasWorkspaceMembership ||
    !batchAssignRouteAccess(identity, row.workspaceId).allowed
  )
    return undefined;
  const targets = await findBulkAssignReadTargets(executor, row.targetIds);
  if (targets.length !== row.targetIds.length) return undefined;
  for (const t of targets) {
    if (t.workspaceId !== row.workspaceId) return undefined;
    const ancestorProjectIds = await projectAncestryFor(
      executor,
      identity,
      t.workspaceId,
      t.projectId,
    );
    const ownerTeamId = await projectOwnerTeamFor(
      executor,
      identity,
      t.workspaceId,
      t.projectId,
    );
    if (
      !reaches(identity, { ...t, ancestorProjectIds, ownerTeamId }) ||
      !can(identity, "work_item:read", "work_item", {
        workItemId: t.id,
        workItemProjectId: t.projectId,
        workspaceId: t.workspaceId,
        ancestorProjectIds,
      })
    )
      return undefined;
  }
  const summary = ordinaryObject(row.payloadSummary);
  if (!summary) return undefined;
  // Excluded items with existence-revealing reasons (e.g. "Insufficient permissions") must
  // also remain reachable, otherwise losing reach to an excluded item's project would still
  // distinguish it from "Work item not found".
  const resultObj = ordinaryObject(summary.result);
  const failedEntries = [
    ...(Array.isArray(summary.failed) ? summary.failed : []),
    ...(Array.isArray(resultObj?.failed) ? resultObj.failed : []),
  ].filter(
    (entry): entry is { id: string; reason: string } =>
      !!entry &&
      typeof entry === "object" &&
      typeof (entry as Record<string, unknown>).id === "string" &&
      typeof (entry as Record<string, unknown>).reason === "string" &&
      (entry as Record<string, unknown>).reason !== "Work item not found",
  );
  const nonNotFoundFailedKeys = [...new Set(failedEntries.map((f) => f.id))];
  if (nonNotFoundFailedKeys.length > 0) {
    const failedTargets = await findBulkAssignReadTargets(
      executor,
      nonNotFoundFailedKeys,
    );
    if (failedTargets.length !== nonNotFoundFailedKeys.length) return undefined;
    for (const t of failedTargets) {
      if (t.workspaceId !== row.workspaceId) return undefined;
      const ancestorProjectIds = await projectAncestryFor(
        executor,
        identity,
        t.workspaceId,
        t.projectId,
      );
      const ownerTeamId = await projectOwnerTeamFor(
        executor,
        identity,
        t.workspaceId,
        t.projectId,
      );
      if (!reaches(identity, { ...t, ancestorProjectIds, ownerTeamId }))
        return undefined;
    }
  }
  const assignee = ordinaryObject(summary.assignee);
  if (assignee && typeof assignee.personId === "string") {
    const liveAssignee = row.workspaceId
      ? await findRosteredPersonUser(
          executor,
          assignee.personId,
          row.workspaceId,
          targets.map((t) => t.projectId),
        )
      : undefined;
    return {
      ...summary,
      assignee: {
        ...assignee,
        name: liveAssignee?.name ?? null,
      },
    };
  }
  return summary;
}

export async function approveBulkWorkItemAssign(
  input: ClickDeletionApprovalInput,
) {
  const approved = await approveClickDeletion<{
    result: BulkAssignResult;
    effects: AssignWorkItemEffects[];
  }>(input, {
    action: "mcp_destructive",
    targetType: BULK_WORK_ITEM_ASSIGN_TARGET,
    routeKey: BULK_WORK_ITEM_ASSIGN_ROUTE,
    confirmation: ["click"],
    execute: failOnExecutorError(async (tx, row) => {
      const summary = ordinaryObject(row.payloadSummary);
      const initialFailures = Array.isArray(summary?.failed)
        ? summary.failed.filter(
            (f): f is { id: string; reason: string } =>
              !!f &&
              typeof f === "object" &&
              typeof f.id === "string" &&
              typeof f.reason === "string",
          )
        : [];
      const result: BulkAssignResult = {
        succeeded: [],
        failed: [...initialFailures],
      };
      const effects: AssignWorkItemEffects[] = [];
      const versions = ordinaryObject(row.targetVersions) ?? {};
      for (const key of row.targetIds) {
        const stored = readBulkAssignVersion(versions[key]);
        if (!stored) {
          result.failed.push({ id: key, reason: "failed" });
          continue;
        }
        const { assigneeId, expectedAssigneeId, version } = stored;
        try {
          const outcome = await tx.transaction((itemTx) =>
            assignWorkItemInTransaction(
              itemTx,
              key,
              row.workspaceId ?? "",
              input.userId,
              "person",
              input.requesterPersonId,
              {
                assigneeId,
                expectedCurrentAssigneeId: expectedAssigneeId,
                expectedVersion: version,
                auditOrigin: "mcp",
              },
            ),
          );
          result.succeeded.push(key);
          if (outcome.effects) effects.push(outcome.effects);
        } catch (error) {
          if (transientExecutionRefusal(error)) throw error;
          result.failed.push({ id: key, reason: "failed" });
        }
      }
      await appendAuditLog(tx, {
        actorId: input.userId,
        actorType: "person",
        workspaceId: row.workspaceId,
        action: "bulk.performed",
        entityType: "workspace",
        entityId: row.workspaceId ?? "",
        before: null,
        after: {
          operation: "assign",
          requested: row.targetIds.length + initialFailures.length,
          succeeded: result.succeeded.length,
          failed: result.failed.length,
        },
      });
      return { result, effects };
    }),
    summaryResult: (value) => value.result,
    afterCommit: async (value) => {
      for (const effects of value.effects)
        await publishAssignedWorkItem(effects);
    },
  });
  const isRedacted =
    approved.summary !== null &&
    typeof approved.summary === "object" &&
    !Array.isArray(approved.summary) &&
    approved.summary.redacted === true;
  return {
    ...approved,
    ...(isRedacted ? {} : { result: approved.executionResult?.result }),
  };
}
