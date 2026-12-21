import { and, asc, count, eq, inArray, isNull, sql } from "drizzle-orm";
import db, { schema } from "../database";
import type { Transaction } from "../database/executor";

export type ReplayWorkspaceProjectSettings = {
  workspaceId: string;
  defaultSlaPolicyId: string | null;
  defaultServiceCalendarId: string | null;
  enabledStateTemplateIds: string[];
  version: number;
};

/** Current project-settings row and enabled template ids, in the response's key/id order. */
export async function readReplayWorkspaceProjectSettings(
  workspaceId: string,
): Promise<ReplayWorkspaceProjectSettings | undefined> {
  const [workspace] = await db
    .select({
      id: schema.workspaceTable.id,
      defaultSlaPolicyId: schema.workspaceTable.defaultSlaPolicyId,
      defaultServiceCalendarId: schema.workspaceTable.defaultServiceCalendarId,
      projectSettingsVersion: schema.workspaceTable.projectSettingsVersion,
    })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, workspaceId))
    .limit(1);
  if (!workspace) return undefined;
  const templates = await db
    .select({ id: schema.stateTemplateTable.id })
    .from(schema.stateTemplateTable)
    .where(
      and(
        eq(schema.stateTemplateTable.workspaceId, workspaceId),
        isNull(schema.stateTemplateTable.archivedAt),
        isNull(schema.stateTemplateTable.deletedAt),
      ),
    )
    .orderBy(
      asc(schema.stateTemplateTable.key),
      asc(schema.stateTemplateTable.id),
    );
  return {
    workspaceId: workspace.id,
    defaultSlaPolicyId: workspace.defaultSlaPolicyId,
    defaultServiceCalendarId: workspace.defaultServiceCalendarId,
    enabledStateTemplateIds: templates.map((row) => row.id),
    version: workspace.projectSettingsVersion,
  };
}

export type ReplayWorkspaceStateTemplate = {
  id: string;
  key: string;
  name: string;
  group: "backlog" | "unstarted" | "started" | "completed" | "cancelled";
  enabled: boolean;
  deletedAt: Date | null;
};

