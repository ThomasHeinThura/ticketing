import { reaches } from "@taskdesk/permissions";
import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import db, { schema } from "../database";
import { callerReach } from "../utils/caller-reach";
import { hasProjectReadCapability } from "../utils/has-project-reach";
import { projectBulkReplayResult } from "./bulk-replay";
import type { BulkWorkItemResult } from "./controllers/bulk-work-items";
import { listBulkReplayTargets } from "./repository";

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

/**
 * Replays never expose cached details for rows outside live reach or live
 * credential-aware `work_item:read`. The mutation capability that originally
 * ran is deliberately irrelevant here: a replay performs no mutation, and a
 * caller who may still read the row keeps the original receipt even after
 * losing the write grant.
 */
export async function revalidateBulkWorkItemResult(
  c: Context,
  workspaceId: string,
  result: BulkWorkItemResult,
  requestedKeys: readonly string[],
): Promise<BulkWorkItemResult> {
  const keys = [
    ...new Set([
      ...result.succeeded,
      ...result.failed
        .filter(({ reason }) => reason !== "Work item not found")
        .map(({ id }) => id),
    ]),
  ];
  if (keys.length === 0) return result;

  // Archived rows stay readable (an archive replay still reports its original
  // success); the repository query excludes only soft-deleted items/projects.
  const rows = await listBulkReplayTargets(db, workspaceId, keys);
  const reach = await callerReach(c, c.get("userId"));
  const identity = reach.identity;
  const projects = new Map(
    (await reach.projectFactsFor([workspaceId])).map((row) => [row.id, row]),
  );
  const found = new Set<string>();
  const unreadable = new Set<string>();

  for (const row of rows) {
    found.add(row.key);
    const project = projects.get(row.projectId);
    if (!project || project.deleted || !identity) {
      unreadable.add(row.key);
      continue;
    }
    const context = {
      ...project,
      projectId: row.projectId,
      workItemId: row.id,
    };
    if (
      !reaches(identity, context) ||
      !hasProjectReadCapability(
        identity,
        "work_item:read",
        "work_item",
        context,
      )
    ) {
      unreadable.add(row.key);
    }
  }
  for (const key of keys) {
    if (!found.has(key)) unreadable.add(key);
  }
  return projectBulkReplayResult(result, unreadable, requestedKeys);
}
