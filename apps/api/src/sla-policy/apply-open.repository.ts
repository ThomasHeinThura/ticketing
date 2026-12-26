import { createHash } from "node:crypto";
import { createId } from "@paralleldrive/cuid2";
import type { ResolvedIdentity } from "@taskdesk/permissions";
import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../audit/audit-writer";
import db from "../database";
import type { Executor, Transaction } from "../database/executor";
import { currentProjectReachPredicate } from "../database/repositories/identity-scope.repository";
import { workItemSlaCacheTable, workItemTable } from "../database/schema";
import {
  projectsWithFeatureEnabled,
  workspaceFeatureEnabled,
} from "../feature-flag/enforce";
import { acquireFlagWriteLock } from "../feature-flag/repository";
import type { IdempotentWriteReservation } from "../middleware/idempotency";
import { completeIdempotentWrite } from "../middleware/idempotency.repository";
import {
  assertCallerHasCapability,
  type CapabilityCredential,
} from "../utils/require-workspace-capability";
import { runWithParentWriteDeadlockRetry } from "../work-item/parent-write-deadlock-retry";
import { lockWorkspaceRoleAssignment } from "../workspace/workspace-role-assignment.repository";
import {
  evaluateStoredWorkItemSla,
  type SlaEvaluationPolicyCache,
} from "./evaluation";
import type { PolicyActor } from "./repository";

function reach(identity: ResolvedIdentity, executor: Executor) {
  return (
    currentProjectReachPredicate(
      identity,
      sql`p.id`,
      sql`p.workspace_id`,
      sql`p.organisation_id`,
      executor,
    ) ?? sql`false`
  );
}

/** The scope a receipt was computed for: an explicit project's live reach and the SLA-enabled set. */
function scopeHash(projectExists: boolean, enabled: readonly string[]) {
  return createHash("sha256")
    .update(JSON.stringify({ projectExists, enabled: [...enabled].sort() }))
    .digest("hex");
}

type Input = {
  workspaceId: string;
  projectId?: string;
  dryRun: boolean;
  limit: number;
  identity: ResolvedIdentity;
  actor: PolicyActor;
  credential: CapabilityCredential;
  reservation?: IdempotentWriteReservation;
};

// Items with the policy that binds them: type override -> original request type -> project -> workspace.
const ITEMS = sql`FROM work_item w JOIN project p ON p.id = w.project_id
  JOIN workspace ws ON ws.id = p.workspace_id JOIN state s ON s.id = w.state_id
  JOIN state_template st ON st.id = s.state_template_id LEFT JOIN work_item_type wt ON wt.id = w.type_id
  LEFT JOIN LATERAL (SELECT rtv.sla_policy_id FROM submission sub JOIN request_type_version rtv ON rtv.id = sub.request_type_version_id
    WHERE sub.work_item_id = w.id AND sub.state <> 'duplicate' ORDER BY sub.created_at, sub.id LIMIT 1) req ON true`;
const POLICY_ID = sql`COALESCE(wt.sla_policy_id, req.sla_policy_id,
  CASE WHEN p.sla_policy_mode = 'override' THEN p.sla_policy_id ELSE ws.default_sla_policy_id END)`;

/** The published version of the bound policy that is effective at the one instant `now`. */
function effectiveVersion(now: Date, policyIds?: readonly string[]) {
  return sql`LEFT JOIN LATERAL (SELECT v.id FROM sla_policy_version v WHERE v.workspace_id = w.workspace_id
    AND v.policy_id = ${POLICY_ID} ${policyIds ? sql`AND v.policy_id = ANY(${sql.param([...policyIds])}::text[])` : sql``}
    AND v.effective_from IS NOT NULL AND v.effective_from <= ${now.toISOString()}::timestamptz
    ORDER BY v.effective_from DESC, v.number DESC LIMIT 1) version ON true`;
}

