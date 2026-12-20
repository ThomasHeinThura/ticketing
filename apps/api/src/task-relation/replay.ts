import type { ResolvedIdentity } from "@taskdesk/permissions";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import type { Transaction } from "../database/executor";
import { z } from "../openapi";
import type { CallerReachContext } from "../utils/caller-reach";
import {
  loadTaskRelationReplayRow,
  loadTaskRelationReplayTask,
} from "./replay.repository";
import { lockProjectsAndAssertLive } from "./repository";
import { createTaskRelationBody } from "./schema";

/**
 * Revalidates a parked 200 replay of `POST /api/task-relation` before it is served
 * (issue #1469). The compatibility handler proves the target after validation --
 * reach plus `work_item:update` -- and a parked receipt would skip that check, so a
 * caller who lost target authority could still read the relationship and target id
 * back through the reachable source. The receipt is bound to the current request by
 * the stable relation and task ids it carries, then the same liveness, workspace and
 * authority checks the fresh handler runs are re-proven; anything that cannot be
 * bound or re-proven fails closed.
 */
const createTaskRelationReceiptSchema = z
  .object({
    id: z.string().min(1),
    sourceTaskId: z.string().min(1),
    targetTaskId: z.string().min(1),
    relationType: z.enum(["subtask", "blocks", "related"]),
    createdAt: z.string().datetime(),
  })
  .strict();

function unavailable(): never {
  throw new HTTPException(409, {
    message: "task_relation_replay_result_unavailable",
  });
}

export async function revalidateCreateTaskRelationReplay(
  c: Context,
  receipt: unknown,
  deps: {
    identity: ResolvedIdentity;
    workspaceId: string;
    reachFor: (
      tx: Transaction,
    ) => Promise<Pick<CallerReachContext, "reaches" | "can">>;
  },
) {
  const input = createTaskRelationBody.safeParse(await c.req.json());
  const body = createTaskRelationReceiptSchema.safeParse(receipt);
  if (!input.success || !body.success) unavailable();
  if (
    body.data.sourceTaskId !== input.data.sourceTaskId ||
    body.data.targetTaskId !== input.data.targetTaskId ||
    body.data.relationType !== input.data.relationType
  )
    unavailable();

  const { identity, workspaceId, reachFor } = deps;
  await db.transaction(async (tx) => {
    // Write-path lock order (`lockTasksInStableOrder`): both tasks in sorted id
    // order, never request order, then the projects, and the relation row's
    // immutable tuple last. The per-endpoint answers below are evaluated only
    // after both task loads complete, so their priority is unchanged by the sort.
    const tasks = new Map<
      string,
      Awaited<ReturnType<typeof loadTaskRelationReplayTask>>
    >();
    for (const taskId of [
      ...new Set([input.data.sourceTaskId, input.data.targetTaskId]),
    ].sort()) {
      tasks.set(
        taskId,
        await loadTaskRelationReplayTask(tx, identity, taskId, workspaceId),
      );
    }
    const source = tasks.get(input.data.sourceTaskId);
    if (!source)
      throw new HTTPException(404, { message: "Source task not found" });
    const target = tasks.get(input.data.targetTaskId);
    if (!target)
      throw new HTTPException(404, { message: "Target task not found" });
    await lockProjectsAndAssertLive(tx, identity, [
      source.projectId,
      target.projectId,
    ]);

    const row = await loadTaskRelationReplayRow(tx, body.data.id);
    if (!row) unavailable();
    if (
      row.sourceTaskId !== body.data.sourceTaskId ||
      row.targetTaskId !== body.data.targetTaskId ||
      row.relationType !== body.data.relationType ||
      row.createdAt.toISOString() !== body.data.createdAt
    )
      unavailable();

    // Authority is re-proven only once the receipt fully binds to the locked
    // current state, and read through this transaction's own executor rather
    // than the shared pool, so the authority facts are the same committed state
    // the task locks above protect.
    const reach = await reachFor(tx);
    // The fresh path gates the source at project level before the target is even
    // looked at (`scopeToSourceTask`): reach is already re-proven by the locked
    // load above, and the missing half -- `work_item:update` on the source's
    // locked current project -- is what a parked receipt would otherwise skip.
    if (!(await reach.can("work_item:update", source)))
      throw new HTTPException(403, { message: "Insufficient permissions" });
    if (
      !(await reach.reaches(target)) ||
      !(await reach.can("work_item:update", target))
    )
      throw new HTTPException(404, { message: "Target task not found" });
  });
}
