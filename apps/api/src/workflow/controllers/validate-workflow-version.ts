import {
  asStateTemplateId,
  noOutboundStateIds,
  rolesWithNoLegalTransition,
  type StateTemplateId,
  unreachableStates,
  validateProjectStateSelection,
  type WorkflowState,
  type WorkflowTransition,
} from "@taskdesk/domain";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import type { ResolveIdentityInput } from "../../permissions/resolve-identity";
import { resolveIdentity } from "../../permissions/resolve-identity";
import {
  listLiveWorkItemKeysForTemplateIds,
  loadWorkflowCompatibilityFacts,
  type ProjectCompatibilityFacts,
} from "../../project/state.repository";
import { analyzeProjectCompatibility } from "../../project/state-compatibility";
import { listLiveProjectReachFacts } from "../../user-preference/repository";
import {
  findWorkflowVersionId,
  findWorkflowWorkspaceId,
  hasCompleteWorkflowProjectReach,
  listActiveWorkflowWorkspaceUserIds,
  listReferenceableRoleIds,
  listStateTemplates,
  listVersionTransitions,
} from "../repository";

export type WorkflowVersionProjectValidation = {
  projectId: string;
  deleted: boolean;
  valid: boolean;
  errors: string[];
  refusedStateTemplateIds: string[];
  stuckWorkItemKeys: string[];
};

export type WorkflowVersionValidationResult = {
  valid: boolean;
  affected: { people: number; workItems: number; projects: number };
  unreachableStateTemplateIds: string[];
  noOutboundStateTemplateIds: string[];
  rolesWithNoLegalTransition: string[];
  projects: WorkflowVersionProjectValidation[];
};

/**
 * `POST /api/workflows/{id}/versions/{n}/validate` (`workflows.md` § Screens, "Workflow
 * editor" validation panel). A thin wrapper: every check below is `packages/domain`'s
 * own, already-tested pure function -- this route only loads the facts and reports what
 * they find, the same "declared target, real runtime check" split
 * `create-workflow-version.ts` already uses for `validateWorkflowVersion`.
 *
 * WF-9 requires complete access to the existing adopting-project set. The repository
 * checks that set with a scalar SQL refusal query before returning any project/item data.
 */
