import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppendAuditLogInput } from "../../audit/audit-writer";
import db from "../../database";
import {
  projectTable,
  stateTable,
  stateTemplateTable,
  workflowTable,
  workflowTransitionTable,
  workItemTypeTable,
  workspaceTable,
} from "../../database/schema";
import { appendAuditSavepoint } from "../../events/audit-savepoint";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../../instance/observability/audit-failure-notifier";
import { canLeaveDefaultState } from "../../work-item/creation-workflow";
import {
  archiveProjectStateRow,
  countPendingScheduledTransitionsToState,
  countWorkItemsInState,
  findArchivedProjectStateForTemplate,
  listWorkflowReachabilityInputs,
  lockActiveProjectStates,
  lockWorkspaceAndWorkflowsForShare,
  markProjectStateSetOverride,
  unarchiveProjectStateRow,
  updateProjectStatePosition,
} from "../state.repository";
import {
  moveStateToPosition,
  templateHasOutboundTransition,
} from "../state-guard";

type Executor = Pick<typeof db, "select" | "insert" | "update" | "execute">;
type AuditActor = Pick<
  AppendAuditLogInput,
  | "actorId"
  | "actorType"
  | "apiKeyId"
  | "impersonatorId"
  | "actorIp"
  | "userAgent"
  | "traceId"
>;

/** `from_state_template_id` of every transition in the ACTIVE version of every workflow a
 * work-item type of this workspace uses (WF-1/WF-2). */
async function activeTransitionFromTemplates(
  executor: Executor,
  workspaceId: string,
): Promise<Array<string | null>> {
  const rows = await executor
    .select({ from: workflowTransitionTable.fromStateTemplateId })
    .from(workflowTransitionTable)
    .innerJoin(
      workflowTable,
      eq(workflowTable.activeVersionId, workflowTransitionTable.versionId),
    )
    .where(
      and(
        eq(workflowTable.workspaceId, workspaceId),
        inArray(
          workflowTable.id,
          executor
            .select({ id: workItemTypeTable.workflowId })
            .from(workItemTypeTable)
            .where(
              and(
                eq(workItemTypeTable.workspaceId, workspaceId),
                isNotNull(workItemTypeTable.workflowId),
              ),
            ),
        ),
      ),
    );
  return rows.map((row) => row.from);
}

/** Workspace first, matching workspace-template writers; then serialize project edits. */
async function lockLiveProject(
  tx: Executor,
  projectId: string,
  workspaceId: string,
) {
  const [workspace] = await tx
    .select({ id: workspaceTable.id })
    .from(workspaceTable)
    .where(eq(workspaceTable.id, workspaceId))
    .for("share")
    .limit(1);
  if (!workspace)
    throw new HTTPException(404, { message: "Project not found" });
  const [project] = await tx
    .select({ id: projectTable.id, stateSetMode: projectTable.stateSetMode })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.deletedAt),
      ),
    )
    .for("update")
    .limit(1);
  if (!project) throw new HTTPException(404, { message: "Project not found" });
  return project;
}

/** The workspace's active state templates with whether this project already has an active
 * concrete state for each, and whether the workflows give it an outbound transition. */
export async function listProjectStateTemplates(
  projectId: string,
  workspaceId: string,
) {
  const [project] = await db
    .select({ id: projectTable.id })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.deletedAt),
      ),
    )
    .limit(1);
  if (!project) throw new HTTPException(404, { message: "Project not found" });

  const templates = await db
    .select({
      id: stateTemplateTable.id,
      name: stateTemplateTable.name,
      group: stateTemplateTable.group,
    })
    .from(stateTemplateTable)
    .where(
      and(
        eq(stateTemplateTable.workspaceId, workspaceId),
        isNull(stateTemplateTable.archivedAt),
      ),
    )
    .orderBy(asc(stateTemplateTable.name), asc(stateTemplateTable.id));
  const used = await db
    .select({ templateId: stateTable.stateTemplateId })
    .from(stateTable)
    .where(
      and(eq(stateTable.projectId, projectId), isNull(stateTable.archivedAt)),
    );
  const usedIds = new Set(used.map((row) => row.templateId));
  const fromTemplates = await activeTransitionFromTemplates(db, workspaceId);
  return templates.map((template) => ({
    ...template,
    group: template.group as
      | "backlog"
      | "unstarted"
      | "started"
      | "completed"
      | "cancelled",
    inUse: usedIds.has(template.id),
    hasOutboundTransition: templateHasOutboundTransition(
      template.id,
      fromTemplates,
    ),
  }));
}

