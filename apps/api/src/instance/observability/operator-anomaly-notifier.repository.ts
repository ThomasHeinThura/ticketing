import { createId } from "@paralleldrive/cuid2";
import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "../../database";
import type { OperatorAnomalyRule } from "../../observability/metrics.js";
import { releaseJobLease } from "../../scheduler/repository";
import { dbClockUtc, dbNowUtc } from "../../utils/db-time";
import { OPERATOR_ANOMALY_SAMPLE_MS } from "./operator-monitor";

export type OperatorIncidentFacts = {
  count: number | null;
  oldestAgeSeconds: number | null;
  occurredAt?: Date;
};

const leaseName = (rule: OperatorAnomalyRule) =>
  `operator-anomaly-incident:${rule}`;

/**
 * Claims the rule's incident row and writes the administrator notifications in one transaction.
 * Returns the incident id now open for the rule: the new one, or the one another replica holds.
 */
export async function openOperatorIncident(
  rule: OperatorAnomalyRule,
  facts: OperatorIncidentFacts,
): Promise<string | null> {
  return db.transaction(async (tx) => {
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
      VALUES (${leaseName(rule)}, ${incidentId}, ${dbNowUtc()} + interval '5 minutes')
      ON CONFLICT (name) DO UPDATE SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
      WHERE job_lease.expires_at < ${dbNowUtc()} RETURNING owner`);
    if (!claimed.rows.length) {
      const held = await tx.execute(
        sql`SELECT owner FROM job_lease WHERE name = ${leaseName(rule)}`,
      );
      const owner = held.rows[0]?.owner;
      return typeof owner === "string" ? owner : null;
    }
    const occurredAt = new Date();
    await tx
      .insert(schema.notificationTable)
      .values(
        admins.map(({ userId, personId }) => ({
          userId,
          personId,
          eventId: `operator-anomaly:${rule}:${incidentId}`,
          title: "An operational anomaly needs attention",
          content: "Review the instance health page for details.",
          type: "operator_anomaly",
          resourceId: "singleton",
          resourceType: "instance",
          eventData: {
            rule,
            incidentId,
            occurredAt: (facts.occurredAt ?? occurredAt).toISOString(),
            count: facts.count,
            oldestAgeSeconds: facts.oldestAgeSeconds,
            href: "/god-mode",
          },
          createdAt: occurredAt,
          updatedAt: occurredAt,
        })),
      )
      .onConflictDoNothing();
    return incidentId;
  });
}

/** Extends only the named generation; an expired row still owned by it is revived. */
export async function renewOperatorIncident(
  rule: OperatorAnomalyRule,
  incidentId: string,
): Promise<boolean> {
  const result =
    await db.execute(sql`UPDATE job_lease SET expires_at = ${dbNowUtc()} + interval '5 minutes'
    WHERE name = ${leaseName(rule)} AND owner = ${incidentId}`);
  return (result.rowCount ?? 0) > 0;
}

/**
 * A rule read only from the database clears at once: every replica sees the same recovery. The other
 * rules depend on this process's own signals, so the generation is only shortened: a replica that
 * still sees the condition renews it without alerting again, otherwise it lapses.
 */
export async function resolveOperatorIncident(
  rule: OperatorAnomalyRule,
  incidentId: string,
): Promise<void> {
  if (rule === "stale_import")
    return releaseJobLease(leaseName(rule), incidentId);
  const lapse = `${2 * OPERATOR_ANOMALY_SAMPLE_MS} milliseconds`;
  await db.execute(sql`UPDATE job_lease
    SET expires_at = LEAST(expires_at, ${dbClockUtc()} + ${lapse}::interval)
    WHERE name = ${leaseName(rule)} AND owner = ${incidentId}`);
}
