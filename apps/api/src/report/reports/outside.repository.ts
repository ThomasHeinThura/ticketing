import { sql } from "drizzle-orm";
import {
  effectiveCreatedAtSql,
  itemFilterSql,
  num,
  selectRows,
  tsn,
} from "../context";
import type { ReportContext } from "../types";

/** Items created before `window.from` and still relevant: the "outside the window" total (RP-5). */
export async function countOutside(
  ctx: ReportContext,
  column: "created_at" | "resolved_at" | "first_response_at",
  extra: ReturnType<typeof sql> = sql`true`,
): Promise<number> {
  const at =
    column === "created_at"
      ? effectiveCreatedAtSql()
      : sql`w.${sql.raw(column)}`;
  ctx.snapshots.sources.liveComponents.add("outside_window");
  const [row] = await selectRows<{ n: string }>(sql`SELECT count(*) AS n
    FROM work_item w
    JOIN project p ON p.id = w.project_id
    JOIN state s ON s.id = w.state_id
    JOIN state_template st ON st.id = s.state_template_id
    WHERE w.workspace_id = ${ctx.workspaceId}
      AND w.deleted_at IS NULL AND p.deleted_at IS NULL
      AND ${ctx.reach} AND ${itemFilterSql(ctx)} AND ${extra}
      AND ${at} IS NOT NULL
      AND ${at} < ${tsn(ctx.window.from)}`);
  return num(row?.n);
}
