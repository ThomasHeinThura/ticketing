import { randomUUID } from "node:crypto";
import { isPastDue, type JsonValue } from "@taskdesk/domain";
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import { executorOrDefault } from "../database/executor";
import { slaPauseTable } from "../database/migration-schema";
import {
  columnTable,
  personTable,
  prerequisiteReminderSentTable,
  prerequisiteTable,
  projectTable,
  serviceCalendarTable,
  slaPolicyVersionTable,
  stateTable,
  stateTemplateTable,
  taskReminderSentTable,
  taskTable,
  userNotificationPreferenceTable,
  workItemReminderSentTable,
  workItemSlaCacheTable,
  workItemTable,
} from "../database/schema";
import { shareInstanceTimezone } from "../instance/settings/repository";
import { enqueueNotificationEvent } from "../notification/fanout";
import { resolvePrerequisiteRecipients } from "../notification/prerequisite-reach.repository";
import { dbClockUtc, dbNowUtc } from "../utils/db-time";
import { overdueThresholdInScanWindow } from "./overdue-scan";

export async function listOverduePrerequisiteCandidates(now: Date) {
  return db
    .select({
      id: prerequisiteTable.id,
      projectId: prerequisiteTable.projectId,
    })
    .from(prerequisiteTable)
    .innerJoin(projectTable, eq(projectTable.id, prerequisiteTable.projectId))
    .leftJoin(
      prerequisiteReminderSentTable,
      eq(prerequisiteReminderSentTable.prerequisiteId, prerequisiteTable.id),
    )
    .where(
      and(
        eq(prerequisiteTable.isBlocking, true),
        isNull(prerequisiteTable.completedAt),
        isNotNull(prerequisiteTable.dueDate),
        lte(prerequisiteTable.dueDate, now),
        isNull(prerequisiteReminderSentTable.prerequisiteId),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
      ),
    );
}

export async function processOverduePrerequisite(
  id: string,
  projectId: string,
  now: Date,
) {
  await db.transaction(async (tx) => {
    const timezone = await shareInstanceTimezone(tx);
    if (!(await lockLiveReminderProject(projectId, tx))) return;
    const [row] = await tx
      .select({
        id: prerequisiteTable.id,
        dueDate: prerequisiteTable.dueDate,
        workspaceId: projectTable.workspaceId,
        organisationId: projectTable.organisationId,
      })
      .from(prerequisiteTable)
      .innerJoin(projectTable, eq(projectTable.id, prerequisiteTable.projectId))
      .where(
        and(
          eq(prerequisiteTable.id, id),
          eq(prerequisiteTable.projectId, projectId),
          eq(prerequisiteTable.isBlocking, true),
          isNull(prerequisiteTable.completedAt),
        ),
      )
      .for("update", { of: prerequisiteTable })
      .limit(1);
    if (!row?.dueDate || !isPastDue(row.dueDate, now, timezone)) return;
    const [claim] = await tx
      .insert(prerequisiteReminderSentTable)
      .values({ prerequisiteId: id })
      .onConflictDoNothing()
      .returning({ id: prerequisiteReminderSentTable.prerequisiteId });
    if (!claim) return;
    await enqueueNotificationEvent(
      tx,
      {
        id: `evt_${randomUUID()}`,
        kind: "prerequisite.overdue",
        occurredAt: now.toISOString(),
        actor: { type: "system", id: null, name: "TaskDesk" },
        scope: {
          workspaceId: row.workspaceId,
          projectId,
          ...(row.organisationId ? { organisationId: row.organisationId } : {}),
        },
        payload: { prerequisiteId: id, dueDate: row.dueDate.toISOString() },
        causationId: null,
        depth: 0,
        originAutomationId: null,
      },
      { resolveRecipients: resolvePrerequisiteRecipients },
    );
  });
}

/** Bounded idle-time cleanup of expired ingress budgets; active budgets remain intact. */
export async function purgeExpiredRequestRateCounters(): Promise<number> {
  const result = await db.execute(sql`
    WITH expired AS (
      SELECT bucket, key_hash FROM request_rate_limit_counter
      WHERE expires_at <= clock_timestamp()
      ORDER BY expires_at, bucket, key_hash
      LIMIT 1000 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM request_rate_limit_counter AS counters USING expired
    WHERE counters.bucket = expired.bucket AND counters.key_hash = expired.key_hash
  `);
  return result.rowCount ?? 0;
}

