import { and, desc, eq, inArray } from "drizzle-orm";
import db from "../database";
import {
  activityTable,
  membershipTable,
  projectTable,
  stateTable,
  workflowTransitionTable,
  workItemKeyAliasTable,
  workItemTable,
} from "../database/schema";

export type WorkItemReplayRow = typeof workItemTable.$inferSelect;

/** Read the current row exactly as the original write returned it, including archived/deleted state for replay-specific validation. */
export async function findWorkItemReplayRow(
  key: string,
  workspaceId: string,
): Promise<WorkItemReplayRow | null> {
  const [row] = await db
    .select()
    .from(workItemTable)
    .where(
      and(
        eq(workItemTable.key, key),
        eq(workItemTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Read the current row by its stable id, for a create replay whose key and project may both
 * have changed in a later move. */
export async function findWorkItemReplayRowById(
  id: string,
  workspaceId: string,
): Promise<WorkItemReplayRow | null> {
  const [row] = await db
    .select()
    .from(workItemTable)
    .where(
      and(eq(workItemTable.id, id), eq(workItemTable.workspaceId, workspaceId)),
    )
    .limit(1);
  return row ?? null;
}

/** Whether `oldKey` is a persisted move alias of the stable work-item id. */
export async function workItemKeyAliasExistsForReplay(
  oldKey: string,
  workItemId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ workItemId: workItemKeyAliasTable.workItemId })
    .from(workItemKeyAliasTable)
    .where(
      and(
        eq(workItemKeyAliasTable.oldKey, oldKey),
        eq(workItemKeyAliasTable.workItemId, workItemId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Read a proposed parent only when it is still an active row in the same workspace. */
export async function findLiveWorkItemReplayRow(
  key: string,
  workspaceId: string,
): Promise<WorkItemReplayRow | null> {
  const row = await findWorkItemReplayRow(key, workspaceId);
  if (!row || row.archivedAt !== null || row.deletedAt !== null) return null;
  return row;
}

/** Resolve the workflow template backing a project state row. */
export async function findStateTemplateIdForReplay(
  stateId: string,
): Promise<{ stateTemplateId: string } | null> {
  const [row] = await db
    .select({ stateTemplateId: stateTable.stateTemplateId })
    .from(stateTable)
    .where(eq(stateTable.id, stateId))
    .limit(1);
  return row ?? null;
}

export type WorkItemProjectReplayState = {
  archivedAt: Date | null;
  deletedAt: Date | null;
  organisationId: string | null;
};

/** Containing-project freeze state for replay's live-resource checks. */
export async function findWorkItemProjectReplayState(
  projectId: string,
  workspaceId: string,
): Promise<WorkItemProjectReplayState | null> {
  const [row] = await db
    .select({
      archivedAt: projectTable.archivedAt,
      deletedAt: projectTable.deletedAt,
      organisationId: projectTable.organisationId,
    })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export type WorkItemTransitionReplayEvidence = {
  transitionId: string | null;
  workflowVersionId: string | null;
  newStateId: string | null;
  edgeRoleId: string | null;
  edgeToStateTemplateId: string | null;
};

/** The newest persisted transition activity and the role restriction of the edge it records. */
export async function findLatestTransitionReplayEvidence(
  workItemId: string,
): Promise<WorkItemTransitionReplayEvidence | null> {
  const [activity] = await db
    .select({
      payload: activityTable.payload,
      workflowVersionId: activityTable.workflowVersionId,
      newValue: activityTable.newValue,
    })
    .from(activityTable)
    .where(
      and(
        eq(activityTable.workItemId, workItemId),
        eq(activityTable.verb, "transitioned"),
      ),
    )
    .orderBy(desc(activityTable.seq))
    .limit(1);
  if (!activity) return null;
  const payload =
    activity.payload &&
    typeof activity.payload === "object" &&
    !Array.isArray(activity.payload)
      ? (activity.payload as Record<string, unknown>)
      : {};
  const transitionId =
    typeof payload.transitionId === "string" ? payload.transitionId : null;
  const newStateId =
    typeof activity.newValue === "string" ? activity.newValue : null;
  let edgeRoleId: string | null = null;
  let edgeToStateTemplateId: string | null = null;
  if (transitionId !== null && activity.workflowVersionId !== null) {
    const [edge] = await db
      .select({
        roleId: workflowTransitionTable.roleId,
        toStateTemplateId: workflowTransitionTable.toStateTemplateId,
      })
      .from(workflowTransitionTable)
      .where(
        and(
          eq(workflowTransitionTable.id, transitionId),
          eq(workflowTransitionTable.versionId, activity.workflowVersionId),
        ),
      )
      .limit(1);
    edgeRoleId = edge?.roleId ?? null;
    edgeToStateTemplateId = edge?.toStateTemplateId ?? null;
  }
  return {
    transitionId,
    workflowVersionId: activity.workflowVersionId,
    newStateId,
    edgeRoleId,
    edgeToStateTemplateId,
  };
}

/** Live project/workspace role ids used by workflow-edge legality. */
export async function listWorkItemActorRoleIdsForReplay(
  personId: string,
  workspaceId: string,
  projectId: string,
): Promise<string[]> {
  const rows = await db
    .select({ roleId: membershipTable.roleId })
    .from(membershipTable)
    .where(
      and(
        eq(membershipTable.personId, personId),
        inArray(membershipTable.scopeId, [projectId, workspaceId]),
      ),
    );
  return [...new Set(rows.map((row) => row.roleId))];
}
