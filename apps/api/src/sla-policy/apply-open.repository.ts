import { createHash } from "node:crypto";
import { createId } from "@paralleldrive/cuid2";
import type { ResolvedIdentity } from "@taskdesk/permissions";
import { and, eq, inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../audit/audit-writer";
import db from "../database";
import type { Executor } from "../database/executor";
import { currentProjectReachPredicate } from "../database/repositories/identity-scope.repository";
import {
  projectTable,
  workItemSlaCacheTable,
  workItemTable,
} from "../database/schema";
import {
  projectFeatureEnabled,
  projectsWithFeatureEnabled,
} from "../feature-flag/enforce";
import type { IdempotentWriteReservation } from "../middleware/idempotency";
import { completeIdempotentWrite } from "../middleware/idempotency.repository";
import {
  assertCallerHasCapability,
  type CapabilityCredential,
} from "../utils/require-workspace-capability";
import { evaluateStoredWorkItemSla } from "./evaluation";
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

function scopeHash(ids: readonly string[]) {
  return createHash("sha256")
    .update(JSON.stringify([...ids].sort()))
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

export async function applyOpenSla(input: Input) {
  const { workspaceId, projectId, identity } = input;
  return db.transaction(async (tx) => {
    const projects = await tx.execute<{
      id: string;
    }>(sql`SELECT p.id FROM project p WHERE p.workspace_id = ${workspaceId}
      AND p.deleted_at IS NULL AND p.archived_at IS NULL AND ${reach(identity, tx)}
      AND ${projectId ? sql`p.id = ${projectId}` : sql`true`} ORDER BY p.id`);
    if (projectId && !projects.rows.length)
      throw new HTTPException(404, { message: "Project not found" });
    const enabled = [
      ...(await projectsWithFeatureEnabled(
        "feature.sla",
        projects.rows.map((p) => p.id),
        tx,
      )),
    ];
    const scope = sql`FROM work_item w JOIN project p ON p.id = w.project_id
      JOIN workspace ws ON ws.id = p.workspace_id JOIN state s ON s.id = w.state_id
      JOIN state_template st ON st.id = s.state_template_id LEFT JOIN work_item_type wt ON wt.id = w.type_id
      LEFT JOIN LATERAL (SELECT rtv.sla_policy_id FROM submission sub JOIN request_type_version rtv ON rtv.id = sub.request_type_version_id
        WHERE sub.work_item_id = w.id AND sub.state <> 'duplicate' ORDER BY sub.created_at, sub.id LIMIT 1) req ON true
      LEFT JOIN LATERAL (SELECT v.id FROM sla_policy_version v WHERE v.workspace_id = w.workspace_id
        AND v.policy_id = COALESCE(wt.sla_policy_id, req.sla_policy_id,
          CASE WHEN p.sla_policy_mode = 'override' THEN p.sla_policy_id ELSE ws.default_sla_policy_id END)
        AND v.effective_from IS NOT NULL AND v.effective_from <= date_trunc('milliseconds', clock_timestamp())
        ORDER BY v.effective_from DESC, v.number DESC LIMIT 1) version ON true
      WHERE w.workspace_id = ${workspaceId} AND w.deleted_at IS NULL AND w.archived_at IS NULL AND w.resolved_at IS NULL
        AND w.sla_policy_version_id IS NULL AND p.deleted_at IS NULL AND p.archived_at IS NULL
        AND st."group" NOT IN ('completed', 'cancelled') AND ${reach(identity, tx)}
        AND p.id = ANY(${sql.param(enabled)}::text[])`;
    const count = await tx.execute<{
      eligible: string;
      skipped: string;
    }>(sql`SELECT count(*) FILTER (WHERE version.id IS NOT NULL) AS eligible,
      count(*) FILTER (WHERE version.id IS NULL) AS skipped ${scope}`);
    const total = Number(count.rows[0]?.eligible ?? 0);
    const skippedNoPolicyCount = Number(count.rows[0]?.skipped ?? 0);
    const candidates = await tx.execute<{
      id: string;
      project_id: string;
    }>(sql`SELECT w.id, w.project_id ${scope}
      AND version.id IS NOT NULL ORDER BY w.id LIMIT ${input.limit} ${input.dryRun ? sql`` : sql`FOR UPDATE OF w`}`);
    const ids = candidates.rows.map((row) => row.id);
    const selectedProjectIds = [
      ...new Set(candidates.rows.map((row) => row.project_id)),
    ].sort();
    if (!input.dryRun && selectedProjectIds.length)
      await tx
        .select({ id: projectTable.id })
        .from(projectTable)
        .where(inArray(projectTable.id, selectedProjectIds))
        .orderBy(projectTable.id)
        .for("share");
    await assertCallerHasCapability(
      workspaceId,
      input.actor.actorId,
      "sla_policy:manage",
      input.credential,
      tx,
    );
    const appliedProjects = new Set<string>();
    let eligibleCount = 0;
    let appliedCount = 0;
    for (const id of ids) {
      const [item] = await tx
        .select()
        .from(workItemTable)
        .where(eq(workItemTable.id, id));
      if (
        !item ||
        item.deletedAt ||
        item.archivedAt ||
        item.resolvedAt ||
        item.slaPolicyVersionId
      )
        continue;
      const [project] = await tx
        .select()
        .from(projectTable)
        .where(
          and(
            eq(projectTable.id, item.projectId),
            eq(projectTable.workspaceId, workspaceId),
          ),
        );
      if (
        !project ||
        project.deletedAt ||
        project.archivedAt ||
        !(await projectFeatureEnabled("feature.sla", project.id, tx))
      )
        continue;
      const current = await tx.execute<{ version_id: string }>(
        sql`SELECT version.id AS version_id ${scope} AND w.id = ${id} AND version.id IS NOT NULL`,
      );
      const versionId = current.rows[0]?.version_id;
      if (!versionId) continue;
      eligibleCount++;
      appliedProjects.add(project.id);
      if (input.dryRun) continue;
      const clock = await tx.execute<{ now: string }>(
        sql`SELECT date_trunc('milliseconds', clock_timestamp())::text AS now`,
      );
      const now = new Date(clock.rows[0]?.now ?? "");
      if (Number.isNaN(now.getTime()))
        throw new Error("Database clock unavailable");
      const [updated] = await tx
        .update(workItemTable)
        .set({
          slaPolicyVersionId: versionId,
          slaStartedAt: now,
          version: sql`${workItemTable.version} + 1`,
        })
        .where(
          and(
            eq(workItemTable.id, id),
            sql`${workItemTable.slaPolicyVersionId} IS NULL`,
          ),
        )
        .returning();
      if (!updated) continue;
      const { metrics } = await evaluateStoredWorkItemSla(tx, id, now, updated);
      for (const metric of metrics)
        await tx
          .insert(workItemSlaCacheTable)
          .values({
            workItemId: id,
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
      appliedCount++;
    }
    if (appliedCount > 0)
      await appendAuditLog(tx, {
        actorId: input.actor.actorId,
        actorType: input.actor.actorType,
        apiKeyId: input.actor.apiKeyId,
        workspaceId,
        action: "sla_policy.applied_to_open_items",
        entityType: "workspace",
        entityId: workspaceId,
        after: {
          batchRunId: createId(),
          batchIndex: 0,
          appliedCount,
          projectIds: [...appliedProjects].sort(),
          projectId: projectId ?? null,
        },
      });
    const remainingCount = Math.max(
      0,
      total - (input.dryRun ? eligibleCount : appliedCount),
    );
    const response = {
      dryRun: input.dryRun,
      eligibleCount,
      appliedCount,
      projectCount: appliedProjects.size,
      skippedNoPolicyCount,
      remainingCount,
      hasMore: remainingCount > 0,
    };
    await completeIdempotentWrite(tx, input.reservation, {
      ...response,
      _scopeHash: scopeHash(enabled),
    });
    return response;
  });
}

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
  const enabled = await projectsWithFeatureEnabled(
    "feature.sla",
    rows.rows.map((row) => row.id),
  );
  return scopeHash([...enabled]) === expectedHash;
}