export async function validateWorkflowVersion(
  identityInput: ResolveIdentityInput,
  workflowId: string,
  number: number,
): Promise<WorkflowVersionValidationResult> {
  return db.transaction(
    async (tx) => {
      const identity = await resolveIdentity(identityInput, tx);
      if (!identity) throw new HTTPException(403, { message: "Forbidden" });
      const workflow = await findWorkflowWorkspaceId(identity, workflowId, tx);
      if (!workflow) {
        throw new HTTPException(404, { message: "Workflow not found" });
      }

      const version = await findWorkflowVersionId(
        identity,
        workflowId,
        number,
        tx,
      );
      if (!version) {
        throw new HTTPException(404, { message: "Workflow version not found" });
      }

      if (!(await hasCompleteWorkflowProjectReach(identity, workflowId, tx))) {
        throw new HTTPException(403, {
          message: "Workflow project access required",
        });
      }

      const templateRows = await listStateTemplates(
        identity,
        workflow.workspaceId,
        tx,
      );
      const states: WorkflowState[] = templateRows.map((row) => ({
        id: asStateTemplateId(row.id),
        group: row.group as WorkflowState["group"],
      }));

      const transitionRows = await listVersionTransitions(
        identity,
        version.id,
        tx,
      );
      const transitions: WorkflowTransition[] = transitionRows.map((row) => ({
        id: row.id,
        fromStateTemplateId:
          row.fromStateTemplateId === null
            ? null
            : asStateTemplateId(row.fromStateTemplateId),
        toStateTemplateId: asStateTemplateId(row.toStateTemplateId),
        roleId: row.roleId,
        notePolicy: row.notePolicy as WorkflowTransition["notePolicy"],
        noteVisibility:
          row.noteVisibility as WorkflowTransition["noteVisibility"],
        requiresApproval: row.requiresApproval,
        approvalPolicy:
          row.approvalPolicy as WorkflowTransition["approvalPolicy"],
        requiresCab: row.requiresCab,
        isReopen: row.isReopen,
        guards: row.guards as WorkflowTransition["guards"],
        effects: row.effects as WorkflowTransition["effects"],
      }));

      const roleRows = await listReferenceableRoleIds(
        identity,
        workflow.workspaceId,
        tx,
      );
      const roleIds = roleRows.map((r) => r.id);

      const noOutboundIds = noOutboundStateIds(states, transitions);

      const projects: WorkflowVersionProjectValidation[] = [];
      let unreachableIds: StateTemplateId[] = [];

      // WF-9's adopting-project set is every project in this workflow's workspace,
      // including projects with no work items and archived projects — the same set
      // `hasCompleteWorkflowProjectReach` just certified. One batched read supplies
      // every project's concrete states, defaults and live occupancy plus the
      // candidate version's edges, so the per-project loop below runs no queries.
      const facts = await loadWorkflowCompatibilityFacts(tx, {
        workspaceId: workflow.workspaceId,
        versionId: version.id,
      });
      const projectIds = [...facts.projects.keys()];
      let affectedWorkItems = 0;

      if (projectIds.length > 0) {
        // Every adopting project's own default state's TEMPLATE -- `unreachableStates`'
        // own `initialStateIds` argument (WF-9's own reasoning: reachability is checked
        // from wherever a new work item can actually start, across every project, not one
        // arbitrary project).
        const initialStateIds = [
          ...new Set(
            [...facts.projects.values()].flatMap((project) =>
              project.defaultTemplateId === null
                ? []
                : [project.defaultTemplateId],
            ),
          ),
        ];
        unreachableIds = unreachableStates(
          states,
          transitions,
          initialStateIds,
        );

        type PendingProjectValidation = {
          projectFacts: ProjectCompatibilityFacts;
          projectResult: ReturnType<typeof validateProjectStateSelection>;
          errors: Set<string>;
          refused: Set<StateTemplateId>;
          publishBlocked: boolean;
          stuckRequests: Array<{
            workflowId: string;
            isChange: boolean;
            templateIds: StateTemplateId[];
          }>;
        };
        const pendingProjects: PendingProjectValidation[] = [];
        const stuckTemplateIds = new Set<StateTemplateId>();
        for (const projectFacts of facts.projects.values()) {
          const enabledStateIds = projectFacts.activeAdoptedTemplateIds;
          const projectResult = validateProjectStateSelection(
            transitions,
            enabledStateIds,
            projectFacts.defaultTemplateId,
          );
          affectedWorkItems += projectFacts.liveWorkItemCount;

          // #1462: the same strict-WF-9 findings that block publication — a
          // reachable dead end (occupied or not), a stranded occupied reference,
          // a missing/unusable default, or a usable edge whose
          // schedule_transition target this project has archived — reported in
          // the same `errors`/`refusedStateTemplateIds`/`stuckWorkItemKeys`
          // fields, alongside the existing advisory diagnostics.
          const errors = new Set(projectResult.errors);
          const refused = new Set<StateTemplateId>(
            projectResult.refusedStateIds,
          );
          let publishBlocked = false;
          const stuckRequests: PendingProjectValidation["stuckRequests"] = [];
          for (const bound of analyzeProjectCompatibility(facts, projectFacts, {
            workflowId,
          })) {
            const { analysis } = bound;
            for (const id of analysis.deadEndTemplateIds) refused.add(id);
            for (const id of analysis.invalidOccupiedTemplateIds)
              refused.add(id);
            const stuckTemplates = [
              ...new Set([
                ...analysis.deadEndTemplateIds,
                ...analysis.invalidOccupiedTemplateIds,
              ]),
            ];
            if (stuckTemplates.length > 0) {
              stuckRequests.push({
                workflowId: bound.workflowId,
                isChange: bound.isChange,
                templateIds: stuckTemplates,
              });
              for (const templateId of stuckTemplates)
                stuckTemplateIds.add(templateId);
            }
            if (analysis.deadEndTemplateIds.length > 0) {
              publishBlocked = true;
              errors.add(
                "reachable states would have no usable outbound transition",
              );
            }
            if (analysis.invalidOccupiedTemplateIds.length > 0) {
              publishBlocked = true;
              errors.add(
                "occupied states no longer resolve to an active project state",
              );
            }
            if (analysis.defaultMissing) {
              publishBlocked = true;
              if (!projectResult.errors.includes("no default state selected")) {
                errors.add("the project has no usable default state");
              }
            } else if (!analysis.canCreateFromDefault) {
              publishBlocked = true;
              errors.add(
                "new work items cannot leave the project's default state",
              );
            }
            if (analysis.archivedScheduledTargets.length > 0) {
              publishBlocked = true;
              errors.add(
                "a usable transition's schedule_transition target is archived in this project",
              );
            }
          }
          pendingProjects.push({
            projectFacts,
            projectResult,
            errors,
            refused,
            publishBlocked,
            stuckRequests,
          });
        }

        // Read item keys only for templates the analysis proved stuck. Publish
        // and state-edit checks never load keys at all; this preview needs them
        // so the dialog can link the exact affected work items.
        const keyRows = await listLiveWorkItemKeysForTemplateIds(tx, {
          workspaceId: workflow.workspaceId,
          templateIds: [...stuckTemplateIds],
        });
        const keysByStuckFact = new Map<string, string[]>();
        for (const row of keyRows) {
          if (row.workflowId === null) continue;
          const factKey = JSON.stringify([
            row.projectId,
            row.workflowId,
            Boolean(row.isChange),
            row.templateId,
          ]);
          const keys = keysByStuckFact.get(factKey) ?? [];
          keys.push(row.key);
          keysByStuckFact.set(factKey, keys);
        }
        for (const pending of pendingProjects) {
          const stuckWorkItemKeys = new Set<string>();
          for (const request of pending.stuckRequests) {
            for (const templateId of request.templateIds) {
              const keys =
                keysByStuckFact.get(
                  JSON.stringify([
                    pending.projectFacts.projectId,
                    request.workflowId,
                    request.isChange,
                    templateId,
                  ]),
                ) ?? [];
              for (const key of keys) stuckWorkItemKeys.add(key);
            }
          }
          projects.push({
            projectId: pending.projectFacts.projectId,
            deleted: pending.projectFacts.deletedAt !== null,
            valid:
              pending.projectResult.valid &&
              stuckWorkItemKeys.size === 0 &&
              !pending.publishBlocked,
            errors: [...pending.errors],
            refusedStateTemplateIds: [...pending.refused],
            stuckWorkItemKeys: [...stuckWorkItemKeys],
          });
        }
      }

      const roleIdsWithNoLegalTransition = rolesWithNoLegalTransition(
        transitions,
        roleIds,
      );

      const valid =
        unreachableIds.length === 0 &&
        noOutboundIds.length === 0 &&
        roleIdsWithNoLegalTransition.length === 0 &&
        projects.every((p) => p.valid);

      const candidateProjectIds = projectIds;
      const activeStaffUserIds = await listActiveWorkflowWorkspaceUserIds(
        tx,
        workflow.workspaceId,
      );
      const affectedPeople = new Set<string>();
      for (const userId of activeStaffUserIds) {
        const candidate = await resolveIdentity(
          { userId, credential: "session" },
          tx,
        );
        if (candidate?.side !== "staff") continue;
        const reachable = await listLiveProjectReachFacts(
          candidate,
          candidateProjectIds,
          tx,
        );
        if (reachable.length > 0) affectedPeople.add(candidate.personId);
      }

      return {
        valid,
        affected: {
          people: affectedPeople.size,
          workItems: affectedWorkItems,
          projects: projectIds.length,
        },
        unreachableStateTemplateIds: unreachableIds,
        noOutboundStateTemplateIds: noOutboundIds,
        rolesWithNoLegalTransition: roleIdsWithNoLegalTransition,
        projects,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export default validateWorkflowVersion;
