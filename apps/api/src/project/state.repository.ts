import {
  asStateTemplateId,
  type JsonValue,
  type StateTemplateId,
} from "@taskdesk/domain";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql,
} from "drizzle-orm";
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
import {
  defaultWorkflowId,
  isUnrestrictedDefaultGraph,
} from "../utils/seed-default-workflow";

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

export async function lockWorkspaceForShare(tx: Executor, workspaceId: string) {
  const [row] = await tx
    .select({
      id: workspaceTable.id,
      projectSettingsVersion: workspaceTable.projectSettingsVersion,
    })
    .from(workspaceTable)
    .where(eq(workspaceTable.id, workspaceId))
    .for("share")
    .limit(1);
  return row ?? null;
}

/** Pending `scheduled_transition` rows pointing at any of the given concrete states. */
export async function countPendingScheduledTransitionsForStates(
  tx: Executor,
  stateIds: string[],
  projectId?: string,
) {
  if (stateIds.length === 0) return 0;
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(scheduledTransitionTable)
    .where(
      and(
        ...(projectId === undefined
          ? []
          : [eq(scheduledTransitionTable.projectId, projectId)]),
        inArray(scheduledTransitionTable.toStateId, stateIds),
        eq(scheduledTransitionTable.state, "pending"),
      ),
    );
  return row?.count ?? 0;
}

/**
 * One persisted `workflow_transition` row as `analyzeProjectWorkflow` consumes it:
 * `guards`/`effects` stay raw `jsonb` — the domain analyzer inspects them
 * defensively rather than trusting stored shapes.
 */
export interface WorkflowCompatibilityEdge {
  id: string;
  workflowId: string;
  fromStateTemplateId: StateTemplateId | null;
  toStateTemplateId: StateTemplateId;
  roleId: string | null;
  notePolicy: string;
  noteVisibility: string;
  requiresApproval: boolean;
  approvalPolicy: string | null;
  requiresCab: boolean;
  guards: JsonValue;
  effects: JsonValue;
}

export interface WorkflowTypeBinding {
  workflowId: string;
  isChange: boolean;
  /** The workspace's seeded flexible default workflow while its ACTIVE version is still the unrestricted seeded mesh. */
  isSeededUnrestrictedDefault: boolean;
}

/** The analyzer input slices one project's facts contribute (`#1462`). */
export interface ProjectCompatibilityFacts {
  projectId: string;
  /** Templates of the project's `state` rows with `archived_at IS NULL`. */
  activeAdoptedTemplateIds: StateTemplateId[];
  /** Templates with at least one archived `state` row and no active one. */
  explicitArchivedConcreteTemplateIds: StateTemplateId[];
  /** Template of the project's active `is_default` state, `null` when none. */
  defaultTemplateId: StateTemplateId | null;
  /**
   * Live occupancy keyed by binding (`${workflowId}:${isChange}`), then template:
   * the distinct templates whose concrete states hold live work items of that
   * type class, plus pending scheduled-transition targets rooted there. Keys
   * are deliberately absent; the read-only validation preview loads them only
   * for templates the analysis identifies as stuck.
   */
  occupiedByBinding: Map<string, Set<StateTemplateId>>;
  /** Distinct live (non-deleted, non-archived) work items in the project, bound or not. */
  liveWorkItemCount: number;
  /** Soft-delete marker — the adopting set still includes archived projects (`WF-9`). */
  deletedAt: Date | null;
}

/** Key into `ProjectCompatibilityFacts.occupiedByBinding` for one bound type class. */
export function compatibilityBindingKey(
  workflowId: string,
  isChange: boolean,
): string {
  return `${workflowId}:${isChange}`;
}

export interface WorkflowCompatibilityFacts {
  /** Templates usable as new-work-item targets: `archived_at`/`deleted_at` null. */
  enabledTemplateIds: Set<StateTemplateId>;
  /** Templates still resolvable for adopted states: `deleted_at` null. */
  nonDeletedTemplateIds: Set<StateTemplateId>;
  edgesByWorkflow: Map<string, WorkflowCompatibilityEdge[]>;
  boundWorkflowTypes: WorkflowTypeBinding[];
  projects: Map<string, ProjectCompatibilityFacts>;
}

