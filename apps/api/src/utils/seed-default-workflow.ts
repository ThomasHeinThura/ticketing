import { createHash } from "node:crypto";
import {
  asStateTemplateId,
  validateWorkflowVersion,
  type WorkflowState,
  type WorkflowTransition,
} from "@taskdesk/domain";
import {
  type Executor,
  executorOrDefault,
  type Transaction,
} from "../database/executor";
import { DEFAULT_STATE_TEMPLATES } from "./default-state-templates";
import { DEFAULT_WORK_ITEM_TYPES } from "./default-work-item-types";
import {
  attachDefaultWorkflow,
  insertDefaultWorkflowDraft,
  insertDefaultWorkflowEdges,
  insertPublishedWorkflowVersion,
  listWorkspacesWithUnboundBuiltinTypes,
  lockWorkspaceDefaults,
  publishDefaultWorkflow,
  readActiveStateTemplates,
  readDefaultWorkflowByKey,
  readDefaultWorkflowContext,
  readMaxWorkflowVersionNumber,
  readSeedWorkflowVersion,
  readWorkflowVersionTransitions,
} from "./seed-default-workflow.repository";

export function defaultWorkflowId(workspaceId: string): string {
  return `default-workflow-${createHash("sha256").update(workspaceId).digest("hex")}`;
}
export class DefaultWorkflowSeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefaultWorkflowSeedError";
  }
}
function assertValid(
  states: WorkflowState[],
  transitions: WorkflowTransition[],
) {
  const result = validateWorkflowVersion(states, transitions);
  if (!result.valid)
    throw new DefaultWorkflowSeedError(
      `Default workflow is invalid: ${result.errors.join("; ")}`,
    );
}
/** Called under the workspace lock before type/template writes; never edits a published graph. */
export async function seedDefaultWorkflowInTransaction(
  workspaceId: string,
  tx: Transaction,
) {
  const workflowId = defaultWorkflowId(workspaceId);
  const context = await readDefaultWorkflowContext(tx, workspaceId, workflowId);
  if (
    context.workflows.some(
      (row) => row.id !== workflowId || row.workspaceId !== workspaceId,
    )
  )
    throw new DefaultWorkflowSeedError(
      "Default workflow key collides with customer configuration; no types were attached",
    );
  const existing = context.workflows.find((row) => row.id === workflowId);
  const states: WorkflowState[] = context.templates.map((row) => ({
    id: asStateTemplateId(row.id),
    group: row.group as WorkflowState["group"],
  }));
  if (existing) {
    if (!existing.activeVersionId)
      throw new DefaultWorkflowSeedError(
        "Default workflow has no published active version; no types were attached",
      );
    const { version, transitions } = await readSeedWorkflowVersion(
      tx,
      workflowId,
      existing.activeVersionId,
    );
    if (!version?.publishedAt)
      throw new DefaultWorkflowSeedError(
        "Default workflow active version is not published; no types were attached",
      );
    assertValid(
      states,
      transitions.map((row) => ({
        ...row,
        fromStateTemplateId:
          row.fromStateTemplateId === null
            ? null
            : asStateTemplateId(row.fromStateTemplateId),
        toStateTemplateId: asStateTemplateId(row.toStateTemplateId),
        notePolicy: row.notePolicy as WorkflowTransition["notePolicy"],
        noteVisibility:
          row.noteVisibility as WorkflowTransition["noteVisibility"],
        approvalPolicy:
          row.approvalPolicy as WorkflowTransition["approvalPolicy"],
        guards: row.guards as WorkflowTransition["guards"],
        effects: row.effects as WorkflowTransition["effects"],
      })),
    );
  } else {
    for (const definition of DEFAULT_STATE_TEMPLATES) {
      const row = context.templates.find(
        (candidate) => candidate.key === definition.key,
      );
      if (!row || row.archivedAt || row.group !== definition.group)
        throw new DefaultWorkflowSeedError(
          "Default workflow requires the five active default template groups; customer templates were preserved",
        );
    }
    const activeTemplates = context.templates.filter((row) => !row.archivedAt);
    const versionId = `${workflowId}-v1`;
    const transitions = buildFlexibleDefaultTransitions(
      activeTemplates,
      versionId,
    );
    assertValid(states, transitions);
    await insertDefaultWorkflowDraft(tx, workspaceId, workflowId, versionId);
    await insertDefaultWorkflowEdges(
      tx,
      transitions.map((row) => ({ ...row, versionId })),
    );
    // Validate the rows actually persisted, not merely the proposed input.
    const persisted = await readSeedWorkflowVersion(tx, workflowId, versionId);
    if (
      !persisted.version ||
      persisted.transitions.length !== transitions.length
    )
      throw new DefaultWorkflowSeedError(
        "Default workflow persistence was incomplete",
      );
    assertValid(
      states,
      persisted.transitions.map((row) => ({
        ...row,
        fromStateTemplateId: asStateTemplateId(row.fromStateTemplateId ?? ""),
        toStateTemplateId: asStateTemplateId(row.toStateTemplateId),
        notePolicy: row.notePolicy as WorkflowTransition["notePolicy"],
        noteVisibility:
          row.noteVisibility as WorkflowTransition["noteVisibility"],
        approvalPolicy:
          row.approvalPolicy as WorkflowTransition["approvalPolicy"],
        guards: row.guards as WorkflowTransition["guards"],
        effects: row.effects as WorkflowTransition["effects"],
      })),
    );
    await publishDefaultWorkflow(tx, workflowId, versionId);
  }
  const attachedTypes = await attachDefaultWorkflow(
    tx,
    workspaceId,
    workflowId,
    DEFAULT_WORK_ITEM_TYPES.map((row) => row.key),
  );
  return { workflowId, attachedTypes };
}
/** Explicit repair of unconfigured builtin types; no work item, state or custom workflow writes. */
export async function seedDefaultWorkflow(
  workspaceId: string,
  executor?: Executor,
) {
  return executorOrDefault(executor).transaction(async (tx) => {
    await lockWorkspaceDefaults(tx, workspaceId);
    return seedDefaultWorkflowInTransaction(workspaceId, tx);
  });
}

