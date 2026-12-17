import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Context } from "hono";
import db, { schema } from "../database";
import { callerReach } from "../utils/caller-reach";
import type { BulkWorkItemResult } from "./controllers/bulk-work-items";

export type BulkItemDecision =
  | "ok"
  | "not_found"
  | "forbidden"
  | { readonly decision: "ok"; readonly projectId: string };

export type BulkWorkItemCapability =
  | "work_item:delete"
  | "work_item:assign"
  | "work_item:set_priority"
  | "work_item:update"
  | "work_item:transition";

/**
 * Per-item authorisation for `POST /api/work-items/bulk`, whose request names many items and
 * so cannot use the single-item `requireWorkItemReach()` middleware. For each key it answers
 * the same two questions the single-item routes answer, from the same decision source
 * (`utils/caller-reach.ts`):
 *  - project REACH: a missing item, an item in another workspace and an unreachable item are
 *    all `not_found` (`WI-25`: one shared reason);
 *  - the operation's project-level CAPABILITY (`work_item:delete` / `work_item:assign` /
 *    `work_item:set_priority` / `work_item:update` / `work_item:transition`):
 *    reachable without it is `forbidden`.
 */
export async function workItemBulkAuthoriser(
  c: Context,
  userId: string,
  workspaceId: string,
  capability: BulkWorkItemCapability,
): Promise<(key: string) => Promise<BulkItemDecision>> {
  const reach = await callerReach(c, userId);
  return async (key) => {
    const [row] = await db
      .select({
        id: schema.workItemTable.id,
        projectId: schema.workItemTable.projectId,
        workspaceId: schema.workItemTable.workspaceId,
      })
      .from(schema.workItemTable)
      .innerJoin(
        schema.projectTable,
        eq(schema.workItemTable.projectId, schema.projectTable.id),
      )
      .where(
        and(
          eq(schema.workItemTable.key, key),
          eq(schema.workItemTable.workspaceId, workspaceId),
          isNull(schema.workItemTable.deletedAt),
          isNull(schema.workItemTable.archivedAt),
          isNull(schema.projectTable.deletedAt),
        ),
      )
      .limit(1);
    if (!row || !(await reach.reaches(row))) return "not_found";
    return (await reach.can(capability, row))
      ? { decision: "ok", projectId: row.projectId }
      : "forbidden";
  };
}

/** Replays never expose cached details for rows outside live reach or capability. */
export async function revalidateBulkWorkItemResult(
  c: Context,
  workspaceId: string,
  capability: BulkWorkItemCapability,
  result: BulkWorkItemResult,
): Promise<BulkWorkItemResult> {
  const keys = [
    ...result.succeeded,
    ...result.failed
      .filter(({ reason }) => reason !== "Work item not found")
      .map(({ id }) => id),
  ];
  if (keys.length === 0) return result;

  // An authorized archive replay still reports the original success.
  const rows = await db
    .select({
      id: schema.workItemTable.id,
      key: schema.workItemTable.key,
      projectId: schema.workItemTable.projectId,
      workspaceId: schema.workItemTable.workspaceId,
      organisationId: schema.projectTable.organisationId,
    })
    .from(schema.workItemTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.workItemTable.projectId, schema.projectTable.id),
    )
    .where(
      and(
        eq(schema.workItemTable.workspaceId, workspaceId),
        inArray(schema.workItemTable.key, keys),
        isNull(schema.workItemTable.deletedAt),
        isNull(schema.projectTable.deletedAt),
      ),
    );
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const reach = await callerReach(c, c.get("userId"));
  const failures = new Map<string, string>();
  for (const key of keys) {
    const row = byKey.get(key);
    if (!row || !(await reach.reaches(row)))
      failures.set(key, "Work item not found");
    else if (!(await reach.can(capability, row)))
      failures.set(key, "Insufficient permissions");
  }
  if (failures.size === 0) return result;
  return {
    succeeded: result.succeeded.filter((key) => !failures.has(key)),
    failed: [
      ...result.failed.map((entry) => ({
        id: entry.id,
        reason: failures.get(entry.id) ?? entry.reason,
      })),
      ...result.succeeded.flatMap((id) => {
        const reason = failures.get(id);
        return reason === undefined ? [] : [{ id, reason }];
      }),
    ],
  };
}