/** Create a concrete state for a workspace template, appended last (PR-17, WF-2). */
export async function createProjectState(
  projectId: string,
  workspaceId: string,
  stateTemplateId: string,
  actor: AuditActor,
) {
  const result = await db.transaction(async (tx) => {
    const project = await lockLiveProject(tx, projectId, workspaceId);

    const [template] = await tx
      .select({ id: stateTemplateTable.id })
      .from(stateTemplateTable)
      .where(
        and(
          eq(stateTemplateTable.id, stateTemplateId),
          eq(stateTemplateTable.workspaceId, workspaceId),
          isNull(stateTemplateTable.archivedAt),
        ),
      )
      .limit(1);
    if (!template) {
      throw new HTTPException(422, { message: "state_template_not_found" });
    }

    const active = await tx
      .select({
        templateId: stateTable.stateTemplateId,
        position: stateTable.position,
      })
      .from(stateTable)
      .where(
        and(eq(stateTable.projectId, projectId), isNull(stateTable.archivedAt)),
      );
    if (active.some((row) => row.templateId === stateTemplateId)) {
      throw new HTTPException(409, {
        message: "project_state_already_exists_for_template",
      });
    }

    const fromTemplates = await activeTransitionFromTemplates(tx, workspaceId);
    if (!templateHasOutboundTransition(stateTemplateId, fromTemplates)) {
      throw new HTTPException(422, {
        message:
          "PR-17: no workflow used by this workspace's work item types has a transition out of that state template",
      });
    }

    const nextPosition =
      active.reduce((max, row) => Math.max(max, row.position), -1) + 1;
    const archivedPrior = await findArchivedProjectStateForTemplate(
      tx,
      projectId,
      stateTemplateId,
    );
    const created = archivedPrior
      ? await unarchiveProjectStateRow(
          tx,
          projectId,
          archivedPrior.id,
          nextPosition,
          active.length === 0,
        )
      : (
          await tx
            .insert(stateTable)
            .values({
              projectId,
              stateTemplateId,
              position: nextPosition,
              // A project's first state becomes its default (WI-4 needs exactly one).
              isDefault: active.length === 0,
            })
            .returning({ id: stateTable.id })
        )[0];
    if (!created) throw new Error("Failed to create project state");
    await tx
      .update(projectTable)
      .set({
        stateSetMode: "override",
        projectSettingsVersion: sql`${projectTable.projectSettingsVersion} + 1`,
      })
      .where(eq(projectTable.id, projectId));
    const auditFailed = await appendAuditSavepoint(tx, {
      ...actor,
      workspaceId,
      projectId,
      action: "project.states_updated",
      entityType: "project",
      entityId: projectId,
      after: {
        stateId: created.id,
        changedFields: [
          ...(project.stateSetMode === "override" ? [] : ["stateSetMode"]),
          ...(archivedPrior ? ["archivedAt"] : []),
          "position",
          ...(active.length ? [] : ["isDefault"]),
        ],
      },
    });
    return { created, auditFailed };
  });
  if (result.auditFailed)
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  return result.created;
}

/** Re-order and/or re-nominate the default among a project's active states (PR-17). */
export async function updateProjectState(
  projectId: string,
  workspaceId: string,
  stateId: string,
  change: { position?: number; isDefault?: true },
  actor: AuditActor,
) {
  const result = await db.transaction(async (tx) => {
    await lockLiveProject(tx, projectId, workspaceId);

    const active = await tx
      .select({
        id: stateTable.id,
        position: stateTable.position,
        isDefault: stateTable.isDefault,
      })
      .from(stateTable)
      .where(
        and(eq(stateTable.projectId, projectId), isNull(stateTable.archivedAt)),
      )
      .orderBy(asc(stateTable.position), asc(stateTable.id));
    const target = active.find((row) => row.id === stateId);
    if (!target) throw new HTTPException(404, { message: "State not found" });

    const changedFields: string[] = [];
    if (change.position !== undefined) {
      const order = moveStateToPosition(
        active.map((row) => row.id),
        stateId,
        change.position,
      );
      if (
        order?.some(
          (id, index) =>
            active[index]?.id !== id || active[index]?.position !== index,
        )
      ) {
        changedFields.push("position");
        for (const [index, id] of order.entries()) {
          await tx
            .update(stateTable)
            .set({ position: index })
            .where(
              and(eq(stateTable.id, id), eq(stateTable.projectId, projectId)),
            );
        }
      }
    }

    if (change.isDefault === true && !target.isDefault) {
      changedFields.push("isDefault");
      // The partial unique index `state_project_default_unique` allows one default: clear
      // the old one first, in the same transaction.
      await tx
        .update(stateTable)
        .set({ isDefault: false })
        .where(
          and(
            eq(stateTable.projectId, projectId),
            eq(stateTable.isDefault, true),
          ),
        );
      await tx
        .update(stateTable)
        .set({ isDefault: true })
        .where(
          and(eq(stateTable.id, stateId), eq(stateTable.projectId, projectId)),
        );
    }
    const auditFailed = changedFields.length
      ? await appendAuditSavepoint(tx, {
          ...actor,
          workspaceId,
          projectId,
          action: "project.states_updated",
          entityType: "project",
          entityId: projectId,
          after: { stateId, changedFields },
        })
      : false;
    return { auditFailed };
  });
  if (result.auditFailed)
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  return { id: stateId };
}

/** Archive (remove) one of a project's concrete states (PR-17, ADR 0011).
 * Refused (409) when the state is the last active state, the project default, or still
 * referenced by work items. */
