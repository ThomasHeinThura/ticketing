import { asStateTemplateId, type StateTemplateId } from "@taskdesk/domain";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppendAuditLogInput } from "../../audit/audit-writer";
import db from "../../database";
import type { Transaction } from "../../database/executor";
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
import {
  archiveProjectStateRow,
  countPendingScheduledTransitionsForStates,
  countWorkItemsInState,
  findArchivedProjectStateForTemplate,
  loadWorkflowCompatibilityFacts,
  lockActiveProjectStates,
  markProjectStateSetOverride,
  type ProjectCompatibilityFacts,
  unarchiveProjectStateRow,
  updateProjectStatePosition,
} from "../state.repository";
import {
  assertNoDeltaViolations,
  type CompatibilityAfterProjection,
  projectWorkflowDeltaViolations,
} from "../state-compatibility";
import {
  moveStateToPosition,
  templateHasOutboundTransition,
} from "../state-guard";
import listProjectStates from "./list-project-states";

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

/**
 * The strict-`WF-9` before/after check every project state edit runs (`#1462`):
 * `after` describes the project's concrete-state set as the edit would leave
 * it; only violations the edit *introduces* — a newly stranded state, a
 * stranded occupied/default reference, a broken creation path, or a newly
 * reachable `schedule_transition` edge whose target stays archived — refuse
 * the write, so legacy graphs keep accepting unrelated edits (owner decision
 * 2026-12-17). Stranded-workflow conflicts are reported before
 * schedule-target conflicts, matching the pre-#1462 check order.
 */
async function assertStateEditCompatible(
  tx: Transaction,
  workspaceId: string,
  projectId: string,
  projectAfter: (
    facts: ProjectCompatibilityFacts,
  ) => CompatibilityAfterProjection,
  options?: { ignoreBootstrapDeadEndTemplateId?: StateTemplateId },
) {
  const facts = await loadWorkflowCompatibilityFacts(tx, {
    workspaceId,
    projectIds: [projectId],
  });
  const projectFacts = facts.projects.get(projectId);
  if (!projectFacts) return;
  const bootstrapId = options?.ignoreBootstrapDeadEndTemplateId;
  const deltas = projectWorkflowDeltaViolations(
    facts,
    projectFacts,
    projectAfter(projectFacts),
  ).flatMap((delta) => {
    if (!bootstrapId) return [delta];
    const violations = delta.violations.filter(
      (violation) =>
        !(
          violation.kind === "dead_end" && violation.templateId === bootstrapId
        ),
    );
    return violations.length > 0 ? [{ ...delta, violations }] : [];
  });
  assertNoDeltaViolations(deltas, {
    workflowRequired: "project_state_workflow_required",
    scheduledTransition: "project_state_scheduled_transition",
  });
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

    const targetTemplateId = asStateTemplateId(stateTemplateId);
    // #1462: adding/restoring a state may re-enable a published edge whose
    // schedule_transition target stays archived, or strand the graph — refuse.
    // Bootstrapping the very first active state of an uninitialized project
    // cannot yet leave to a second active state until the next add, so only
    // allow that initial dead_end while still refusing archived timers.
    await assertStateEditCompatible(
      tx,
      workspaceId,
      projectId,
      (facts) => ({
        activeAdoptedTemplateIds: [
          ...active.map((row) => asStateTemplateId(row.templateId)),
          targetTemplateId,
        ],
        explicitArchivedConcreteTemplateIds:
          facts.explicitArchivedConcreteTemplateIds.filter(
            (id) => id !== targetTemplateId,
          ),
        defaultTemplateId:
          active.length === 0 ? targetTemplateId : facts.defaultTemplateId,
      }),
      active.length === 0
        ? { ignoreBootstrapDeadEndTemplateId: targetTemplateId }
        : undefined,
    );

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
    const states = await listProjectStates(
      projectId,
      workspaceId,
      undefined,
      tx,
    );
    return { created, auditFailed, states };
  });
  if (result.auditFailed)
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  return { ...result.created, states: result.states };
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
        templateId: stateTable.stateTemplateId,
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
      // #1462: the new default must still let items of every bound type be
      // created and leave it — only the default changes in the projection.
      await assertStateEditCompatible(tx, workspaceId, projectId, (facts) => ({
        activeAdoptedTemplateIds: facts.activeAdoptedTemplateIds,
        explicitArchivedConcreteTemplateIds:
          facts.explicitArchivedConcreteTemplateIds,
        defaultTemplateId: asStateTemplateId(target.templateId),
      }));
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
    const states = await listProjectStates(
      projectId,
      workspaceId,
      undefined,
      tx,
    );
    return { auditFailed, states };
  });
  if (result.auditFailed)
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  return { id: stateId, states: result.states };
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

    const pendingScheduled = await countPendingScheduledTransitionsForStates(
      tx,
      [stateId],
      projectId,
    );
    if (pendingScheduled > 0) {
      throw new HTTPException(409, {
        message: "project_state_scheduled_transition",
      });
    }

    const remaining = active.filter((row) => row.id !== stateId);
    // #1462 strict WF-9: refuse only violations this archive introduces —
    // newly stranded reachable/occupied states (the F1 reachable-empty-dead-end
    // case), a broken creation path, or a schedule_transition edge whose
    // archived target this removal creates.
    await assertStateEditCompatible(tx, workspaceId, projectId, (facts) => ({
      activeAdoptedTemplateIds: remaining.map((row) =>
        asStateTemplateId(row.templateId),
      ),
      explicitArchivedConcreteTemplateIds: [
        ...facts.explicitArchivedConcreteTemplateIds,
        asStateTemplateId(target.templateId),
      ],
      // The default can never be the archived row — refused above.
      defaultTemplateId: facts.defaultTemplateId,
    }));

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
    const states = await listProjectStates(
      projectId,
      workspaceId,
      undefined,
      tx,
    );
    return { auditFailed, states };
  });
  if (result.auditFailed)
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  return { id: stateId, states: result.states };
}
