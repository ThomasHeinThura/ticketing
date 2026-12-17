import { and, eq, inArray, max, sql } from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import { auditLogTable } from "../database/schema";

/** Fields visible in a project-list row. Edits to staffing, order, private preferences and
 * non-list audit payload never make a project recently updated. */
const PROJECT_LIST_VISIBLE_EDIT_FIELDS = [
  "name",
  "icon",
  "slug",
  "description",
  "kind",
  "supportLevel",
  "serviceCalendarId",
  "defaultCommentVisibility",
  "managerId",
  "startDate",
  "endDate",
  "defaultAssigneeId",
  "status",
  "objective",
  "inScope",
  "outOfScope",
  "successCriteria",
  "statusNote",
] as const;

const PROJECT_LIST_EDIT_ACTIONS = [
  "project.general_settings_updated",
  "project.summary_updated",
] as const;

/** Latest eligible visible-metadata edit for each listed project. One bounded grouped query;
 * the `(entity_type, entity_id, created_at)` audit index keys the per-project probes. */
export async function getProjectListVisibleEditTimestamps(
  workspaceId: string,
  projectIds: readonly string[],
  executor: Executor = db,
): Promise<ReadonlyMap<string, Date>> {
  if (projectIds.length === 0) return new Map();
  const rows = await executor
    .select({
      entityId: auditLogTable.entityId,
      lastProjectEditAt: max(auditLogTable.createdAt),
    })
    .from(auditLogTable)
    .where(
      and(
        eq(auditLogTable.entityType, "project"),
        eq(auditLogTable.workspaceId, workspaceId),
        inArray(auditLogTable.entityId, [...projectIds]),
        inArray(auditLogTable.action, [...PROJECT_LIST_EDIT_ACTIONS]),
        sql`${auditLogTable.after}->'changedFields' ?| ARRAY[${sql.join(
          PROJECT_LIST_VISIBLE_EDIT_FIELDS.map((field) => sql`${field}`),
          sql`, `,
        )}]::text[]`,
      ),
    )
    .groupBy(auditLogTable.entityId);
  return new Map(
    rows.flatMap((row) =>
      row.lastProjectEditAt
        ? [[row.entityId, row.lastProjectEditAt] as const]
        : [],
    ),
  );
}