/**
 * Query ownership for the scheduler (issue #580): job leases, due-date reminder reads and
 * writes, and the session-cleanup purges. Every function awaits and returns plain values.
 * SQL moved verbatim from the job modules; the UTC wall-clock conventions in their doc
 * comments (`utils/db-time.ts`) are unchanged.
 */

/**
 * The hold rule, in one place.
 *
 * A row is covered by an open hold when the *person* it belongs to is held, or that person's
 * *organisation* is. Both are reached through `person` — for a `session` that is
 * `session.user_id → person.user_id`, which is why this predicate can be written today while
 * the project purge's cannot (`person.organisation_id` exists; `workspace.organisation_id`
 * does not).
 *
 * `lifted_at is null` is the definition of "open" (`data-model.md` §2: "An **open** row
 * (`lifted_at is null`) suspends ... every hard delete for that scope"). The partial unique
 * index on the table means there is at most one open hold per scope, so this can never
 * double-count.
 *
 * Written as `NOT EXISTS` rather than a join or a NOT IN: it short-circuits per row, it does
 * not change the row count of the statement it is embedded in (a join against a second
 * matching hold would duplicate rows and make `rowCount` wrong), and it is NULL-safe in the
 * way that matters here — if the person row is missing, or its `organisation_id` is null,
 * every comparison is NULL, the subquery yields no rows, and the row is treated as *not*
 * held. That is correct for a session: a user with no `person` row yet is not a tenant's
 * retained data. It would NOT be correct for a project, which is part of why that half is
 * not here.
 */
const NOT_UNDER_OPEN_LEGAL_HOLD_FOR_SESSION = sql`
  NOT EXISTS (
    SELECT 1
    FROM "legal_hold"
    LEFT JOIN "person" ON "person"."user_id" = "session"."user_id"
    WHERE "legal_hold"."lifted_at" IS NULL
      AND (
        ("legal_hold"."scope" = 'person'
          AND "legal_hold"."scope_id" = "person"."id")
        OR ("legal_hold"."scope" = 'organisation'
          AND "legal_hold"."scope_id" = "person"."organisation_id")
      )
  )
`;

/** Deletes expired sessions not under an open legal hold; returns the row count. */
export async function purgeExpiredSessions(): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM "session"
    WHERE "session"."expires_at" <= ${dbNowUtc()}
      AND ${NOT_UNDER_OPEN_LEGAL_HOLD_FOR_SESSION};
  `);

  await db.execute(sql`
    DELETE FROM "verification"
    WHERE "identifier" LIKE 'taskdesk:csrf-issue:%'
      AND "expires_at" <= clock_timestamp() AT TIME ZONE 'UTC';
  `);

  return result.rowCount ?? 0;
}

/** Deletes expired dedupe reservations (not hold-filtered); returns the row count. */
export async function purgeExpiredOutboxReservations(): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM "outbox_dedupe_reservation"
    WHERE "lease_expires_at" <= clock_timestamp() AT TIME ZONE 'UTC';
  `);

  return result.rowCount ?? 0;
}

/**
 * Takes `name`'s lease when it is free or expired (UTC wall clock on both sides, see
 * `withJobLease`); returns whether this owner now holds it.
 */
export async function claimJobLease(
  name: string,
  owner: string,
  ttl: string,
  executor?: Executor,
): Promise<boolean> {
  const claimed = await executorOrDefault(executor).execute(sql`
    INSERT INTO job_lease ("name", "owner", "expires_at")
    VALUES (${name}, ${owner}, ${dbNowUtc()} + ${ttl}::interval)
    ON CONFLICT ("name") DO UPDATE
      SET "owner" = EXCLUDED."owner", "expires_at" = EXCLUDED."expires_at"
      WHERE job_lease."expires_at" < ${dbNowUtc()}
    RETURNING "name";
  `);

  return (claimed.rowCount ?? 0) !== 0;
}

