import { createId } from "@paralleldrive/cuid2";
import {
  type SlaState,
  type SlaWorkItemFacts,
  scanDecision,
} from "@taskdesk/domain";
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import db from "../database";
import { slaPauseTable } from "../database/migration-schema";
import {
  projectTable,
  serviceCalendarTable,
  slaPolicyVersionTable,
  workItemSlaCacheTable,
  workItemTable,
} from "../database/schema";
import { projectFeatureEnabled } from "../feature-flag/enforce";
import { logTaskDesk } from "../instance/observability/runtime";
import {
  evaluatePinnedWorkItemSla,
  evaluateStoredWorkItemSla,
  type SlaEvaluationPolicyCache,
} from "../sla-policy/evaluation";
import { assertJobExecutionOwned, withJobLease } from "./leader-lock";
import { enqueueSlaEvent } from "./sla-escalation";

const BATCH_SIZE = 100;
export type SlaScanOutcome = {
  scanned: number;
  emitted: number;
  degraded: boolean;
};

/** Item UPDATE → project SHARE follows every item writer's lock order. Re-read after waits. */
export async function scanWorkItemSla(
  itemId: string,
  policyCache?: SlaEvaluationPolicyCache,
): Promise<number> {
  return db.transaction(async (tx) => {
    const [item] = await tx
      .select()
      .from(workItemTable)
      .where(eq(workItemTable.id, itemId))
      .for("update");
    if (
      !item ||
      item.resolvedAt ||
      item.archivedAt ||
      item.deletedAt ||
      !item.slaPolicyVersionId
    )
      return 0;
    const [project] = await tx
      .select()
      .from(projectTable)
      .where(eq(projectTable.id, item.projectId))
      .for("share");
    if (!project || project.deletedAt || project.archivedAt) return 0;
    // P4R1-M2 / P4R2-M2: `feature.sla` off for the project pauses the scanner (no
    // at-risk/breach events); records stay.
    if (!(await projectFeatureEnabled("feature.sla", project.id, tx))) return 0;
    const clock = await tx.execute<{ now: string }>(
      sql`SELECT clock_timestamp()::text AS now`,
    );
    const row = clock.rows[0];
    if (!row) throw new Error("Database clock unavailable");
    const now = new Date(row.now);
    const { metrics } = policyCache
      ? await evaluateStoredWorkItemSla(tx, item.id, now, item, policyCache)
      : await evaluateStoredWorkItemSla(tx, item.id, now, item);
    const cached = await tx
      .select()
      .from(workItemSlaCacheTable)
      .where(eq(workItemSlaCacheTable.workItemId, item.id));
    let emitted = 0;
    for (const metric of metrics) {
      const previous = cached.find((row) => row.metric === metric.metric);
      const decision = scanDecision(
        (previous?.state ?? "none") as SlaState,
        metric.state,
      );
      if (
        !previous ||
        previous.state !== metric.state ||
        (previous.dueAt?.getTime() ?? null) !==
          (metric.dueAt?.getTime() ?? null)
      ) {
        await tx
          .insert(workItemSlaCacheTable)
          .values({
            workItemId: item.id,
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
      }
      for (const kind of decision.emit) {
        // SLA-16 / EV-1: the outbox row and the assignee/lead (and, on a breach, first
        // escalation stakeholder) fan-out commit with the cache write. A breach also starts the
        // SLA-17 escalation walk.
        await enqueueSlaEvent(
          tx,
          {
            id: createId(),
            kind,
            occurredAt: now.toISOString(),
            actor: { type: "system", id: null, name: "SLA scanner" },
            scope: {
              workspaceId: item.workspaceId,
              projectId: item.projectId,
              ...(project.organisationId
                ? { organisationId: project.organisationId }
                : {}),
            },
            payload: {
              workItemId: item.id,
              key: item.key,
              url: `/agent/work-items/${encodeURIComponent(item.key)}`,
              metric: metric.metric,
              dueAt: metric.dueAt?.toISOString() ?? null,
              ...(kind === "sla.at_risk"
                ? { consumedPct: metric.consumedPct }
                : {
                    breachedByMinutes: Math.max(
                      0,
                      metric.consumedMinutes - (metric.targetMinutes ?? 0),
                    ),
                  }),
            },
            causationId: null,
            depth: 0,
            originAutomationId: null,
          },
          {
            workItem: {
              id: item.id,
              stateId: item.stateId,
              assigneeId: item.assigneeId,
            },
            workspaceId: item.workspaceId,
            projectId: item.projectId,
            metric: metric.metric,
            now,
          },
        );
        emitted++;
      }
    }
    return emitted;
  });
}

/** Bounded transactions and keyset pages; lease expiry never bypasses item-level serialization. */
export async function scanSla(): Promise<SlaScanOutcome> {
  return withJobLease(
    "sla-scan",
    async () => {
      const outcome: SlaScanOutcome = {
        scanned: 0,
        emitted: 0,
        degraded: false,
      };
      let cursor: string | undefined;
      while (true) {
        const policyCache: SlaEvaluationPolicyCache = new Map();
        const candidates = await db
          .select({
            id: workItemTable.id,
            workspaceId: workItemTable.workspaceId,
            projectId: workItemTable.projectId,
            typeId: workItemTable.typeId,
            priority: workItemTable.priority,
            slaPolicyVersionId: workItemTable.slaPolicyVersionId,
            slaStartedAt: workItemTable.slaStartedAt,
            createdAt: workItemTable.createdAt,
            firstResponseAt: workItemTable.firstResponseAt,
            resolvedAt: workItemTable.resolvedAt,
          })
          .from(workItemTable)
          .innerJoin(projectTable, eq(projectTable.id, workItemTable.projectId))
          .where(
            and(
              isNull(projectTable.archivedAt),
              isNull(projectTable.deletedAt),
              isNull(workItemTable.resolvedAt),
              isNull(workItemTable.archivedAt),
              isNull(workItemTable.deletedAt),
              isNotNull(workItemTable.slaPolicyVersionId),
              cursor ? gt(workItemTable.id, cursor) : undefined,
            ),
          )
          .orderBy(asc(workItemTable.id))
          .limit(BATCH_SIZE);
        if (!candidates.length) break;
        const enabled = new Map(
          await Promise.all(
            [...new Set(candidates.map((item) => item.projectId))].map(
              async (id) =>
                [id, await projectFeatureEnabled("feature.sla", id)] as const,
            ),
          ),
        );
        const ids = candidates
          .filter((item) => enabled.get(item.projectId))
          .map((item) => item.id);
        const clock = await db.execute<{ now: string }>(
          sql`SELECT clock_timestamp()::text AS now`,
        );
        if (!clock.rows[0]) throw new Error("Database clock unavailable");
        const now = new Date(clock.rows[0].now);
        const [pauses, cached, calendars] = ids.length
          ? await Promise.all([
              db
                .select()
                .from(slaPauseTable)
                .where(inArray(slaPauseTable.workItemId, ids))
                .orderBy(asc(slaPauseTable.startedAt)),
              db
                .select()
                .from(workItemSlaCacheTable)
                .where(inArray(workItemSlaCacheTable.workItemId, ids)),
              db
                .selectDistinct({
                  id: serviceCalendarTable.id,
                  workspaceId: serviceCalendarTable.workspaceId,
                  timezone: serviceCalendarTable.timezone,
                  windows: serviceCalendarTable.windows,
                  holidays: serviceCalendarTable.holidays,
                })
                .from(serviceCalendarTable)
                .innerJoin(
                  slaPolicyVersionTable,
                  and(
                    eq(
                      slaPolicyVersionTable.calendarId,
                      serviceCalendarTable.id,
                    ),
                    eq(
                      slaPolicyVersionTable.workspaceId,
                      serviceCalendarTable.workspaceId,
                    ),
                  ),
                )
                .where(
                  inArray(
                    slaPolicyVersionTable.id,
                    candidates.flatMap((item) =>
                      item.slaPolicyVersionId ? [item.slaPolicyVersionId] : [],
                    ),
                  ),
                ),
            ])
          : [[], [], []];
        const calendarMap = new Map(
          calendars.map((calendar) => [
            `${calendar.workspaceId}:${calendar.id}`,
            calendar,
          ]),
        );
        for (const candidate of candidates) {
          await assertJobExecutionOwned();
          cursor = candidate.id;
          outcome.scanned++;
          if (!enabled.get(candidate.projectId)) continue;
          try {
            const metrics = await evaluatePinnedWorkItemSla(
              {
                policyVersionId: candidate.slaPolicyVersionId,
                workspaceId: candidate.workspaceId,
                workItemTypeId: candidate.typeId,
                priority: candidate.priority,
                facts: {
                  startedAt: candidate.slaStartedAt ?? candidate.createdAt,
                  firstResponseAt: candidate.firstResponseAt,
                  resolvedAt: candidate.resolvedAt,
                  pauses: pauses.filter(
                    (pause) => pause.workItemId === candidate.id,
                  ) as SlaWorkItemFacts["pauses"],
                },
                now,
              },
              db,
              policyCache,
              calendarMap,
            );
            const changed = metrics.some((metric) => {
              const previous = cached.find(
                (row) =>
                  row.workItemId === candidate.id &&
                  row.metric === metric.metric,
              );
              const decision = scanDecision(
                (previous?.state ?? "none") as SlaState,
                metric.state,
              );
              return (
                !previous ||
                previous.state !== metric.state ||
                (previous.dueAt?.getTime() ?? null) !==
                  (metric.dueAt?.getTime() ?? null) ||
                decision.emit.length > 0
              );
            });
            if (!changed) continue;
            outcome.emitted += await scanWorkItemSla(candidate.id, policyCache);
          } catch {
            outcome.degraded = true;
            logTaskDesk({
              module: "jobs",
              message: "jobs.failure",
              level: "error",
              result: "degraded",
            });
          }
        }
        if (candidates.length < BATCH_SIZE) break;
      }
      console.log(
        JSON.stringify({
          job: "sla-scan",
          itemsProcessed: outcome.scanned,
          eventsEmitted: outcome.emitted,
          outcome: outcome.degraded ? "degraded" : "ok",
        }),
      );
      return outcome;
    },
    () => ({ scanned: 0, emitted: 0, degraded: false }),
    5 * 60_000,
  );
}
