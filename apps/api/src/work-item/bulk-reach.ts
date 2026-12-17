import { reaches } from "@taskdesk/permissions";
import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import db, { schema } from "../database";
import { callerReach } from "../utils/caller-reach";
import {
  hasProjectReadCapability,
  ownerAuthorityView,
} from "../utils/has-project-reach";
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

/** Replays never expose cached details for rows outside live reach or capability. */
export async function revalidateBulkWorkItemResult(
  c: Context,
  workspaceId: string,
  capability: BulkWorkItemCapability,
  result: BulkWorkItemResult,
  requestedKeys: readonly string[],
): Promise<BulkWorkItemResult> {
  const keys = [
    ...result.succeeded,
    ...result.failed
      .filter(({ reason }) => reason !== "Work item not found")
      .map(({ id }) => id),
  ];
  if (keys.length === 0) return result;

  // An authorized archive replay still reports the original success.
  const rows = await listBulkReplayTargets(db, workspaceId, keys);
  const reach = await callerReach(c, c.get("userId"));
  const identity = reach.identity;
  const authority =
    identity && (c.get("apiKey") ? ownerAuthorityView(identity) : identity);
  const projects = new Map(
    (await reach.projectFactsFor([workspaceId])).map((row) => [row.id, row]),
  );
  const reasons = new Map(result.failed.map(({ id, reason }) => [id, reason]));
  const redacted = new Set<string>();
  const setFailure = (key: string, reason: string) => {
    if (reasons.get(key) === reason) return;
    reasons.set(key, reason);
    redacted.add(key);
  };
  const found = new Set<string>();
  for (const row of rows) {
    found.add(row.key);
    const project = projects.get(row.projectId);
    const context = project && {
      ...project,
      projectId: row.projectId,
      workItemId: row.id,
    };
    if (!identity || !context || !reaches(identity, context)) {
      setFailure(row.key, "Work item not found");
    } else if (
      !authority ||
      !hasProjectReadCapability(authority, capability, "work_item", context)
    ) {
      setFailure(row.key, "Insufficient permissions");
    }
  }
  for (const key of keys) {
    if (found.has(key)) continue;
    setFailure(key, "Work item not found");
  }
  if (redacted.size === 0) return result;
  const succeeded = result.succeeded.filter((key) => !redacted.has(key));
  // Place newly hidden successes where an ordinary failed item would have appeared.
  const failedKeys =
    succeeded.length !== result.succeeded.length
      ? [...new Set(requestedKeys)]
      : result.failed.map(({ id }) => id);
  return {
    succeeded,
    failed: failedKeys.flatMap((id) => {
      const reason = reasons.get(id);
      return reason === undefined ? [] : [{ id, reason }];
    }),
  };
}
