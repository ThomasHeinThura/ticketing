import { HTTPException } from "hono/http-exception";
import type { AppendAuditLogInput } from "../../audit/audit-writer";
import db from "../../database";
import { appendAuditSavepoint } from "../../events/audit-savepoint";
import { databaseErrorCode } from "../../identity/grant-closure-retry";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../../instance/observability/audit-failure-notifier";
import type { ResolveIdentityInput } from "../../permissions/resolve-identity";
import { resolveIdentity } from "../../permissions/resolve-identity";
import { loadWorkflowCompatibilityFacts } from "../../project/state.repository";
import { analyzeProjectCompatibility } from "../../project/state-compatibility";
import {
  assertCallerHasCapability,
  type CapabilityCredential,
} from "../../utils/require-workspace-capability";
import {
  findWorkflowVersion,
  findWorkflowWorkspaceId,
  hasCompleteWorkflowProjectReach,
  listVersionStateTemplateIds,
  listVersionTransitions,
  lockReferencedStateTemplatesForShare,
  lockWorkflowForUpdate,
  lockWorkspaceForNoKeyUpdate,
  setActiveWorkflowVersion,
  stampVersionPublished,
} from "../repository";

/**
 * Publishes `number` for `workflowId`: stamps `published_at`/`published_by` on that
 * version and sets `workflow.active_version_id` to it (`WF-7`). Immutable once
 * published (`WF-6`): the stamp is written once, and re-publishing a published version is a
 * no-op that returns it unchanged (no stamp overwrite, no silent re-activation).
 *
 * Concurrency contract (`#1462`): READ COMMITTED, retried up to three times on
 * SQLSTATE `40001`/`40P01`, with a strict acyclic lock order — workspace
 * `FOR NO KEY UPDATE`, then workflow `FOR UPDATE`, then the referenced state
 * templates `FOR SHARE`. Every lock wait completes before ANY authoritative
 * read runs, so identity, reach, the version row, and the compatibility
 * projection all see one committed configuration — never a stale snapshot
 * assembled while the lock waits were still in flight. A first-time publish
 * refuses `409` when a referenced template was deleted, when a usable edge's
 * `schedule_transition` target is explicitly archived in an adopting project
 * (`workflow_version_scheduled_transition`), or when strict `WF-9` strands a
 * project (`workflow_version_strands_work_items`); retry exhaustion surfaces
 * `workflow_publish_conflict`. Refusals stay opaque — no project names, work
 * item keys, or hidden counts leak into global 409/403 messages.
 */