/** Releases the lease only if this owner still holds it. */
export async function releaseJobLease(
  name: string,
  owner: string,
  executor?: Executor,
): Promise<void> {
  await executorOrDefault(executor).execute(
    sql`DELETE FROM job_lease WHERE "name" = ${name} AND "owner" = ${owner};`,
  );
}

/** True only while the exact owner still holds a live lease for this job. */
export async function ownsJobLease(
  name: string,
  owner: string,
  executor?: Executor,
): Promise<boolean> {
  const result = await executorOrDefault(executor).execute(sql`
    SELECT 1 FROM job_lease
     WHERE "name" = ${name} AND "owner" = ${owner}
       AND "expires_at" > ${dbNowUtc()}
     LIMIT 1
  `);
  return (result.rowCount ?? 0) > 0;
}

/**
 * Locks the exact owner's unexpired lease row until the caller's transaction ends, so no takeover,
 * renewal or release can commit in between.
 */
export async function lockJobLease(
  name: string,
  owner: string,
  executor: Executor,
): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT 1 FROM job_lease
     WHERE "name" = ${name} AND "owner" = ${owner}
       AND "expires_at" > ${dbClockUtc()}
       FOR NO KEY UPDATE
  `);
  return (result.rowCount ?? 0) > 0;
}

/** True while any owner holds a live lease for this job. */
export async function isJobLeaseLive(
  name: string,
  executor: Executor,
): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT 1 FROM job_lease
     WHERE "name" = ${name} AND "expires_at" > ${dbNowUtc()}
     LIMIT 1
  `);
  return (result.rowCount ?? 0) > 0;
}

/** Extends a worker-held lease without ever changing its owner. */
export async function renewJobLease(
  name: string,
  owner: string,
  ttl: string,
  executor?: Executor,
): Promise<boolean> {
  const result = await executorOrDefault(executor).execute(sql`
    UPDATE job_lease
       SET "expires_at" = GREATEST("expires_at", ${dbClockUtc()} + ${ttl}::interval)
     WHERE "name" = ${name} AND "owner" = ${owner}
       AND "expires_at" > ${dbNowUtc()}
    RETURNING "name"
  `);
  return (result.rowCount ?? 0) > 0;
}

export type ReminderType = "configured_before" | "overdue";

/**
 * Marker (not a sent reminder) left when an item's assignee or due date changed: the
 * overdue scan then also picks the item up when it is more than a window overdue.
 */
const REMINDER_REARMED = "rearmed";
const REMINDER_ITEM_FINAL_GROUPS = ["completed", "cancelled"];
/** Upper bound of `dueDateReminderLeadTimeMinutes` (notification-preferences/schema.ts). */
const MAX_REMINDER_LEAD_MINUTES = 43_200;
/** Superset allowance for the zoned next-midnight threshold behind/ahead of UTC. */
const MAX_OVERDUE_THRESHOLD_LAG_MS = 48 * 60 * 60_000;

export async function lockReminderTask(taskId: string, executor: Executor) {
  const [task] = await executor
    .select({
      dueDate: taskTable.dueDate,
      userId: taskTable.userId,
      isFinal: columnTable.isFinal,
    })
    .from(taskTable)
    .leftJoin(columnTable, eq(taskTable.columnId, columnTable.id))
    .where(eq(taskTable.id, taskId))
    .for("update", { of: taskTable });
  return task;
}

