import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type db from "../database";
import {
  projectTable,
  scheduledTransitionTable,
  stateTable,
  stateTemplateTable,
  workflowTable,
  workflowTransitionTable,
  workflowVersionTable,
  workItemTable,
  workItemTypeTable,
  workspaceTable,
} from "../database/schema";

type Executor = Pick<
  typeof db,
  "select" | "selectDistinct" | "insert" | "update" | "execute"
>;

export async function findArchivedProjectStateForTemplate(
  tx: Executor,
  projectId: string,
  stateTemplateId: string,
) {
  const [row] = await tx
    .select({ id: stateTable.id })
    .from(stateTable)
    .where(
      and(
        eq(stateTable.projectId, projectId),
        eq(stateTable.stateTemplateId, stateTemplateId),
        isNotNull(stateTable.archivedAt),
      ),
    )
    .orderBy(asc(stateTable.createdAt), asc(stateTable.id))
    .limit(1);
  return row ?? null;
}

export async function unarchiveProjectStateRow(
  tx: Executor,
  projectId: string,
  stateId: string,
  position: number,
  isDefault: boolean,
) {
  const [row] = await tx
    .update(stateTable)
    .set({ archivedAt: null, position, isDefault })
    .where(and(eq(stateTable.id, stateId), eq(stateTable.projectId, projectId)))
    .returning({ id: stateTable.id });
  return row ?? null;
}

export async function lockActiveProjectStates(tx: Executor, projectId: string) {
  return tx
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
    .orderBy(asc(stateTable.position), asc(stateTable.id))
    .for("update");
}

export async function countWorkItemsInState(
  tx: Executor,
  projectId: string,
  stateId: string,
) {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(workItemTable)
    .where(
      and(
        eq(workItemTable.projectId, projectId),
        eq(workItemTable.stateId, stateId),
      ),
    );
  return row?.count ?? 0;
}

export async function countPendingScheduledTransitionsToState(
  tx: Executor,
  projectId: string,
  stateId: string,
) {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(scheduledTransitionTable)
    .where(
      and(
        eq(scheduledTransitionTable.projectId, projectId),
        eq(scheduledTransitionTable.toStateId, stateId),
        eq(scheduledTransitionTable.state, "pending"),
      ),
    );
  return row?.count ?? 0;
}

export async function lockWorkspaceAndWorkflowsForShare(
  tx: Executor,
  workspaceId: string,
) {
  // Lock workspace FOR SHARE, then workspace workflows FOR SHARE in id order,
  // BEFORE locking project FOR UPDATE. Matches publishWorkflowVersion and
  // workspace state-template deletion lock order (workspace -> workflow -> project).
  await tx
    .select({ id: workspaceTable.id })
    .from(workspaceTable)
    .where(eq(workspaceTable.id, workspaceId))
    .for("share")
    .limit(1);
  await tx
    .select({ id: workflowTable.id })
    .from(workflowTable)
    .where(eq(workflowTable.workspaceId, workspaceId))
    .orderBy(asc(workflowTable.id))
    .for("share");
}