/** Current state-template facts for replay validation, including the soft-delete marker. */
export async function findReplayWorkspaceStateTemplate(
  workspaceId: string,
  stateTemplateId: string,
): Promise<ReplayWorkspaceStateTemplate | undefined> {
  const [row] = await db
    .select({
      id: schema.stateTemplateTable.id,
      key: schema.stateTemplateTable.key,
      name: schema.stateTemplateTable.name,
      group: schema.stateTemplateTable.group,
      archivedAt: schema.stateTemplateTable.archivedAt,
      deletedAt: schema.stateTemplateTable.deletedAt,
    })
    .from(schema.stateTemplateTable)
    .where(
      and(
        eq(schema.stateTemplateTable.id, stateTemplateId),
        eq(schema.stateTemplateTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  if (!row) return undefined;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    group: row.group as ReplayWorkspaceStateTemplate["group"],
    enabled: row.archivedAt === null,
    deletedAt: row.deletedAt,
  };
}

export async function lockWorkspaceStateTemplate(
  tx: Transaction,
  workspaceId: string,
  stateTemplateId: string,
) {
  const [template] = await tx
    .select({
      id: schema.stateTemplateTable.id,
      key: schema.stateTemplateTable.key,
      archivedAt: schema.stateTemplateTable.archivedAt,
    })
    .from(schema.stateTemplateTable)
    .where(
      and(
        eq(schema.stateTemplateTable.id, stateTemplateId),
        eq(schema.stateTemplateTable.workspaceId, workspaceId),
        isNull(schema.stateTemplateTable.deletedAt),
      ),
    )
    .for("no key update")
    .limit(1);
  return template ?? null;
}

export async function listWorkspaceWorkflowsForUpdate(
  tx: Transaction,
  workspaceId: string,
) {
  return tx
    .select({
      id: schema.workflowTable.id,
      key: schema.workflowTable.key,
      activeVersionId: schema.workflowTable.activeVersionId,
    })
    .from(schema.workflowTable)
    .where(eq(schema.workflowTable.workspaceId, workspaceId))
    .orderBy(asc(schema.workflowTable.id))
    .for("update");
}

export interface WorkflowVersionTransitionSummary {
  workflowId: string;
  versionId: string;
  publishedAt: Date | null;
  fromStateTemplateId: string | null;
  toStateTemplateId: string;
  roleId: string | null;
  notePolicy: string;
  requiresApproval: boolean;
  approvalPolicy: string | null;
  requiresCab: boolean;
  isReopen: boolean;
  hasGuards: boolean;
  hasEffects: boolean;
  scheduledTargetTemplateIds: string[];
}

export async function listWorkflowVersionTransitionsForWorkflows(
  tx: Transaction,
  workflowIds: string[],
): Promise<WorkflowVersionTransitionSummary[]> {
  if (workflowIds.length === 0) return [];
  const rows = await tx
    .select({
      workflowId: schema.workflowVersionTable.workflowId,
      versionId: schema.workflowVersionTable.id,
      publishedAt: schema.workflowVersionTable.publishedAt,
      fromStateTemplateId: schema.workflowTransitionTable.fromStateTemplateId,
      toStateTemplateId: schema.workflowTransitionTable.toStateTemplateId,
      roleId: schema.workflowTransitionTable.roleId,
      notePolicy: schema.workflowTransitionTable.notePolicy,
      requiresApproval: schema.workflowTransitionTable.requiresApproval,
      approvalPolicy: schema.workflowTransitionTable.approvalPolicy,
      requiresCab: schema.workflowTransitionTable.requiresCab,
      isReopen: schema.workflowTransitionTable.isReopen,
      guards: schema.workflowTransitionTable.guards,
      effects: schema.workflowTransitionTable.effects,
    })
    .from(schema.workflowVersionTable)
    .innerJoin(
      schema.workflowTransitionTable,
      eq(
        schema.workflowTransitionTable.versionId,
        schema.workflowVersionTable.id,
      ),
    )
    .where(inArray(schema.workflowVersionTable.workflowId, workflowIds));
  return rows.map((row) => {
    const effects = Array.isArray(row.effects)
      ? (row.effects as Array<{ kind?: unknown; toStateTemplateId?: unknown }>)
      : [];
    const scheduledTargetTemplateIds = effects.flatMap((effect) =>
      effect.kind === "schedule_transition" &&
      typeof effect.toStateTemplateId === "string"
        ? [effect.toStateTemplateId]
        : [],
    );
    return {
      workflowId: row.workflowId,
      versionId: row.versionId,
      publishedAt: row.publishedAt,
      fromStateTemplateId: row.fromStateTemplateId,
      toStateTemplateId: row.toStateTemplateId,
      roleId: row.roleId,
      notePolicy: row.notePolicy,
      requiresApproval: row.requiresApproval,
      approvalPolicy: row.approvalPolicy,
      requiresCab: row.requiresCab,
      isReopen: row.isReopen,
      hasGuards: Array.isArray(row.guards) && row.guards.length > 0,
      hasEffects: effects.length > 0,
      scheduledTargetTemplateIds,
    };
  });
}

export async function listWorkspaceProjectIdsForUpdate(
  tx: Transaction,
  workspaceId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ id: schema.projectTable.id })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.workspaceId, workspaceId))
    .orderBy(asc(schema.projectTable.id))
    .for("update");
  return rows.map((row) => row.id);
}

export async function listUnarchivedConcreteStatesForUpdate(
  tx: Transaction,
  projectIds: string[],
  stateTemplateId: string,
) {
  if (projectIds.length === 0) return [];
  return tx
    .select({
      id: schema.stateTable.id,
      projectId: schema.stateTable.projectId,
    })
    .from(schema.stateTable)
    .where(
      and(
        inArray(schema.stateTable.projectId, projectIds),
        eq(schema.stateTable.stateTemplateId, stateTemplateId),
        isNull(schema.stateTable.archivedAt),
      ),
    )
    .orderBy(asc(schema.stateTable.projectId), asc(schema.stateTable.id))
    .for("update");
}

export async function countActiveWorkItemsInStates(
  tx: Transaction,
  stateIds: string[],
): Promise<number> {
  if (stateIds.length === 0) return 0;
  const [summary] = await tx
    .select({ count: count() })
    .from(schema.workItemTable)
    .where(inArray(schema.workItemTable.stateId, stateIds));
  return Number(summary?.count ?? 0);
}