async function publishWorkflowVersion(
  identityInput: ResolveIdentityInput,
  workflowId: string,
  number: number,
  actor: Pick<
    AppendAuditLogInput,
    | "actorId"
    | "actorType"
    | "apiKeyId"
    | "impersonatorId"
    | "actorIp"
    | "userAgent"
    | "traceId"
  >,
  authorization: {
    userId: string | null;
    credential: CapabilityCredential;
  },
) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await db.transaction(
        async (tx) => {
          // Provisional discovery read only: it selects which rows the lock
          // waits below target. Every fact that decides authorization or
          // acceptance is re-read AFTER both lock waits complete.
          const preIdentity = await resolveIdentity(identityInput, tx);
          if (!preIdentity)
            throw new HTTPException(403, { message: "Forbidden" });
          const preWorkflow = await findWorkflowWorkspaceId(
            preIdentity,
            workflowId,
            tx,
          );
          if (!preWorkflow)
            throw new HTTPException(404, { message: "Workflow not found" });

          // The acyclic fence — workspace then workflow, always in this order.
          await lockWorkspaceForNoKeyUpdate(tx, preWorkflow.workspaceId);
          await lockWorkflowForUpdate(tx, workflowId);

          // Authoritative reads, each a separate statement issued only after
          // the lock waits above have returned.
          const identity = await resolveIdentity(identityInput, tx);
          if (!identity) throw new HTTPException(403, { message: "Forbidden" });
          const workflow = await findWorkflowWorkspaceId(
            identity,
            workflowId,
            tx,
          );
          if (!workflow)
            throw new HTTPException(404, { message: "Workflow not found" });
          const version = await findWorkflowVersion(
            identity,
            workflowId,
            number,
            tx,
          );
          if (!version) {
            throw new HTTPException(404, {
              message: "Workflow version not found",
            });
          }
          if (
            !(await hasCompleteWorkflowProjectReach(identity, workflowId, tx))
          ) {
            throw new HTTPException(403, {
              message: "Workflow project access required",
            });
          }
          // The middleware checked `workflow:manage` before the lock wait. Re-check the
          // live grant after the workspace/workflow locks so a downgrade committed while
          // this transaction waited cannot publish through its stale pre-lock authority.
          await assertCallerHasCapability(
            workflow.workspaceId,
            authorization.userId,
            "workflow:manage",
            authorization.credential,
            tx,
          );

          // Idempotent no-op for an already-published version — reached only
          // after the live auth and complete-reach checks pass. No stamp,
          // pointer, template-share, or audit writes.
          if (version.publishedAt !== null) {
            const transitions = await listVersionTransitions(
              identity,
              version.id,
              tx,
            );
            return {
              published: { ...version, transitions },
              auditFailed: false,
            };
          }

          const referencedTemplateIds = await listVersionStateTemplateIds(
            tx,
            version.id,
          );
          if (referencedTemplateIds.length > 0) {
            const lockedTemplateCount =
              await lockReferencedStateTemplatesForShare(
                tx,
                workflow.workspaceId,
                referencedTemplateIds,
              );
            if (lockedTemplateCount !== referencedTemplateIds.length) {
              throw new HTTPException(409, {
                message: "workflow_state_template_deleted",
              });
            }
          }

          // Strict WF-9 over the candidate graph: every workspace project is an
          // adopting project; the analyzer runs once per project per bound type
          // class of THIS workflow (a workflow with no bound types has no
          // compatibility assertions at all).
          const facts = await loadWorkflowCompatibilityFacts(tx, {
            workspaceId: workflow.workspaceId,
            versionId: version.id,
          });
          let strandsWorkItems = false;
          let scheduledTransition = false;
          for (const projectFacts of facts.projects.values()) {
            for (const { analysis } of analyzeProjectCompatibility(
              facts,
              projectFacts,
              { workflowId },
            )) {
              if (analysis.archivedScheduledTargets.length > 0)
                scheduledTransition = true;
              if (
                analysis.deadEndTemplateIds.length > 0 ||
                analysis.invalidOccupiedTemplateIds.length > 0 ||
                analysis.defaultMissing ||
                !analysis.canCreateFromDefault
              )
                strandsWorkItems = true;
              if (scheduledTransition && strandsWorkItems) break;
            }
            if (scheduledTransition && strandsWorkItems) break;
          }
          if (scheduledTransition) {
            throw new HTTPException(409, {
              message: "workflow_version_scheduled_transition",
            });
          }
          if (strandsWorkItems) {
            throw new HTTPException(409, {
              message: "workflow_version_strands_work_items",
            });
          }

          const published = await stampVersionPublished(
            tx,
            version.id,
            identity.personId,
          );
          if (!published)
            throw new HTTPException(404, {
              message: "Workflow version not found",
            });
          await setActiveWorkflowVersion(tx, workflowId, version.id);
          const auditFailed = await appendAuditSavepoint(tx, {
            ...actor,
            workspaceId: workflow.workspaceId,
            action: "workflow.version_published",
            entityType: "workflow",
            entityId: workflowId,
            after: {
              versionId: version.id,
              changedFields: ["activeVersion"],
            },
          });
          const transitions = await listVersionTransitions(
            identity,
            version.id,
            tx,
          );
          return { published: { ...published, transitions }, auditFailed };
        },
        { isolationLevel: "read committed" },
      );
      if (result.auditFailed)
        await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
      return result.published;
    } catch (error) {
      const code = databaseErrorCode(error);
      if (code !== "40001" && code !== "40P01") throw error;
      if (attempt === 2) {
        throw new HTTPException(409, {
          message: "workflow_publish_conflict",
        });
      }
    }
  }
  throw new Error("Workflow publication transaction exhausted its retries");
}

export default publishWorkflowVersion;