export async function listWorkflowReachabilityInputs(
  tx: Executor,
  projectId: string,
  workspaceId: string,
) {
  const [nonDeletedTemplates, publishedEdges, boundTypes, occupiedItems] =
    await Promise.all([
      tx
        .select({
          id: stateTemplateTable.id,
          archivedAt: stateTemplateTable.archivedAt,
        })
        .from(stateTemplateTable)
        .where(
          and(
            eq(stateTemplateTable.workspaceId, workspaceId),
            isNull(stateTemplateTable.deletedAt),
          ),
        ),
      tx
        .select({
          workflowId: workflowTable.id,
          fromStateTemplateId: workflowTransitionTable.fromStateTemplateId,
          toStateTemplateId: workflowTransitionTable.toStateTemplateId,
          requiresCab: workflowTransitionTable.requiresCab,
          guards: workflowTransitionTable.guards,
          effects: workflowTransitionTable.effects,
        })
        .from(workflowTable)
        .innerJoin(
          workflowVersionTable,
          and(
            eq(workflowVersionTable.id, workflowTable.activeVersionId),
            eq(workflowVersionTable.workflowId, workflowTable.id),
            isNotNull(workflowVersionTable.publishedAt),
          ),
        )
        .innerJoin(
          workflowTransitionTable,
          eq(workflowTransitionTable.versionId, workflowVersionTable.id),
        )
        .where(eq(workflowTable.workspaceId, workspaceId)),
      tx
        .select({
          typeId: workItemTypeTable.id,
          workflowId: workItemTypeTable.workflowId,
          isChange: workItemTypeTable.isChange,
        })
        .from(workItemTypeTable)
        .where(
          and(
            eq(workItemTypeTable.workspaceId, workspaceId),
            isNotNull(workItemTypeTable.workflowId),
          ),
        ),
      tx
        .selectDistinct({
          stateId: workItemTable.stateId,
          typeId: workItemTable.typeId,
        })
        .from(workItemTable)
        .where(
          and(
            eq(workItemTable.projectId, projectId),
            isNull(workItemTable.deletedAt),
            isNull(workItemTable.archivedAt),
          ),
        ),
    ]);

  const edgesByWorkflow = new Map<
    string,
    Array<{
      fromStateTemplateId: string | null;
      toStateTemplateId: string;
      requiresCab: boolean;
      riskGated: boolean;
      scheduledTargetTemplateIds: string[];
    }>
  >();
  for (const edge of publishedEdges) {
    const scheduledTargetTemplateIds: string[] = [];
    if (Array.isArray(edge.effects)) {
      for (const effect of edge.effects) {
        if (
          effect &&
          typeof effect === "object" &&
          (effect as { kind?: unknown }).kind === "schedule_transition" &&
          typeof (effect as { toStateTemplateId?: unknown })
            .toStateTemplateId === "string"
        ) {
          scheduledTargetTemplateIds.push(
            (effect as { toStateTemplateId: string }).toStateTemplateId,
          );
        }
      }
    }
    let riskGated = false;
    if (Array.isArray(edge.guards)) {
      for (const guard of edge.guards) {
        if (
          guard &&
          typeof guard === "object" &&
          (guard as { type?: unknown }).type === "change_risk_at_most"
        ) {
          riskGated = true;
          break;
        }
      }
    }
    const list = edgesByWorkflow.get(edge.workflowId) ?? [];
    list.push({
      fromStateTemplateId: edge.fromStateTemplateId,
      toStateTemplateId: edge.toStateTemplateId,
      requiresCab: Boolean(edge.requiresCab),
      riskGated,
      scheduledTargetTemplateIds,
    });
    edgesByWorkflow.set(edge.workflowId, list);
  }

  const workflowByType = new Map<
    string,
    { workflowId: string; isChange: boolean }
  >();
  const boundWorkflowTypes = new Map<
    string,
    { workflowId: string; isChange: boolean }
  >();
  for (const row of boundTypes) {
    if (row.workflowId) {
      const binding = {
        workflowId: row.workflowId,
        isChange: Boolean(row.isChange),
      };
      workflowByType.set(row.typeId, binding);
      boundWorkflowTypes.set(`${row.workflowId}:${binding.isChange}`, binding);
    }
  }

  return {
    liveTemplateIds: new Set(
      nonDeletedTemplates
        .filter((row) => row.archivedAt === null)
        .map((row) => row.id),
    ),
    nonDeletedTemplateIds: new Set(nonDeletedTemplates.map((row) => row.id)),
    edgesByWorkflow,
    boundWorkflowTypes: [...boundWorkflowTypes.values()],
    occupiedStateWorkflows: occupiedItems
      .map((item) => {
        const binding = workflowByType.get(item.typeId);
        return binding
          ? {
              stateId: item.stateId,
              workflowId: binding.workflowId,
              isChange: binding.isChange,
            }
          : null;
      })
      .filter(
        (
          entry,
        ): entry is {
          stateId: string;
          workflowId: string;
          isChange: boolean;
        } => Boolean(entry),
      ),
  };
}

export async function archiveProjectStateRow(
  tx: Executor,
  projectId: string,
  stateId: string,
  archivedAt: Date,
) {
  await tx
    .update(stateTable)
    .set({ archivedAt })
    .where(
      and(eq(stateTable.id, stateId), eq(stateTable.projectId, projectId)),
    );
}

export async function updateProjectStatePosition(
  tx: Executor,
  projectId: string,
  stateId: string,
  position: number,
) {
  await tx
    .update(stateTable)
    .set({ position })
    .where(
      and(eq(stateTable.id, stateId), eq(stateTable.projectId, projectId)),
    );
}

export async function markProjectStateSetOverride(
  tx: Executor,
  projectId: string,
) {
  await tx
    .update(projectTable)
    .set({
      stateSetMode: "override",
      projectSettingsVersion: sql`${projectTable.projectSettingsVersion} + 1`,
    })
    .where(eq(projectTable.id, projectId));
}