/** Tasks with a due date in the window that have not yet been reminded of this type. */
export async function listTasksNeedingReminder(
  windowStart: Date,
  windowEnd: Date,
  reminderType: ReminderType,
  timeZone = "UTC",
  rearmed = false,
) {
  const rows = await db
    .select({
      id: taskTable.id,
      title: taskTable.title,
      userId: taskTable.userId,
      dueDate: taskTable.dueDate,
      projectId: taskTable.projectId,
      leadTimeMinutes:
        userNotificationPreferenceTable.dueDateReminderLeadTimeMinutes,
    })
    .from(taskTable)
    .leftJoin(columnTable, eq(taskTable.columnId, columnTable.id))
    .leftJoin(
      userNotificationPreferenceTable,
      eq(userNotificationPreferenceTable.userId, taskTable.userId),
    )
    .leftJoin(
      taskReminderSentTable,
      and(
        eq(taskReminderSentTable.taskId, taskTable.id),
        eq(taskReminderSentTable.reminderType, reminderType),
      ),
    )
    .where(
      and(
        isNotNull(taskTable.userId),
        isNotNull(taskTable.dueDate),
        reminderType === "configured_before"
          ? sql`${taskTable.dueDate} - (COALESCE(${userNotificationPreferenceTable.dueDateReminderLeadTimeMinutes}, 1440) * interval '1 minute') BETWEEN ${windowStart.toISOString()} AND ${windowEnd.toISOString()}`
          : rearmed
            ? and(
                lte(
                  taskTable.dueDate,
                  new Date(windowEnd.getTime() + MAX_OVERDUE_THRESHOLD_LAG_MS),
                ),
                sql`EXISTS (SELECT 1 FROM ${taskReminderSentTable} AS rearm WHERE rearm.task_id = ${taskTable.id} AND rearm.reminder_type = ${REMINDER_REARMED})`,
              )
            : and(
                gte(
                  taskTable.dueDate,
                  new Date(
                    windowStart.getTime() - MAX_OVERDUE_THRESHOLD_LAG_MS,
                  ),
                ),
                lte(
                  taskTable.dueDate,
                  new Date(windowEnd.getTime() + MAX_OVERDUE_THRESHOLD_LAG_MS),
                ),
              ),
        isNull(taskReminderSentTable.id),
        or(
          isNull(userNotificationPreferenceTable.id),
          eq(userNotificationPreferenceTable.dueDateReminderEnabled, true),
        ),
        // Exclude tasks in final columns (completed); include tasks with no column
        or(isNull(columnTable.isFinal), eq(columnTable.isFinal, false)),
      ),
    );
  if (reminderType === "configured_before") return rows;
  return rows.filter(
    (row) =>
      row.dueDate &&
      overdueThresholdInScanWindow({
        dueDate: row.dueDate,
        windowStart,
        windowEnd,
        timeZone,
        rearmed,
      }),
  );
}

/** Records the reminder; `undefined` when it was already recorded for this task and type. */
export async function insertReminderSent(
  taskId: string,
  reminderType: ReminderType,
  executor: Executor = db,
) {
  const [inserted] = await executor
    .insert(taskReminderSentTable)
    .values({ taskId, reminderType })
    .onConflictDoNothing({
      target: [
        taskReminderSentTable.taskId,
        taskReminderSentTable.reminderType,
      ],
    })
    .returning();
  return inserted;
}

/**
 * #1294: live, unarchived, assigned work items with a due date in the window, in a non-final
 * state, not yet reminded of this type. The assignee's `person.user_id` supplies the
 * preferences and lead time; the window arithmetic is the legacy task query's.
 * `rearmed` (overdue only) selects the items older than the window that were re-armed by an
 * assignee or due-date change; every other old overdue item stays quiet.
 */
