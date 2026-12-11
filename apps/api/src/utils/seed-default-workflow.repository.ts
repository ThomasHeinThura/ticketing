import { and, asc, eq, inArray, isNull, max, or, sql } from "drizzle-orm";
import db, { schema } from "../database";
import type { Transaction } from "../database/executor";

/** Workspaces holding a builtin type that is still bound to no workflow. */
export async function listWorkspacesWithUnboundBuiltinTypes(
  builtinKeys: string[],
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ workspaceId: schema.workItemTypeTable.workspaceId })
    .from(schema.workItemTypeTable)
    .where(
      and(
        inArray(schema.workItemTypeTable.key, builtinKeys),
        isNull(schema.workItemTypeTable.workflowId),
      ),
    )
    .orderBy(schema.workItemTypeTable.workspaceId);
  return rows.map((row) => row.workspaceId);
}

export async function lockWorkspaceDefaults(
  tx: Transaction,
  workspaceId: string,
): Promise<void> {
  const rows = await tx
    .select({ id: schema.workspaceTable.id })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, workspaceId))
    .for("update");
  if (!rows[0]) throw new Error("Default workflow workspace not found");
}
export async function readDefaultWorkflowContext(
  tx: Transaction,
  workspaceId: string,
  workflowId: string,
) {
  const templates = await tx
    .select()
    .from(schema.stateTemplateTable)
    .where(
      and(
        eq(schema.stateTemplateTable.workspaceId, workspaceId),
        isNull(schema.stateTemplateTable.deletedAt),
      ),
    );
  const workflows = await tx
    .select()
    .from(schema.workflowTable)
    .where(
      or(
        eq(schema.workflowTable.id, workflowId),
        and(
          eq(schema.workflowTable.workspaceId, workspaceId),
          eq(schema.workflowTable.key, "default"),
        ),
      ),
    );
  return { templates, workflows };
}
export async function insertDefaultWorkflowDraft(
  tx: Transaction,
  workspaceId: string,
  workflowId: string,
  versionId: string,
) {
  await tx.insert(schema.workflowTable).values({
    id: workflowId,
    workspaceId,
    key: "default",
    name: "Default workflow",
  });
  await tx.insert(schema.workflowVersionTable).values({
    id: versionId,
    workflowId,
    number: 1,
    publishedAt: null,
    publishedBy: null,
  });
}
export async function insertDefaultWorkflowEdges(
  tx: Transaction,
  rows: Array<typeof schema.workflowTransitionTable.$inferInsert>,
) {
  const BATCH_SIZE = 500;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    await tx
      .insert(schema.workflowTransitionTable)
      .values(rows.slice(i, i + BATCH_SIZE));
  }
}
export async function readSeedWorkflowVersion(
  tx: Transaction,
  workflowId: string,
  versionId: string,
) {
  const [version] = await tx
    .select()
    .from(schema.workflowVersionTable)
    .where(
      and(
        eq(schema.workflowVersionTable.id, versionId),
        eq(schema.workflowVersionTable.workflowId, workflowId),
      ),
    );
  const transitions = await tx
    .select()
    .from(schema.workflowTransitionTable)
    .where(eq(schema.workflowTransitionTable.versionId, versionId));
  return { version, transitions };
}
export async function publishDefaultWorkflow(
  tx: Transaction,
  workflowId: string,
  versionId: string,
) {
  await tx
    .update(schema.workflowVersionTable)
    .set({ publishedAt: sql`clock_timestamp() AT TIME ZONE 'UTC'` })
    .where(
      and(
        eq(schema.workflowVersionTable.id, versionId),
        isNull(schema.workflowVersionTable.publishedAt),
      ),
    );
  await tx
    .update(schema.workflowTable)
    .set({ activeVersionId: versionId })
    .where(eq(schema.workflowTable.id, workflowId));
}
export async function attachDefaultWorkflow(
  tx: Transaction,
  workspaceId: string,
  workflowId: string,
  builtinKeys: string[],
): Promise<number> {
  const rows = await tx
    .update(schema.workItemTypeTable)
    .set({ workflowId })
    .where(
      and(
        eq(schema.workItemTypeTable.workspaceId, workspaceId),
        inArray(schema.workItemTypeTable.key, builtinKeys),
        isNull(schema.workItemTypeTable.workflowId),
      ),
    )
    .returning({ id: schema.workItemTypeTable.id });
  return rows.length;
}