/**
 * The single batched read behind `analyzeProjectWorkflow` on the API side
 * (`#1462`): publish preview/execution and every project/workspace state edit
 * load the same projection — template sets, version edges (a candidate
 * `versionId`, or every workflow's active published version), bound type
 * classes, per-project concrete-state adoption, and distinct live occupancy —
 * in flat batched queries, never a per-project loop.
 */
export async function loadWorkflowCompatibilityFacts(
  tx: Executor,
  options: {
    workspaceId: string;
    projectIds?: string[];
    versionId?: string;
  },
): Promise<WorkflowCompatibilityFacts> {
  const { workspaceId } = options;
  const projectScope =
    options.projectIds === undefined
      ? eq(projectTable.workspaceId, workspaceId)
      : and(
          eq(projectTable.workspaceId, workspaceId),
          inArray(projectTable.id, options.projectIds),
        );
  const edgeColumns = {
    id: workflowTransitionTable.id,
    workflowId: options.versionId
      ? workflowVersionTable.workflowId
      : workflowTable.id,
    fromStateTemplateId: workflowTransitionTable.fromStateTemplateId,
    toStateTemplateId: workflowTransitionTable.toStateTemplateId,
    roleId: workflowTransitionTable.roleId,
    notePolicy: workflowTransitionTable.notePolicy,
    noteVisibility: workflowTransitionTable.noteVisibility,
    requiresApproval: workflowTransitionTable.requiresApproval,
    approvalPolicy: workflowTransitionTable.approvalPolicy,
    requiresCab: workflowTransitionTable.requiresCab,
    guards: workflowTransitionTable.guards,
    effects: workflowTransitionTable.effects,
  };
  const edgesQuery = options.versionId
    ? tx
        .select(edgeColumns)
        .from(workflowTransitionTable)
        .innerJoin(
          workflowVersionTable,
          eq(workflowVersionTable.id, workflowTransitionTable.versionId),
        )
        .where(eq(workflowTransitionTable.versionId, options.versionId))
    : tx
        .select(edgeColumns)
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
        .where(eq(workflowTable.workspaceId, workspaceId));

  // One statement at a time: these all run on the same Postgres transaction
  // client, and `Promise.all` only queues them through a driver path pg warns
  // against without making the transaction concurrent.
  const nonDeletedTemplates = await tx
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
    );
  const edges = await edgesQuery;
  const boundTypeRows = await tx
    .selectDistinct({
      workflowId: workItemTypeTable.workflowId,
      workflowKey: workflowTable.key,
      isChange: workItemTypeTable.isChange,
    })
    .from(workItemTypeTable)
    .innerJoin(
      workflowTable,
      eq(workflowTable.id, workItemTypeTable.workflowId),
    )
    .where(
      and(
        eq(workItemTypeTable.workspaceId, workspaceId),
        isNotNull(workItemTypeTable.workflowId),
      ),
    );
  const projectRows = await tx
    .select({ id: projectTable.id, deletedAt: projectTable.deletedAt })
    .from(projectTable)
    .where(projectScope);
  const concreteStates = await tx
    .select({
      projectId: stateTable.projectId,
      templateId: stateTable.stateTemplateId,
      archivedAt: stateTable.archivedAt,
      isDefault: stateTable.isDefault,
    })
    .from(stateTable)
    .innerJoin(projectTable, eq(projectTable.id, stateTable.projectId))
    .where(projectScope);
  const occupiedGroups = await tx
    .select({
      projectId: workItemTable.projectId,
      templateId: stateTable.stateTemplateId,
      workflowId: workItemTypeTable.workflowId,
      isChange: workItemTypeTable.isChange,
      itemCount: sql<number>`count(*)::int`,
    })
    .from(workItemTable)
    .innerJoin(stateTable, eq(stateTable.id, workItemTable.stateId))
    .innerJoin(
      workItemTypeTable,
      eq(workItemTypeTable.id, workItemTable.typeId),
    )
    .innerJoin(projectTable, eq(projectTable.id, workItemTable.projectId))
    .where(
      and(
        projectScope,
        isNull(workItemTable.deletedAt),
        isNull(workItemTable.archivedAt),
      ),
    )
    .groupBy(
      workItemTable.projectId,
      stateTable.stateTemplateId,
      workItemTypeTable.workflowId,
      workItemTypeTable.isChange,
    );
  const pendingTimerTargets = await tx
    .selectDistinct({
      projectId: scheduledTransitionTable.projectId,
      templateId: stateTable.stateTemplateId,
      workflowId: workItemTypeTable.workflowId,
      isChange: workItemTypeTable.isChange,
    })
    .from(scheduledTransitionTable)
    .innerJoin(
      workItemTable,
      eq(workItemTable.id, scheduledTransitionTable.workItemId),
    )
    .innerJoin(
      workItemTypeTable,
      eq(workItemTypeTable.id, workItemTable.typeId),
    )
    .innerJoin(
      stateTable,
      and(
        eq(stateTable.id, scheduledTransitionTable.toStateId),
        eq(stateTable.projectId, scheduledTransitionTable.projectId),
      ),
    )
    .innerJoin(
      projectTable,
      eq(projectTable.id, scheduledTransitionTable.projectId),
    )
    .where(
      and(
        projectScope,
        eq(scheduledTransitionTable.state, "pending"),
        isNull(workItemTable.deletedAt),
        isNull(workItemTable.archivedAt),
        isNull(stateTable.archivedAt),
        isNotNull(workItemTypeTable.workflowId),
      ),
    );

  const edgesByWorkflow = new Map<string, WorkflowCompatibilityEdge[]>();
  for (const edge of edges) {
    const list = edgesByWorkflow.get(edge.workflowId) ?? [];
    list.push({
      id: edge.id,
      workflowId: edge.workflowId,
      fromStateTemplateId:
        edge.fromStateTemplateId === null
          ? null
          : asStateTemplateId(edge.fromStateTemplateId),
      toStateTemplateId: asStateTemplateId(edge.toStateTemplateId),
      roleId: edge.roleId,
      notePolicy: edge.notePolicy,
      noteVisibility: edge.noteVisibility,
      requiresApproval: edge.requiresApproval,
      approvalPolicy: edge.approvalPolicy,
      requiresCab: Boolean(edge.requiresCab),
      guards: edge.guards as JsonValue,
      effects: edge.effects as JsonValue,
    });
    edgesByWorkflow.set(edge.workflowId, list);
  }

  const projects = new Map<string, ProjectCompatibilityFacts>();
  for (const { id, deletedAt } of projectRows) {
    projects.set(id, {
      projectId: id,
      activeAdoptedTemplateIds: [],
      explicitArchivedConcreteTemplateIds: [],
      defaultTemplateId: null,
      occupiedByBinding: new Map(),
      liveWorkItemCount: 0,
      deletedAt,
    });
  }
  const hasActiveRow = new Map<string, Set<StateTemplateId>>();
  const archivedOnly = new Map<string, Set<StateTemplateId>>();
  for (const state of concreteStates) {
    const facts = projects.get(state.projectId);
    if (!facts) continue;
    const templateId = asStateTemplateId(state.templateId);
    if (state.archivedAt === null) {
      facts.activeAdoptedTemplateIds.push(templateId);
      let active = hasActiveRow.get(state.projectId);
      if (!active) {
        active = new Set();
        hasActiveRow.set(state.projectId, active);
      }
      active.add(templateId);
      if (state.isDefault) facts.defaultTemplateId = templateId;
    } else {
      let archived = archivedOnly.get(state.projectId);
      if (!archived) {
        archived = new Set();
        archivedOnly.set(state.projectId, archived);
      }
      archived.add(templateId);
    }
  }
  for (const [projectId, archived] of archivedOnly) {
    const facts = projects.get(projectId);
    const active = hasActiveRow.get(projectId);
    if (!facts) continue;
    for (const templateId of archived) {
      if (!active?.has(templateId)) {
        facts.explicitArchivedConcreteTemplateIds.push(templateId);
      }
    }
  }
  const addOccupiedRoot = (
    projectId: string,
    workflowId: string,
    isChange: boolean,
    templateId: StateTemplateId,
  ) => {
    const facts = projects.get(projectId);
    if (!facts) return;
    const bindingKey = compatibilityBindingKey(workflowId, isChange);
    let roots = facts.occupiedByBinding.get(bindingKey);
    if (!roots) {
      roots = new Set();
      facts.occupiedByBinding.set(bindingKey, roots);
    }
    roots.add(templateId);
  };
  for (const item of occupiedGroups) {
    const facts = projects.get(item.projectId);
    if (!facts) continue;
    // Every live row counts; only bound types feed the occupancy roots.
    facts.liveWorkItemCount += item.itemCount;
    if (item.workflowId === null) continue;
    addOccupiedRoot(
      item.projectId,
      item.workflowId,
      Boolean(item.isChange),
      asStateTemplateId(item.templateId),
    );
  }
  for (const timer of pendingTimerTargets) {
    if (timer.workflowId === null) continue;
    addOccupiedRoot(
      timer.projectId,
      timer.workflowId,
      Boolean(timer.isChange),
      asStateTemplateId(timer.templateId),
    );
  }

  const seededDefaultId = defaultWorkflowId(workspaceId);
  const boundWorkflowTypes = boundTypeRows.flatMap((row) => {
    if (row.workflowId === null) return [];
    const activeEdges = edgesByWorkflow.get(row.workflowId) ?? [];
    return [
      {
        workflowId: row.workflowId,
        isChange: Boolean(row.isChange),
        isSeededUnrestrictedDefault:
          options.versionId === undefined &&
          row.workflowId === seededDefaultId &&
          row.workflowKey === "default" &&
          isUnrestrictedDefaultGraph(activeEdges),
      },
    ];
  });

  return {
    enabledTemplateIds: new Set(
      nonDeletedTemplates
        .filter((row) => row.archivedAt === null)
        .map((row) => asStateTemplateId(row.id)),
    ),
    nonDeletedTemplateIds: new Set(
      nonDeletedTemplates.map((row) => asStateTemplateId(row.id)),
    ),
    edgesByWorkflow,
    boundWorkflowTypes,
    projects,
  };
}