export async function listWorkItemsNeedingReminder(
  windowStart: Date,
  windowEnd: Date,
  reminderType: ReminderType,
  rearmed = false,
  timeZone = "UTC",
) {
  const rows = await db
    .select({
      id: workItemTable.id,
      key: workItemTable.key,
      title: workItemTable.title,
      assigneeId: workItemTable.assigneeId,
      userId: personTable.userId,
      dueDate: workItemTable.dueDate,
      projectId: workItemTable.projectId,
      leadTimeMinutes:
        userNotificationPreferenceTable.dueDateReminderLeadTimeMinutes,
    })
    .from(workItemTable)
    .innerJoin(personTable, eq(personTable.id, workItemTable.assigneeId))
    .innerJoin(stateTable, eq(stateTable.id, workItemTable.stateId))
    .innerJoin(
      stateTemplateTable,
      eq(stateTemplateTable.id, stateTable.stateTemplateId),
    )
    .innerJoin(projectTable, eq(projectTable.id, workItemTable.projectId))
    .leftJoin(
      userNotificationPreferenceTable,
      eq(userNotificationPreferenceTable.userId, personTable.userId),
    )
    .leftJoin(
      workItemReminderSentTable,
      and(
        eq(workItemReminderSentTable.workItemId, workItemTable.id),
        eq(workItemReminderSentTable.reminderType, reminderType),
      ),
    )
    .where(
      and(
        isNotNull(personTable.userId),
        eq(personTable.active, true),
        isNotNull(workItemTable.dueDate),
        // Coarse, indexable bound (partial index work_item_dueDate_idx) around the exact
        // predicate below: the lead time is never negative and at most MAX_REMINDER_LEAD_MINUTES.
        ...(reminderType === "overdue"
          ? rearmed
            ? [
                lte(
                  workItemTable.dueDate,
                  new Date(windowEnd.getTime() + MAX_OVERDUE_THRESHOLD_LAG_MS),
                ),
                sql`EXISTS (SELECT 1 FROM ${workItemReminderSentTable} AS rearm WHERE rearm.work_item_id = ${workItemTable.id} AND rearm.reminder_type = ${REMINDER_REARMED})`,
              ]
            : [
                gte(
                  workItemTable.dueDate,
                  new Date(
                    windowStart.getTime() - MAX_OVERDUE_THRESHOLD_LAG_MS,
                  ),
                ),
                lte(
                  workItemTable.dueDate,
                  new Date(windowEnd.getTime() + MAX_OVERDUE_THRESHOLD_LAG_MS),
                ),
              ]
          : [
              gte(workItemTable.dueDate, windowStart),
              lte(
                workItemTable.dueDate,
                new Date(
                  windowEnd.getTime() + MAX_REMINDER_LEAD_MINUTES * 60_000,
                ),
              ),
            ]),
        isNull(workItemTable.archivedAt),
        isNull(workItemTable.deletedAt),
        isNull(workItemTable.resolvedAt),
        isNull(projectTable.archivedAt),
        isNull(projectTable.deletedAt),
        sql`${stateTemplateTable.group} NOT IN (${sql.join(
          REMINDER_ITEM_FINAL_GROUPS.map((group) => sql`${group}`),
          sql`, `,
        )})`,
        ...(reminderType === "configured_before"
          ? [
              sql`${workItemTable.dueDate} - (COALESCE(${userNotificationPreferenceTable.dueDateReminderLeadTimeMinutes}, 1440) * interval '1 minute') BETWEEN ${windowStart.toISOString()} AND ${windowEnd.toISOString()}`,
            ]
          : []),
        isNull(workItemReminderSentTable.workItemId),
        or(
          isNull(userNotificationPreferenceTable.id),
          eq(userNotificationPreferenceTable.dueDateReminderEnabled, true),
        ),
      ),
    );
  if (reminderType === "configured_before") return rows;
  return rows.filter(
    (row) =>
      row.dueDate &&
      overdueThresholdInScanWindow({
        dueDate: row.dueDate,
        windowStart,
        windowEnd,
        timeZone,
        rearmed,
      }),
  );
}

/**
 * Locks the item (only the work_item row) and returns it only while it is still fully eligible:
 * live, unarchived, unresolved, not in a final state, live project, assignee an active person
 * with a user. `undefined` otherwise.
 */
export async function lockReminderWorkItem(
  workItemId: string,
  executor: Executor,
) {
  const [item] = await executor
    .select({
      dueDate: workItemTable.dueDate,
      assigneeId: workItemTable.assigneeId,
      key: workItemTable.key,
      workspaceId: workItemTable.workspaceId,
      projectId: workItemTable.projectId,
      organisationId: projectTable.organisationId,
    })
    .from(workItemTable)
    .innerJoin(personTable, eq(personTable.id, workItemTable.assigneeId))
    .innerJoin(stateTable, eq(stateTable.id, workItemTable.stateId))
    .innerJoin(
      stateTemplateTable,
      eq(stateTemplateTable.id, stateTable.stateTemplateId),
    )
    .innerJoin(projectTable, eq(projectTable.id, workItemTable.projectId))
    .where(
      and(
        eq(workItemTable.id, workItemId),
        isNull(workItemTable.archivedAt),
        isNull(workItemTable.deletedAt),
        isNull(workItemTable.resolvedAt),
        isNull(projectTable.archivedAt),
        isNull(projectTable.deletedAt),
        eq(personTable.active, true),
        isNotNull(personTable.userId),
        sql`${stateTemplateTable.group} NOT IN (${sql.join(
          REMINDER_ITEM_FINAL_GROUPS.map((group) => sql`${group}`),
          sql`, `,
        )})`,
      ),
    )
    .for("update", { of: workItemTable });
  return item;
}

