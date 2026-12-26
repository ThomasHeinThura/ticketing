import { type SQL, sql } from "drizzle-orm";

/** The source creation time of imported work, if older than the local row. */
export function effectiveCreatedAtSql(alias = "w"): SQL {
  const item = sql.identifier(alias);
  return sql`LEAST(${item}.created_at, COALESCE(
    (SELECT min(a.created_at) FROM activity a WHERE a.work_item_id = ${item}.id
      AND a.verb = 'created' AND a.origin = 'imported'), ${item}.created_at))`;
}

/** Only untouched imported rows can use historical activity as their last change. */
export function effectiveStaleAtSql(alias = "w"): SQL {
  const item = sql.identifier(alias);
  return sql`CASE WHEN EXISTS (SELECT 1 FROM activity a0 WHERE a0.work_item_id = ${item}.id
      AND a0.verb = 'created' AND a0.origin = 'imported')
    AND abs(extract(epoch FROM (${item}.updated_at - ${item}.created_at))) <= 60
    THEN COALESCE((SELECT max(a.created_at) FROM activity a WHERE a.work_item_id = ${item}.id),
      ${effectiveCreatedAtSql(alias)}) ELSE ${item}.updated_at END`;
}
