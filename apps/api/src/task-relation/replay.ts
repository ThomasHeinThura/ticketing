import type { ResolvedIdentity } from "@taskdesk/permissions";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import { z } from "../openapi";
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
    canReachTarget: (task: {
      id: string;
      projectId: string;
      workspaceId: string;
    }) => Promise<boolean>;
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

  const { identity, workspaceId, canReachTarget } = deps;
  await db.transaction(async (tx) => {
    const row = await loadTaskRelationReplayRow(tx, body.data.id);
    if (!row) unavailable();
    if (
      row.sourceTaskId !== body.data.sourceTaskId ||
      row.targetTaskId !== body.data.targetTaskId ||
      row.relationType !== body.data.relationType ||
      row.createdAt.toISOString() !== body.data.createdAt
    )
      unavailable();

    const source = await loadTaskRelationReplayTask(
      tx,
      identity,
      input.data.sourceTaskId,
      workspaceId,
    );
    if (!source)
      throw new HTTPException(404, { message: "Source task not found" });
    const target = await loadTaskRelationReplayTask(
      tx,
      identity,
      input.data.targetTaskId,
      workspaceId,
    );
    if (!target || !(await canReachTarget(target)))
      throw new HTTPException(404, { message: "Target task not found" });
    await lockProjectsAndAssertLive(tx, identity, [
      source.projectId,
      target.projectId,
    ]);
  });
}