/**
 * Holds the item's project with `FOR SHARE`, taken before the item lock: the item lock does not
 * serialise a concurrent project archive or delete, so this waits for it and rechecks.
 */
export async function lockLiveReminderProject(
  projectId: string,
  executor: Executor,
) {
  const [project] = await executor
    .select({ id: projectTable.id })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        isNull(projectTable.archivedAt),
        isNull(projectTable.deletedAt),
      ),
    )
    .for("share");
  return project !== undefined;
}

/** Records the reminder; `undefined` when it was already recorded for this item and type. */
export async function insertWorkItemReminderSent(
  workItemId: string,
  reminderType: ReminderType,
  executor: Executor = db,
) {
  const [inserted] = await executor
    .insert(workItemReminderSentTable)
    .values({ workItemId, reminderType })
    .onConflictDoNothing()
    .returning();
  return inserted;
}

/**
 * A due-date or assignee change makes the item eligible for its reminders again, including an
 * overdue one older than the scan window (the `rearmed` marker, see `listWorkItemsNeedingReminder`).
 */
export async function clearWorkItemReminders(
  workItemId: string,
  executor: Executor = db,
) {
  await executor
    .delete(workItemReminderSentTable)
    .where(eq(workItemReminderSentTable.workItemId, workItemId));
  await executor
    .insert(workItemReminderSentTable)
    .values({ workItemId, reminderType: REMINDER_REARMED });
}

/** Re-arms only items made overdue by this timezone change, without replaying older backlog. */
export async function rearmNewlyOverdueWorkItemsForTimezoneChange(
  previousTimezone: string,
  nextTimezone: string,
  now: Date,
  executor: Executor,
) {
  if (previousTimezone === nextTimezone) return 0;
  const rows = await executor
    .select({ id: workItemTable.id, dueDate: workItemTable.dueDate })
    .from(workItemTable)
    .innerJoin(personTable, eq(personTable.id, workItemTable.assigneeId))
    .innerJoin(stateTable, eq(stateTable.id, workItemTable.stateId))
    .innerJoin(
      stateTemplateTable,
      eq(stateTemplateTable.id, stateTable.stateTemplateId),
    )
    .innerJoin(projectTable, eq(projectTable.id, workItemTable.projectId))
    .where(
      and(
        isNotNull(personTable.userId),
        eq(personTable.active, true),
        isNotNull(workItemTable.dueDate),
        gte(
          workItemTable.dueDate,
          new Date(now.getTime() - MAX_OVERDUE_THRESHOLD_LAG_MS),
        ),
        lte(
          workItemTable.dueDate,
          new Date(now.getTime() + MAX_OVERDUE_THRESHOLD_LAG_MS),
        ),
        isNull(workItemTable.archivedAt),
        isNull(workItemTable.deletedAt),
        isNull(workItemTable.resolvedAt),
        isNull(projectTable.archivedAt),
        isNull(projectTable.deletedAt),
        sql`${stateTemplateTable.group} NOT IN ('completed', 'cancelled')`,
        sql`NOT EXISTS (SELECT 1 FROM ${workItemReminderSentTable} AS sent WHERE sent.work_item_id = ${workItemTable.id} AND sent.reminder_type = 'overdue')`,
      ),
    );
  const newlyOverdue = rows.filter(
    (row) =>
      row.dueDate &&
      !isPastDue(row.dueDate, now, previousTimezone) &&
      isPastDue(row.dueDate, now, nextTimezone),
  );
  if (!newlyOverdue.length) return 0;
  await executor
    .insert(workItemReminderSentTable)
    .values(
      newlyOverdue.map(({ id }) => ({
        workItemId: id,
        reminderType: REMINDER_REARMED,
      })),
    )
    .onConflictDoNothing();
  return newlyOverdue.length;
}