export async function readDefaultWorkflowByKey(
  tx: Transaction,
  workspaceId: string,
) {
  const [workflow] = await tx
    .select()
    .from(schema.workflowTable)
    .where(
      and(
        eq(schema.workflowTable.workspaceId, workspaceId),
        eq(schema.workflowTable.key, "default"),
      ),
    )
    .for("update");
  return workflow;
}

export async function readActiveStateTemplates(
  tx: Transaction,
  workspaceId: string,
) {
  return tx
    .select()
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
}

export type WorkflowTransitionCheckRow = {
  id: string;
  fromStateTemplateId: string | null;
  toStateTemplateId: string;
  roleId: string | null;
  notePolicy: string;
  noteVisibility: string;
  requiresApproval: boolean;
  approvalPolicy: string | null;
  requiresCab: boolean;
  hasGuards: boolean;
  hasEffects: boolean;
};

export async function readWorkflowVersionTransitions(
  tx: Transaction,
  versionId: string,
): Promise<WorkflowTransitionCheckRow[]> {
  const rows = await tx
    .select({
      id: schema.workflowTransitionTable.id,
      fromStateTemplateId: schema.workflowTransitionTable.fromStateTemplateId,
      toStateTemplateId: schema.workflowTransitionTable.toStateTemplateId,
      roleId: schema.workflowTransitionTable.roleId,
      notePolicy: schema.workflowTransitionTable.notePolicy,
      noteVisibility: schema.workflowTransitionTable.noteVisibility,
      requiresApproval: schema.workflowTransitionTable.requiresApproval,
      approvalPolicy: schema.workflowTransitionTable.approvalPolicy,
      requiresCab: schema.workflowTransitionTable.requiresCab,
      guards: schema.workflowTransitionTable.guards,
      effects: schema.workflowTransitionTable.effects,
    })
    .from(schema.workflowTransitionTable)
    .where(eq(schema.workflowTransitionTable.versionId, versionId));
  return rows.map((row) => ({
    id: row.id,
    fromStateTemplateId: row.fromStateTemplateId,
    toStateTemplateId: row.toStateTemplateId,
    roleId: row.roleId,
    notePolicy: row.notePolicy,
    noteVisibility: row.noteVisibility,
    requiresApproval: row.requiresApproval,
    approvalPolicy: row.approvalPolicy,
    requiresCab: row.requiresCab,
    hasGuards: !Array.isArray(row.guards) || row.guards.length > 0,
    hasEffects: !Array.isArray(row.effects) || row.effects.length > 0,
  }));
}

export async function readMaxWorkflowVersionNumber(
  tx: Transaction,
  workflowId: string,
): Promise<number> {
  const [row] = await tx
    .select({ maxNumber: max(schema.workflowVersionTable.number) })
    .from(schema.workflowVersionTable)
    .where(eq(schema.workflowVersionTable.workflowId, workflowId));
  return row?.maxNumber ?? 0;
}

export async function insertPublishedWorkflowVersion(
  tx: Transaction,
  input: {
    id: string;
    workflowId: string;
    number: number;
    publishedBy: string | null;
  },
) {
  await tx.insert(schema.workflowVersionTable).values({
    id: input.id,
    workflowId: input.workflowId,
    number: input.number,
    publishedAt: sql`clock_timestamp() AT TIME ZONE 'UTC'`,
    publishedBy: input.publishedBy,
  });
  await tx
    .update(schema.workflowTable)
    .set({ activeVersionId: input.id })
    .where(eq(schema.workflowTable.id, input.workflowId));
}
