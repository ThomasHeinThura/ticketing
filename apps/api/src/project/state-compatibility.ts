import {
  analyzeProjectWorkflow,
  newlyIntroducedProjectWorkflowViolations,
  type ProjectWorkflowAnalysis,
  type ProjectWorkflowViolation,
  type StateTemplateId,
} from "@taskdesk/domain";
import { HTTPException } from "hono/http-exception";
import {
  compatibilityBindingKey,
  type ProjectCompatibilityFacts,
  type WorkflowCompatibilityFacts,
} from "./state.repository";

/**
 * The concrete-state projection a state edit produces, substituted for the
 * project's live facts when comparing before/after (`#1462`): every field is a
 * template-level set — the workspace template sets (`enabledTemplateIds`,
 * `nonDeletedTemplateIds`) and the occupancy roots stay the caller's live
 * `facts`, so "after" means "the same project with these concrete states".
 */
export interface CompatibilityAfterProjection {
  activeAdoptedTemplateIds: readonly StateTemplateId[];
  explicitArchivedConcreteTemplateIds: readonly StateTemplateId[];
  defaultTemplateId: StateTemplateId | null;
  /** Workspace template-set override — a state-template toggle changes this while leaving the project's concrete rows untouched. */
  enabledTemplateIds?: ReadonlySet<StateTemplateId>;
}

export interface BoundTypeAnalysis {
  workflowId: string;
  isChange: boolean;
  isSeededUnrestrictedDefault: boolean;
  analysis: ProjectWorkflowAnalysis;
}

/**
 * Runs `analyzeProjectWorkflow` for one project once per bound type class —
 * optionally restricted to a single `workflowId` (publish checks only the
 * workflow being published; state edits must check every bound workflow) — and
 * optionally against an `adopted` projection other than the project's live
 * concrete states (the "after" side of a before/after delta).
 */
export function analyzeProjectCompatibility(
  facts: WorkflowCompatibilityFacts,
  project: ProjectCompatibilityFacts,
  options?: {
    workflowId?: string;
    adopted?: CompatibilityAfterProjection;
  },
): BoundTypeAnalysis[] {
  const bindings = facts.boundWorkflowTypes.filter(
    (bound) =>
      options?.workflowId === undefined ||
      bound.workflowId === options.workflowId,
  );
  const adopted = options?.adopted ?? {
    activeAdoptedTemplateIds: project.activeAdoptedTemplateIds,
    explicitArchivedConcreteTemplateIds:
      project.explicitArchivedConcreteTemplateIds,
    defaultTemplateId: project.defaultTemplateId,
  };
  return bindings.map((bound) => ({
    workflowId: bound.workflowId,
    isChange: bound.isChange,
    isSeededUnrestrictedDefault: bound.isSeededUnrestrictedDefault,
    analysis: analyzeProjectWorkflow({
      activeAdoptedTemplateIds: adopted.activeAdoptedTemplateIds,
      explicitArchivedConcreteTemplateIds:
        adopted.explicitArchivedConcreteTemplateIds,
      enabledTemplateIds: [
        ...(adopted.enabledTemplateIds ?? facts.enabledTemplateIds),
      ],
      nonDeletedTemplateIds: [...facts.nonDeletedTemplateIds],
      defaultTemplateId: adopted.defaultTemplateId,
      occupiedTemplateIds: [
        ...(project.occupiedByBinding.get(
          compatibilityBindingKey(bound.workflowId, bound.isChange),
        ) ?? []),
      ],
      isChangeType: bound.isChange,
      edges: facts.edgesByWorkflow.get(bound.workflowId) ?? [],
    }),
  }));
}

export interface BoundTypeDelta {
  workflowId: string;
  isChange: boolean;
  violations: ProjectWorkflowViolation[];
}

/**
 * The before/after strict-`WF-9` delta behind every project/workspace state
 * edit (`#1462`): live facts vs the projected `after` concrete states, per
 * bound type, keeping only violations the edit introduces.
 */
export function projectWorkflowDeltaViolations(
  facts: WorkflowCompatibilityFacts,
  project: ProjectCompatibilityFacts,
  after: CompatibilityAfterProjection,
  options?: {
    /**
     * Set only by workspace state-template toggles (`project-settings.ts`),
     * where the workspace maintains the seeded unrestricted flexible default
     * mesh automatically after the edit. Per-project archive/state edits keep
     * strict checks on that workflow so removing a project's last exit still
     * refuses (`project_state_workflow_required`).
     */
    skipSeededUnrestrictedDefault?: boolean;
  },
): BoundTypeDelta[] {
  const before = analyzeProjectCompatibility(facts, project);
  const afterAnalyses = analyzeProjectCompatibility(facts, project, {
    adopted: after,
  });
  const deltas: BoundTypeDelta[] = [];
  for (const [index, bound] of before.entries()) {
    if (
      options?.skipSeededUnrestrictedDefault &&
      bound.isSeededUnrestrictedDefault
    ) {
      continue;
    }
    const violations = newlyIntroducedProjectWorkflowViolations(
      bound.analysis,
      // Both lists are produced from the same bindings in the same order.
      (afterAnalyses[index] as BoundTypeAnalysis).analysis,
    );
    if (violations.length > 0) {
      deltas.push({
        workflowId: bound.workflowId,
        isChange: bound.isChange,
        violations,
      });
    }
  }
  return deltas;
}

/**
 * Maps the delta into the caller's two conflict codes (`#1462`): any
 * non-schedule-target violation — a newly reachable dead end, an invalid
 * occupied reference, a missing default, a broken creation path — refuses with
 * `workflowRequired`; a `schedule_transition` effect that would newly point at
 * an explicitly archived concrete state refuses with `scheduledTransition`.
 * Stranded-workflow conflicts are reported first, matching the pre-#1462 check
 * order on the project-state archive path.
 */
export function assertNoDeltaViolations(
  deltas: BoundTypeDelta[],
  codes: { workflowRequired: string; scheduledTransition: string },
): void {
  if (
    deltas.some((delta) =>
      delta.violations.some(
        (violation) => violation.kind !== "archived_scheduled_target",
      ),
    )
  ) {
    throw new HTTPException(409, { message: codes.workflowRequired });
  }
  if (
    deltas.some((delta) =>
      delta.violations.some(
        (violation) => violation.kind === "archived_scheduled_target",
      ),
    )
  ) {
    throw new HTTPException(409, { message: codes.scheduledTransition });
  }
}