/**
 * Validation-preview-only key lookup (`#1462`): publish and state-edit callers never
 * ship per-item keys out of Postgres. The caller passes the union of templates the
 * analysis already identified as stuck, so rows for healthy states are not read.
 */
export async function listLiveWorkItemKeysForTemplateIds(
  tx: Executor,
  input: { workspaceId: string; templateIds: readonly StateTemplateId[] },
) {
  if (input.templateIds.length === 0) return [];
  return tx
    .select({
      projectId: workItemTable.projectId,
      key: workItemTable.key,
      templateId: stateTable.stateTemplateId,
      workflowId: workItemTypeTable.workflowId,
      isChange: workItemTypeTable.isChange,
    })
    .from(workItemTable)
    .innerJoin(stateTable, eq(stateTable.id, workItemTable.stateId))
    .innerJoin(
      workItemTypeTable,
      eq(workItemTypeTable.id, workItemTable.typeId),
    )
    .where(
      and(
        eq(workItemTable.workspaceId, input.workspaceId),
        inArray(stateTable.stateTemplateId, [...input.templateIds]),
        isNull(workItemTable.deletedAt),
        isNull(workItemTable.archivedAt),
      ),
    );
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

export async function loadTemplateStateRowsForProjectsForUpdate(
  tx: Executor,
  projectIds: readonly string[],
  stateTemplateId: string,
) {
  if (projectIds.length === 0) return [];
  return tx
    .select({
      id: stateTable.id,
      projectId: stateTable.projectId,
      position: stateTable.position,
      isDefault: stateTable.isDefault,
    })
    .from(stateTable)
    .where(
      and(
        inArray(stateTable.projectId, [...projectIds]),
        eq(stateTable.stateTemplateId, stateTemplateId),
      ),
    )
    .orderBy(
      asc(stateTable.projectId),
      asc(stateTable.position),
      asc(stateTable.id),
    )
    .for("update");
}

export async function restoreOrInsertTemplateStateInProject(
  tx: Executor,
  input: {
    projectId: string;
    stateTemplateId: string;
    existingStateId: string | null;
    becomesDefault: boolean;
  },
) {
  if (input.existingStateId) {
    await tx
      .update(stateTable)
      .set({
        archivedAt: null,
        ...(input.becomesDefault ? { isDefault: true } : {}),
      })
      .where(eq(stateTable.id, input.existingStateId));
    return;
  }
  const [last] = await tx
    .select({ position: stateTable.position })
    .from(stateTable)
    .where(eq(stateTable.projectId, input.projectId))
    .orderBy(desc(stateTable.position), desc(stateTable.id))
    .limit(1);
  await tx.insert(stateTable).values({
    projectId: input.projectId,
    stateTemplateId: input.stateTemplateId,
    position: (last?.position ?? -1) + 1,
    isDefault: input.becomesDefault,
  });
}
