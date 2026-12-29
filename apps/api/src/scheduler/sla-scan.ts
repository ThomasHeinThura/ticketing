import { createId } from "@paralleldrive/cuid2";
import {
  type SlaState,
  type SlaWorkItemFacts,
  scanDecision,
} from "@taskdesk/domain";
import { and, asc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import db from "../database";
import {
  projectTable,
  workItemSlaCacheTable,
  workItemTable,
} from "../database/schema";
import {
  projectFeatureEnabled,
  projectsWithFeatureEnabled,
} from "../feature-flag/enforce";
import { logTaskDesk } from "../instance/observability/runtime";
import {
  evaluatePinnedWorkItemSla,
  evaluateStoredWorkItemSla,
  type SlaCalendarEvaluationInput,
  type SlaEvaluationPolicyCache,
} from "../sla-policy/evaluation";
import { lockWorkItemProjectsShare } from "../work-item/repository";
import { assertJobExecutionOwned, withJobLease } from "./leader-lock";
import { readSlaScanSnapshot } from "./repository";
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
    // Project before item: an import holds the project lock while it locks linked items.
    const projectIds = await lockWorkItemProjectsShare(tx, [itemId]);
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
      !item.slaPolicyVersionId ||
      !projectIds.has(item.projectId)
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

type SlaScanSnapshot = Awaited<ReturnType<typeof readSlaScanSnapshot>>;

/** Lockless comparison with the cached states: only a difference needs the locked scan. */
async function hasSlaChange(
  item: SlaScanSnapshot["items"][number],
  snapshot: SlaScanSnapshot,
  calendars: ReadonlyMap<string, SlaCalendarEvaluationInput>,
  policyCache: SlaEvaluationPolicyCache,
): Promise<boolean> {
  const metrics = await evaluatePinnedWorkItemSla(
    {
      policyVersionId: item.slaPolicyVersionId,
      workspaceId: item.workspaceId,
      workItemTypeId: item.typeId,
      priority: item.priority,
      facts: {
        startedAt: item.slaStartedAt ?? item.createdAt,
        firstResponseAt: item.firstResponseAt,
        resolvedAt: item.resolvedAt,
        pauses: snapshot.pauses.filter(
          (pause) => pause.workItemId === item.id,
        ) as SlaWorkItemFacts["pauses"],
      },
      now: snapshot.now,
    },
    db,
    policyCache,
    calendars,
  );
  return metrics.some((metric) => {
    const previous = snapshot.cached.find(
      (row) => row.workItemId === item.id && row.metric === metric.metric,
    );
    return (
      !previous ||
      previous.state !== metric.state ||
      (previous.dueAt?.getTime() ?? null) !==
        (metric.dueAt?.getTime() ?? null) ||
      scanDecision(previous.state as SlaState, metric.state).emit.length > 0
    );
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
      const degrade = () => {
        outcome.degraded = true;
        logTaskDesk({
          module: "jobs",
          message: "jobs.failure",
          level: "error",
          result: "degraded",
        });
      };
      let cursor: string | undefined;
      while (true) {
        const policyCache: SlaEvaluationPolicyCache = new Map();
        const candidates = await db
          .select({ id: workItemTable.id, projectId: workItemTable.projectId })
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
        await assertJobExecutionOwned();
        cursor = candidates.at(-1)?.id;
        outcome.scanned += candidates.length;
        const enabled = await projectsWithFeatureEnabled(
          "feature.sla",
          candidates.map((item) => item.projectId),
        );
        let pending = candidates
          .filter((item) => enabled.has(item.projectId))
          .map((item) => item.id);
        // A locked scan can wait, while calendars change and deadlines pass. So whatever a
        // pass skipped is judged again on a fresh snapshot, until a pass writes nothing.
        while (pending.length) {
          const snapshot = await readSlaScanSnapshot(pending);
          const calendars = new Map(
            snapshot.calendars.map((calendar) => [
              `${calendar.workspaceId}:${calendar.id}`,
              calendar,
            ]),
          );
          const changed: string[] = [];
          const unchanged: string[] = [];
          for (const item of snapshot.items) {
            try {
              const differs = await hasSlaChange(
                item,
                snapshot,
                calendars,
                policyCache,
              );
              (differs ? changed : unchanged).push(item.id);
            } catch {
              degrade();
            }
          }
          for (const id of changed) {
            await assertJobExecutionOwned();
            try {
              outcome.emitted += await scanWorkItemSla(id, policyCache);
            } catch {
              degrade();
            }
          }
          pending = changed.length ? unchanged : [];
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
