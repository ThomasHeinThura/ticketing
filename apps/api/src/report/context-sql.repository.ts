import { type SQL, sql } from "drizzle-orm";

/** The source creation time of imported work, if older than the local row. */
export function effectiveCreatedAtSql(alias = "w"): SQL {
  const item = sql.identifier(alias);
  return sql`LEAST(${item}.created_at, COALESCE(
    (SELECT min(a.created_at) FROM activity a WHERE a.work_item_id = ${item}.id
      AND a.verb = 'created' AND a.origin = 'imported'), ${item}.created_at))`;
}

/**
 * `isPastDue(dueDate, now, timeZone)` in SQL: a due date is overdue from the first instant of the
 * calendar day after it in the instance zone. A date-only value is stored as UTC midnight and keeps
 * its literal date (`dueCalendarDate`); any other instant keeps its date in the zone. Local
 * calendar dates are compared because a local midnight can be skipped or repeated.
 */
export function overdueDueDateSql(
  now: Date,
  timeZone: string,
  alias = "w",
): SQL {
  const due = sql`${sql.identifier(alias)}.due_date`;
  return sql`(${due} IS NOT NULL AND (${now.toISOString()}::timestamptz AT TIME ZONE ${timeZone}::text)::date >
    (CASE WHEN ${due}::time = '00:00:00' THEN ${due}::date
      ELSE ((${due} AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone}::text)::date END))`;
}

/**
 * Only an untouched imported row can use its source history as its last change. The importer
 * leaves `updated_at = created_at` and every later edit moves it past `created_at`, so
 * `updated_at <= created_at` is the exact baseline. Native rows the import itself wrote
 * (assignee, labels, ...) are ignored: only imported journal rows and the source update time count.
 */
export function effectiveStaleAtSql(alias = "w"): SQL {
  const item = sql.identifier(alias);
  return sql`CASE WHEN EXISTS (SELECT 1 FROM activity a0 WHERE a0.work_item_id = ${item}.id
      AND a0.verb = 'created' AND a0.origin = 'imported')
    AND ${item}.updated_at <= ${item}.created_at
    THEN GREATEST(
      (SELECT max(a.created_at) FROM activity a WHERE a.work_item_id = ${item}.id AND a.origin = 'imported'),
      (SELECT max(ip.source_updated_at) FROM external_link ip WHERE ip.work_item_id = ${item}.id
        AND ip.entity_type = 'work_item' AND ip.origin = 'imported'
        -- The source-time bounds of imports/writer/time.ts; never later than the import that wrote it.
        AND ip.source_updated_at >= '1990-01-01T00:00:00'::timestamp
        AND ip.source_updated_at <= COALESCE(ip.last_seen_at, ${item}.created_at)),
      ${effectiveCreatedAtSql(alias)}) ELSE ${item}.updated_at END`;
}