export async function rearmNewlyOverdueTasksForTimezoneChange(
  previousTimezone: string,
  nextTimezone: string,
  now: Date,
  executor: Executor,
) {
  if (previousTimezone === nextTimezone) return 0;
  const rows = await executor
    .select({ id: taskTable.id, dueDate: taskTable.dueDate })
    .from(taskTable)
    .leftJoin(columnTable, eq(taskTable.columnId, columnTable.id))
    .where(
      and(
        isNotNull(taskTable.userId),
        isNotNull(taskTable.dueDate),
        gte(
          taskTable.dueDate,
          new Date(now.getTime() - MAX_OVERDUE_THRESHOLD_LAG_MS),
        ),
        lte(
          taskTable.dueDate,
          new Date(now.getTime() + MAX_OVERDUE_THRESHOLD_LAG_MS),
        ),
        or(isNull(columnTable.isFinal), eq(columnTable.isFinal, false)),
        sql`NOT EXISTS (SELECT 1 FROM ${taskReminderSentTable} AS sent WHERE sent.task_id = ${taskTable.id} AND sent.reminder_type = 'overdue')`,
      ),
    )
    .orderBy(asc(taskTable.id))
    .for("share", { of: taskTable });
  const newlyOverdue = rows.filter(
    (row) =>
      row.dueDate &&
      !isPastDue(row.dueDate, now, previousTimezone) &&
      isPastDue(row.dueDate, now, nextTimezone),
  );
  if (!newlyOverdue.length) return 0;
  await executor
    .insert(taskReminderSentTable)
    .values(
      newlyOverdue.map(({ id }) => ({
        taskId: id,
        reminderType: REMINDER_REARMED,
      })),
    )
    .onConflictDoNothing({
      target: [
        taskReminderSentTable.taskId,
        taskReminderSentTable.reminderType,
      ],
    });
  return newlyOverdue.length;
}

/**
 * The live facts one SLA scan pass compares the open items against: the database clock, then
 * the items, their pauses, cached states and service calendars.
 */
export async function readSlaScanSnapshot(itemIds: readonly string[]) {
  const clock = await db.execute<{ now: string }>(
    sql`SELECT clock_timestamp()::text AS now`,
  );
  if (!clock.rows[0]) throw new Error("Database clock unavailable");
  const ids = [...itemIds];
  const [items, pauses, cached] = await Promise.all([
    db
      .select({
        id: workItemTable.id,
        workspaceId: workItemTable.workspaceId,
        typeId: workItemTable.typeId,
        priority: workItemTable.priority,
        slaPolicyVersionId: workItemTable.slaPolicyVersionId,
        slaStartedAt: workItemTable.slaStartedAt,
        createdAt: workItemTable.createdAt,
        firstResponseAt: workItemTable.firstResponseAt,
        resolvedAt: workItemTable.resolvedAt,
      })
      .from(workItemTable)
      .where(
        and(
          inArray(workItemTable.id, ids),
          isNull(workItemTable.resolvedAt),
          isNull(workItemTable.archivedAt),
          isNull(workItemTable.deletedAt),
          isNotNull(workItemTable.slaPolicyVersionId),
        ),
      )
      .orderBy(asc(workItemTable.id)),
    db
      .select()
      .from(slaPauseTable)
      .where(inArray(slaPauseTable.workItemId, ids))
      .orderBy(asc(slaPauseTable.startedAt)),
    db
      .select()
      .from(workItemSlaCacheTable)
      .where(inArray(workItemSlaCacheTable.workItemId, ids)),
  ]);
  const versionIds = [
    ...new Set(
      items.flatMap((item) =>
        item.slaPolicyVersionId ? [item.slaPolicyVersionId] : [],
      ),
    ),
  ];
  const calendars = versionIds.length
    ? await db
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
            eq(slaPolicyVersionTable.calendarId, serviceCalendarTable.id),
            eq(
              slaPolicyVersionTable.workspaceId,
              serviceCalendarTable.workspaceId,
            ),
          ),
        )
        .where(inArray(slaPolicyVersionTable.id, versionIds))
    : [];
  return {
    now: new Date(clock.rows[0].now),
    items,
    pauses,
    cached,
    calendars: calendars.map((calendar) => ({
      ...calendar,
      windows: calendar.windows as JsonValue,
      holidays: calendar.holidays as JsonValue,
    })),
  };
}
