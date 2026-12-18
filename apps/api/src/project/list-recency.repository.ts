import { sql } from "drizzle-orm";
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

function sqlTextArray(values: readonly string[]) {
  if (values.length === 0) return sql`ARRAY[]::text[]`;
  return sql`ARRAY[${sql.join([...values], sql`, `)}]::text[]`;
}

/** Latest eligible visible-metadata edit for each listed project. The ordinal `unnest` driving
 * table lets Postgres make one `(entity_type, entity_id, created_at DESC)` index probe per
 * project and stop at that project's newest matching row instead of grouping its whole audit
 * history. */
export async function getProjectListVisibleEditTimestamps(
  workspaceId: string,
  projectIds: readonly string[],
  executor: Executor = db,
): Promise<ReadonlyMap<string, Date>> {
  if (projectIds.length === 0) return new Map();
  const result = await executor.execute(sql`
    WITH requested_project(project_id, project_ord) AS (
      SELECT input.project_id, input.project_ord
      FROM unnest(${sqlTextArray(projectIds)}) WITH ORDINALITY AS input(project_id, project_ord)
    )
    SELECT
      requested.project_id,
      latest.last_project_edit_at
    FROM requested_project AS requested
    LEFT JOIN LATERAL (
      SELECT audit.created_at AS last_project_edit_at
      FROM ${auditLogTable} AS audit
      WHERE audit.entity_type = 'project'
        AND audit.entity_id = requested.project_id
        AND audit.workspace_id = ${workspaceId}
        AND audit.action = ANY(${sqlTextArray(PROJECT_LIST_EDIT_ACTIONS)})
        AND audit.after->'changedFields' ?| ${sqlTextArray(
          PROJECT_LIST_VISIBLE_EDIT_FIELDS,
        )}
      ORDER BY audit.created_at DESC
      LIMIT 1
    ) AS latest ON true
    ORDER BY requested.project_ord
  `);
  const rows = result.rows as unknown as readonly {
    readonly project_id: string;
    readonly last_project_edit_at: Date | null;
  }[];
  return new Map(
    rows.flatMap((row) =>
      row.last_project_edit_at
        ? [[row.project_id, row.last_project_edit_at] as const]
        : [],
    ),
  );
}