export async function listVisibleWorkItemsInStates(
  tx: Transaction,
  stateIds: string[],
  readableProjectIds: string[],
) {
  if (stateIds.length === 0 || readableProjectIds.length === 0) return [];
  return tx
    .select({
      id: schema.workItemTable.id,
      key: schema.workItemTable.key,
      title: schema.workItemTable.title,
      projectId: schema.workItemTable.projectId,
      projectName: schema.projectTable.name,
    })
    .from(schema.workItemTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.projectTable.id, schema.workItemTable.projectId),
    )
    .where(
      and(
        inArray(schema.workItemTable.stateId, stateIds),
        inArray(schema.workItemTable.projectId, readableProjectIds),
      ),
    )
    .orderBy(asc(schema.workItemTable.projectId), asc(schema.workItemTable.id))
    .limit(100);
}

export async function listActiveWorkItemProjectScopes(
  tx: Transaction,
  stateIds: string[],
) {
  if (stateIds.length === 0) return [];
  return tx
    .select({
      projectId: schema.workItemTable.projectId,
      workspaceId: schema.projectTable.workspaceId,
      organisationId: schema.projectTable.organisationId,
    })
    .from(schema.workItemTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.projectTable.id, schema.workItemTable.projectId),
    )
    .where(inArray(schema.workItemTable.stateId, stateIds))
    .groupBy(
      schema.workItemTable.projectId,
      schema.projectTable.workspaceId,
      schema.projectTable.organisationId,
    );
}

export async function hasRemainingActiveStateForEveryProject(
  tx: Transaction,
  affectedProjectIds: string[],
  stateIds: string[],
): Promise<boolean> {
  if (affectedProjectIds.length === 0) return true;
  for (const projectId of affectedProjectIds) {
    const activeRows = await tx
      .select({ id: schema.stateTable.id })
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectId),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    if (!activeRows.some((row) => !stateIds.includes(row.id))) {
      return false;
    }
  }
  return true;
}

export async function promoteNextDefaultAndArchiveConcreteStates(
  tx: Transaction,
  affectedProjectIds: string[],
  stateIds: string[],
  now: Date,
): Promise<void> {
  if (stateIds.length === 0) return;
  for (const projectId of affectedProjectIds) {
    const activeRows = await tx
      .select({
        id: schema.stateTable.id,
        isDefault: schema.stateTable.isDefault,
        position: schema.stateTable.position,
      })
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectId),
          isNull(schema.stateTable.archivedAt),
        ),
      )
      .orderBy(asc(schema.stateTable.position), asc(schema.stateTable.id));
    const retiring = activeRows.find((row) => stateIds.includes(row.id));
    if (retiring?.isDefault) {
      const next = activeRows.find((row) => row.id !== retiring.id);
      if (next) {
        await tx
          .update(schema.stateTable)
          .set({ isDefault: false })
          .where(
            and(
              eq(schema.stateTable.projectId, projectId),
              eq(schema.stateTable.isDefault, true),
            ),
          );
        await tx
          .update(schema.stateTable)
          .set({ isDefault: true })
          .where(eq(schema.stateTable.id, next.id));
      }
    }
  }
  await tx
    .update(schema.stateTable)
    .set({ archivedAt: now, isDefault: false })
    .where(inArray(schema.stateTable.id, stateIds));
}

export async function softDeleteStateTemplateRow(
  tx: Transaction,
  stateTemplateId: string,
  existingArchivedAt: Date | null,
  now: Date,
): Promise<void> {
  await tx
    .update(schema.stateTemplateTable)
    .set({
      archivedAt: existingArchivedAt ?? now,
      deletedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.stateTemplateTable.id, stateTemplateId));
}

export async function bumpWorkspaceProjectSettingsVersion(
  tx: Transaction,
  workspaceId: string,
): Promise<number | null> {
  const [versioned] = await tx
    .update(schema.workspaceTable)
    .set({
      projectSettingsVersion: sql`${schema.workspaceTable.projectSettingsVersion} + 1`,
    })
    .where(eq(schema.workspaceTable.id, workspaceId))
    .returning({
      projectSettingsVersion: schema.workspaceTable.projectSettingsVersion,
    });
  return versioned?.projectSettingsVersion ?? null;
}