/**
 * Boot repair for workspaces created before default workflows existed (or seeded by the legacy
 * backfill): attaches the validated default workflow to their unconfigured builtin types so
 * work-item creation (WI-4: the default state must be leaveable) works. One workspace's
 * failure (for example customer templates that block the default graph) never stops the rest.
 */
export async function repairDefaultWorkflows(): Promise<{
  repaired: number;
  failed: number;
}> {
  let repaired = 0;
  let failed = 0;
  const workspaceIds = await listWorkspacesWithUnboundBuiltinTypes(
    DEFAULT_WORK_ITEM_TYPES.map((row) => row.key),
  );
  for (const workspaceId of workspaceIds) {
    try {
      const result = await seedDefaultWorkflow(workspaceId);
      if (result.attachedTypes > 0) repaired += 1;
    } catch (error) {
      failed += 1;
      console.warn(
        `⚠️ Default workflow repair skipped workspace ${workspaceId}: ${
          error instanceof Error ? error.name : "unknown error"
        }`,
      );
    }
  }
  return { repaired, failed };
}

export function buildFlexibleDefaultTransitions(
  templates: Array<{ id: string; key: string; group: string }>,
  versionId: string,
): WorkflowTransition[] {
  const defaultOrder = new Map(
    DEFAULT_STATE_TEMPLATES.map((t, index) => [t.key, index]),
  );
  const sorted = [...templates].sort((a, b) => {
    const aOrder = defaultOrder.get(a.key) ?? Number.MAX_SAFE_INTEGER;
    const bOrder = defaultOrder.get(b.key) ?? Number.MAX_SAFE_INTEGER;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return a.key.localeCompare(b.key) || a.id.localeCompare(b.id);
  });
  const reopenFrom = sorted.find((t) => t.group === "completed");
  const reopenTo =
    sorted.find((t) => t.group === "unstarted" && t.key === "to-do") ??
    sorted.find((t) => t.group === "unstarted");

  return sorted.flatMap((from) =>
    sorted
      .filter((to) => to.id !== from.id)
      .map((to) => ({
        id: `deftr-${createHash("sha256").update(`${versionId}:${from.id}:${to.id}`).digest("hex").slice(0, 32)}`,
        fromStateTemplateId: asStateTemplateId(from.id),
        toStateTemplateId: asStateTemplateId(to.id),
        roleId: null,
        notePolicy: "none" as const,
        noteVisibility: "internal" as const,
        requiresApproval: false,
        approvalPolicy: null,
        requiresCab: false,
        isReopen: Boolean(
          reopenFrom &&
            reopenTo &&
            from.id === reopenFrom.id &&
            to.id === reopenTo.id,
        ),
        guards: [],
        effects: [],
      })),
  );
}