export async function archiveProjectState(
  projectId: string,
  workspaceId: string,
  stateId: string,
  actor: AuditActor,
) {
  const result = await db.transaction(async (tx) => {
    await lockWorkspaceAndWorkflowsForShare(tx, workspaceId);
    const project = await lockLiveProject(tx, projectId, workspaceId);

    const active = await lockActiveProjectStates(tx, projectId);
    const target = active.find((row) => row.id === stateId);
    if (!target) throw new HTTPException(404, { message: "State not found" });

    if (active.length <= 1) {
      throw new HTTPException(409, { message: "project_state_last_active" });
    }
    if (target.isDefault) {
      throw new HTTPException(409, { message: "project_state_is_default" });
    }

    const itemCount = await countWorkItemsInState(tx, projectId, stateId);
    if (itemCount > 0) {
      throw new HTTPException(409, { message: "project_state_in_use" });
    }

    const pendingScheduled = await countPendingScheduledTransitionsToState(
      tx,
      projectId,
      stateId,
    );
    if (pendingScheduled > 0) {
      throw new HTTPException(409, {
        message: "project_state_scheduled_transition",
      });
    }

    const remaining = active.filter((row) => row.id !== stateId);
    const beforeTemplates = new Set(active.map((row) => row.templateId));
    const afterTemplates = new Set(remaining.map((row) => row.templateId));
    const templateByStateId = new Map(
      active.map((row) => [row.id, row.templateId] as const),
    );
    const reachability = await listWorkflowReachabilityInputs(
      tx,
      projectId,
      workspaceId,
    );
    const offerableEdges = (workflowId: string, isChange: boolean) => {
      const wfEdges = reachability.edgesByWorkflow.get(workflowId) ?? [];
      // Non-change items resolve changeRiskLevel to null, so a
      // change_risk_at_most guard fails closed at runtime just like a CAB gate.
      return isChange
        ? wfEdges
        : wfEdges.filter((edge) => !edge.requiresCab && !edge.riskGated);
    };
    const defaultRow = remaining.find((row) => row.isDefault);
    if (defaultRow) {
      for (const bound of reachability.boundWorkflowTypes) {
        const wfEdges = offerableEdges(bound.workflowId, bound.isChange);
        if (
          canLeaveDefaultState(
            defaultRow.templateId,
            beforeTemplates,
            reachability.liveTemplateIds,
            wfEdges,
          ) &&
          !canLeaveDefaultState(
            defaultRow.templateId,
            afterTemplates,
            reachability.liveTemplateIds,
            wfEdges,
          )
        ) {
          throw new HTTPException(409, {
            message: "project_state_workflow_required",
          });
        }
      }
    }
    for (const occupied of reachability.occupiedStateWorkflows) {
      const occupiedTemplateId = templateByStateId.get(occupied.stateId);
      if (!occupiedTemplateId) continue;
      const wfEdges = offerableEdges(occupied.workflowId, occupied.isChange);
      // Runtime transitions resolve concrete active states even if their workspace
      // template was later archived (only deleted templates are unusable).
      if (
        canLeaveDefaultState(
          occupiedTemplateId,
          beforeTemplates,
          reachability.nonDeletedTemplateIds,
          wfEdges,
        ) &&
        !canLeaveDefaultState(
          occupiedTemplateId,
          afterTemplates,
          reachability.nonDeletedTemplateIds,
          wfEdges,
        )
      ) {
        throw new HTTPException(409, {
          message: "project_state_workflow_required",
        });
      }
    }

    // Refuse removing a state targeted by a schedule_transition effect on any
    // published edge that remains usable in this project.
    for (const bound of reachability.boundWorkflowTypes) {
      const wfEdges = offerableEdges(bound.workflowId, bound.isChange);
      for (const edge of wfEdges) {
        const edgeUsable =
          (edge.fromStateTemplateId === null ||
            afterTemplates.has(edge.fromStateTemplateId)) &&
          afterTemplates.has(edge.toStateTemplateId) &&
          reachability.nonDeletedTemplateIds.has(edge.toStateTemplateId);
        if (!edgeUsable) continue;
        const targetsArchived = edge.scheduledTargetTemplateIds.includes(
          target.templateId,
        );
        if (targetsArchived) {
          throw new HTTPException(409, {
            message: "project_state_scheduled_transition",
          });
        }
      }
    }

    await archiveProjectStateRow(tx, projectId, stateId, new Date());
    for (const [index, row] of remaining.entries()) {
      if (row.position !== index) {
        await updateProjectStatePosition(tx, projectId, row.id, index);
      }
    }

    await markProjectStateSetOverride(tx, projectId);

    const auditFailed = await appendAuditSavepoint(tx, {
      ...actor,
      workspaceId,
      projectId,
      action: "project.states_updated",
      entityType: "project",
      entityId: projectId,
      after: {
        stateId,
        changedFields: [
          ...(project.stateSetMode === "override" ? [] : ["stateSetMode"]),
          "archivedAt",
        ],
      },
    });
    return { auditFailed };
  });
  if (result.auditFailed)
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  return { id: stateId };
}