async function applyOnce(input: Input) {
  const { workspaceId, projectId, identity, dryRun } = input;
  const run = async (tx: Transaction) => {
    // Lock order: workspace role/membership -> caller's teams (by id) -> projects (by id) -> flag
    // writes -> work items (by id) -> policies (by id). Project and workflow writers take project
    // before work item, so the order never inverts against them; the advisory locks fence role and
    // flag writers, and the team locks fence team-membership writers.
    if (!dryRun) {
      await lockWorkspaceRoleAssignment(tx, workspaceId);
      await tx.execute(sql`SELECT t.id FROM team t JOIN team_member tm ON tm.team_id = t.id
        WHERE t.workspace_id = ${workspaceId} AND tm.user_id = ${identity.userId}
        ORDER BY t.id FOR SHARE OF t`);
    }
    const projects = await tx.execute<{
      id: string;
    }>(sql`SELECT p.id FROM project p WHERE p.workspace_id = ${workspaceId}
      AND p.deleted_at IS NULL AND p.archived_at IS NULL AND ${reach(identity, tx)}
      AND ${projectId ? sql`p.id = ${projectId}` : sql`true`} ORDER BY p.id ${dryRun ? sql`` : sql`FOR SHARE OF p`}`);
    if (projectId && !projects.rows.length)
      throw new HTTPException(404, { message: "Project not found" });
    if (!dryRun) await acquireFlagWriteLock(tx);
    await assertCallerHasCapability(
      workspaceId,
      input.actor.actorId,
      "sla_policy:manage",
      input.credential,
      tx,
    );
    if (!(await workspaceFeatureEnabled("feature.sla", workspaceId, tx)))
      throw new HTTPException(404, { message: "Not found" });
    const enabled = [
      ...(await projectsWithFeatureEnabled(
        "feature.sla",
        projects.rows.map((p) => p.id),
        tx,
      )),
    ];
    const live = sql`w.workspace_id = ${workspaceId} AND w.deleted_at IS NULL AND w.archived_at IS NULL
      AND w.resolved_at IS NULL AND w.sla_policy_version_id IS NULL AND p.deleted_at IS NULL
      AND p.archived_at IS NULL AND st."group" NOT IN ('completed', 'cancelled') AND ${reach(identity, tx)}
      AND p.id = ANY(${sql.param(enabled)}::text[])`;
    const candidates = await tx.execute<{ id: string; policy_id: string }>(
      sql`SELECT w.id, ${POLICY_ID} AS policy_id ${ITEMS} WHERE ${live} AND ${POLICY_ID} IS NOT NULL
        AND EXISTS (SELECT 1 FROM sla_policy_version v WHERE v.workspace_id = w.workspace_id
          AND v.policy_id = ${POLICY_ID} AND v.effective_from IS NOT NULL)
        ORDER BY w.id LIMIT ${input.limit} ${dryRun ? sql`` : sql`FOR UPDATE OF w`}`,
    );
    const policyIds = [
      ...new Set(candidates.rows.map((row) => row.policy_id)),
    ].sort();
    if (!dryRun && policyIds.length)
      await tx.execute(
        sql`SELECT id FROM sla_policy WHERE workspace_id = ${workspaceId}
          AND id = ANY(${sql.param(policyIds)}::text[]) ORDER BY id FOR SHARE`,
      );
    // One database instant selects every version and starts every clock of this batch.
    const clock = await tx.execute<{ now: string }>(
      sql`SELECT date_trunc('milliseconds', clock_timestamp())::text AS now`,
    );
    const now = new Date(clock.rows[0]?.now ?? "");
    if (Number.isNaN(now.getTime()))
      throw new Error("Database clock unavailable");
    const versions = await tx.execute<{
      id: string;
      project_id: string;
      version_id: string;
    }>(
      sql`SELECT w.id, p.id AS project_id, version.id AS version_id ${ITEMS} ${effectiveVersion(now, policyIds)}
        WHERE ${live} AND w.id = ANY(${sql.param(candidates.rows.map((row) => row.id))}::text[])
          AND version.id IS NOT NULL ORDER BY w.id`,
    );
    const appliedProjects = new Set<string>();
    const appliedItemIds: string[] = [];
    const policyCache: SlaEvaluationPolicyCache = new Map();
    for (const row of dryRun ? [] : versions.rows) {
      const [updated] = await tx
        .update(workItemTable)
        .set({
          slaPolicyVersionId: row.version_id,
          slaStartedAt: now,
          version: sql`${workItemTable.version} + 1`,
          // Starting a clock is not an edit: it must not make the item look touched.
          updatedAt: sql`${workItemTable.updatedAt}`,
        })
        .where(
          and(
            eq(workItemTable.id, row.id),
            sql`${workItemTable.slaPolicyVersionId} IS NULL`,
            // Reach is re-read by the write itself: it may be gone since the selection.
            sql`EXISTS (SELECT 1 FROM project p WHERE p.id = ${workItemTable.projectId}
              AND p.workspace_id = ${workspaceId} AND p.deleted_at IS NULL
              AND p.archived_at IS NULL AND ${reach(identity, tx)})`,
          ),
        )
        .returning();
      if (!updated) continue;
      const { metrics } = await evaluateStoredWorkItemSla(
        tx,
        row.id,
        now,
        updated,
        policyCache,
      );
      for (const metric of metrics)
        await tx
          .insert(workItemSlaCacheTable)
          .values({
            workItemId: row.id,
            metric: metric.metric,
            state: metric.state,
            dueAt: metric.dueAt,
            computedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              workItemSlaCacheTable.workItemId,
              workItemSlaCacheTable.metric,
            ],
            set: { state: metric.state, dueAt: metric.dueAt, computedAt: now },
          });
      appliedProjects.add(row.project_id);
      appliedItemIds.push(row.id);
    }
    if (dryRun)
      for (const row of versions.rows) appliedProjects.add(row.project_id);
    const eligibleCount = dryRun ? versions.rows.length : appliedItemIds.length;
    const appliedCount = dryRun ? 0 : appliedItemIds.length;
    if (appliedCount > 0) {
      const projectIds = [...appliedProjects].sort();
      await appendAuditLog(tx, {
        actorId: input.actor.actorId,
        actorType: input.actor.actorType,
        apiKeyId: input.actor.apiKeyId,
        workspaceId,
        // A single-project batch belongs to that project's audit scope; a mixed batch stays
        // workspace-level and is shown only to readers who reach every project it names.
        projectId: projectIds.length === 1 ? projectIds[0] : null,
        action: "sla_policy.applied_to_open_items",
        entityType: "workspace",
        entityId: workspaceId,
        after: {
          batchRunId: createId(),
          batchIndex: 0,
          appliedCount,
          projectCount: projectIds.length,
          projectIds,
          workItemIds: [...appliedItemIds].sort(),
          projectId: projectId ?? null,
        },
      });
    }
    // What is left in the live authorised scope after this batch, never a subtraction.
    const left = await tx.execute<{ eligible: string; skipped: string }>(
      sql`SELECT count(*) FILTER (WHERE version.id IS NOT NULL) AS eligible,
        count(*) FILTER (WHERE version.id IS NULL) AS skipped ${ITEMS} ${effectiveVersion(now)} WHERE ${live}`,
    );
    const remainingCount = Math.max(
      0,
      Number(left.rows[0]?.eligible ?? 0) - (dryRun ? eligibleCount : 0),
    );
    const response = {
      dryRun,
      eligibleCount,
      appliedCount,
      projectCount: appliedProjects.size,
      skippedNoPolicyCount: Number(left.rows[0]?.skipped ?? 0),
      remainingCount,
      hasMore: remainingCount > 0,
    };
    await completeIdempotentWrite(tx, input.reservation, {
      ...response,
      _scopeHash: scopeHash(true, enabled),
    });
    return response;
  };
  // A preview takes no locks, so its selection and totals must share one snapshot.
  return db.transaction(
    run,
    dryRun ? { isolationLevel: "repeatable read" } : undefined,
  );
}

export const applyOpenSla = (input: Input) =>
  runWithParentWriteDeadlockRetry(() => applyOnce(input));

export async function replayScopeMatches(
  workspaceId: string,
  projectId: string | undefined,
  expectedHash: string,
  identity: ResolvedIdentity,
) {
  const rows = await db.execute<{
    id: string;
  }>(sql`SELECT p.id FROM project p WHERE p.workspace_id = ${workspaceId}
    AND p.deleted_at IS NULL AND p.archived_at IS NULL AND ${reach(identity, db)}
    AND ${projectId ? sql`p.id = ${projectId}` : sql`true`} ORDER BY p.id`);
  // An explicit project that is no longer live and reachable never replays, even when it
  // had no SLA-enabled project to begin with: a fresh request would be refused.
  if (projectId && !rows.rows.length) return false;
  const enabled = await projectsWithFeatureEnabled(
    "feature.sla",
    rows.rows.map((row) => row.id),
  );
  return scopeHash(true, [...enabled]) === expectedHash;
}