export function isUnrestrictedDefaultGraph(
  transitions: Array<{
    fromStateTemplateId: string | null;
    toStateTemplateId?: string;
    roleId: string | null;
    notePolicy: string;
    noteVisibility?: string;
    requiresApproval: boolean;
    approvalPolicy: string | null;
    requiresCab: boolean;
    hasGuards?: boolean;
    hasEffects?: boolean;
    guards?: unknown;
    effects?: unknown;
  }>,
): boolean {
  if (transitions.length === 0) return false;
  const covered = new Set<string>();
  const pairs = new Set<string>();
  for (const row of transitions) {
    const guardsEmpty =
      row.hasGuards !== undefined
        ? !row.hasGuards
        : Array.isArray(row.guards) && row.guards.length === 0;
    const effectsEmpty =
      row.hasEffects !== undefined
        ? !row.hasEffects
        : Array.isArray(row.effects) && row.effects.length === 0;
    const visibilityOk =
      row.noteVisibility === undefined || row.noteVisibility === "internal";
    if (
      row.fromStateTemplateId === null ||
      row.roleId !== null ||
      row.notePolicy !== "none" ||
      !visibilityOk ||
      row.requiresApproval ||
      row.approvalPolicy !== null ||
      row.requiresCab ||
      !guardsEmpty ||
      !effectsEmpty
    ) {
      return false;
    }
    if (row.toStateTemplateId !== undefined) {
      if (row.fromStateTemplateId === row.toStateTemplateId) return false;
      const pair = `${row.fromStateTemplateId}:${row.toStateTemplateId}`;
      if (pairs.has(pair)) return false;
      pairs.add(pair);
      covered.add(row.fromStateTemplateId);
      covered.add(row.toStateTemplateId);
    }
  }
  if (pairs.size > 0) {
    return (
      covered.size >= 2 &&
      transitions.length === covered.size * (covered.size - 1)
    );
  }
  return true;
}

export async function syncFlexibleDefaultWorkflowInTransaction(
  tx: Transaction,
  workspaceId: string,
  publishedBy: string | null = null,
): Promise<{ synced: boolean; versionNumber?: number }> {
  await lockWorkspaceDefaults(tx, workspaceId);
  const workflow = await readDefaultWorkflowByKey(tx, workspaceId);
  if (
    !workflow?.activeVersionId ||
    workflow.id !== defaultWorkflowId(workspaceId)
  )
    return { synced: false };

  const activeTemplates = await readActiveStateTemplates(tx, workspaceId);
  if (activeTemplates.length < 2) return { synced: false };

  const currentTransitions = await readWorkflowVersionTransitions(
    tx,
    workflow.activeVersionId,
  );
  if (!isUnrestrictedDefaultGraph(currentTransitions)) return { synced: false };

  const expectedCount = activeTemplates.length * (activeTemplates.length - 1);
  if (currentTransitions.length === expectedCount) {
    const existingPairs = new Set(
      currentTransitions.map(
        (row) => `${row.fromStateTemplateId ?? ""}:${row.toStateTemplateId}`,
      ),
    );
    const hasAllPairs = activeTemplates.every((from) =>
      activeTemplates.every(
        (to) => from.id === to.id || existingPairs.has(`${from.id}:${to.id}`),
      ),
    );
    if (hasAllPairs) return { synced: false };
  }

  const nextNumber = (await readMaxWorkflowVersionNumber(tx, workflow.id)) + 1;
  const versionId = `${workflow.id}-v${nextNumber}`;
  const transitions = buildFlexibleDefaultTransitions(
    activeTemplates,
    versionId,
  );
  const states: WorkflowState[] = activeTemplates.map((row) => ({
    id: asStateTemplateId(row.id),
    group: row.group as WorkflowState["group"],
  }));
  assertValid(states, transitions);

  await insertPublishedWorkflowVersion(tx, {
    id: versionId,
    workflowId: workflow.id,
    number: nextNumber,
    publishedBy,
  });
  await insertDefaultWorkflowEdges(
    tx,
    transitions.map((row) => ({ ...row, versionId })),
  );
  return { synced: true, versionNumber: nextNumber };
}
