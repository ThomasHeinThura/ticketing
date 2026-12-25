import { createId } from "@paralleldrive/cuid2";
import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "../../database";
import type { OperatorAnomalyRule } from "../../observability/metrics.js";
import { dbNowUtc } from "../../utils/db-time";
import type { OperatorAnomalyEventInput } from "./operator-monitor";

const pending = new Map<OperatorAnomalyRule, Promise<void>>();
const localIncidentIds = new Map<OperatorAnomalyRule, string>();
const sharedRules = new Set<OperatorAnomalyRule>([
  "immediate_delivery",
  "stale_import",
  "monitor_gc",
]);

function enqueue(
  rule: OperatorAnomalyRule,
  action: () => Promise<void>,
): Promise<void> {
  const previous = pending.get(rule) ?? Promise.resolve();
  const next = previous.then(async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await action();
        return;
      } catch {
        if (attempt === 1)
          console.error(
            JSON.stringify({
              job: "operator_anomaly_notification",
              outcome: "failed",
            }),
          );
      }
    }
  });
  pending.set(rule, next);
  void next.finally(() => {
    if (pending.get(rule) === next) pending.delete(rule);
  });
  return next;
}

export function notifyOperatorAnomaly(
  input: OperatorAnomalyEventInput,
): Promise<void> {
  if (input.event !== "opened") return Promise.resolve();
  return enqueue(input.rule, async () => {
    const claimedId = await db.transaction(async (tx) => {
      const admins = await tx
        .selectDistinct({
          userId: schema.userTable.id,
          personId: schema.personTable.id,
        })
        .from(schema.userTable)
        .innerJoin(
          schema.personTable,
          and(
            eq(schema.personTable.userId, schema.userTable.id),
            eq(schema.personTable.side, "staff"),
            eq(schema.personTable.active, true),
          ),
        )
        .where(eq(schema.userTable.role, "admin"));
      if (!admins.length) return null;
      const incidentId = createId();
      const claimed =
        await tx.execute(sql`INSERT INTO job_lease (name, owner, expires_at)
        VALUES (${`operator-anomaly-incident:${input.rule}`}, ${incidentId}, ${dbNowUtc()} + interval '5 minutes')
        ON CONFLICT (name) DO UPDATE SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
        WHERE job_lease.expires_at < ${dbNowUtc()} RETURNING owner`);
      if (!claimed.rows.length) return null;
      const occurredAt = new Date();
      await tx
        .insert(schema.notificationTable)
        .values(
          admins.map(({ userId, personId }) => ({
            userId,
            personId,
            eventId: `operator-anomaly:${input.rule}:${incidentId}`,
            title: "An operational anomaly needs attention",
            content: "Review the instance health page for details.",
            type: "operator_anomaly",
            resourceId: "singleton",
            resourceType: "instance",
            eventData: {
              rule: input.rule,
              incidentId,
              occurredAt: occurredAt.toISOString(),
              count: input.count,
              oldestAgeSeconds: input.oldestAgeSeconds,
              href: "/god-mode",
            },
            createdAt: occurredAt,
            updatedAt: occurredAt,
          })),
        )
        .onConflictDoNothing();
      return incidentId;
    });
    if (claimedId) localIncidentIds.set(input.rule, claimedId);
  });
}

export function renewOperatorAnomaly(rule: OperatorAnomalyRule): Promise<void> {
  return enqueue(rule, async () => {
    await db.execute(sql`UPDATE job_lease SET expires_at = ${dbNowUtc()} + interval '5 minutes'
      WHERE name = ${`operator-anomaly-incident:${rule}`}`);
  });
}

export function clearOperatorAnomaly(rule: OperatorAnomalyRule): Promise<void> {
  return enqueue(rule, async () => {
    const owner = localIncidentIds.get(rule);
    if (sharedRules.has(rule) || owner) {
      await db
        .delete(schema.jobLeaseTable)
        .where(
          and(
            eq(schema.jobLeaseTable.name, `operator-anomaly-incident:${rule}`),
            sharedRules.has(rule)
              ? undefined
              : eq(schema.jobLeaseTable.owner, owner as string),
          ),
        );
    }
    localIncidentIds.delete(rule);
  });
}
