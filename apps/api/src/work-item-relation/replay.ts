import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import type { Transaction } from "../database/executor";
import { z } from "../openapi";
import {
  assertProjectStillLive,
  assertWorkItemStillLive,
} from "../work-item/assert-work-item-live";
import {
  loadRelationReplayEndpoints,
  loadRelationReplayRow,
} from "./replay.repository";
import { createRelationBody, relationTypes } from "./schema";
import type { RelationAuthorizer } from "./service";

/**
 * Revalidates a parked 200 replay of `POST /work-items/{key}/relations` before it is
 * served (issue #1469). The route guards cover the source item only; the writer's
 * both-endpoint checks (live, same workspace, projects live, update-authorized) are
 * handler-level and would otherwise be skipped by the parked receipt, disclosing the
 * relationship and target ID once target authority is lost. The receipt is bound to the
 * current request through the stable relation and endpoint IDs it carries; anything that
 * cannot be bound or re-proven fails closed.
 */
const createRelationReceiptSchema = z
  .object({
    id: z.string().min(1),
    sourceId: z.string().min(1),
    targetId: z.string().min(1),
    type: z.enum(relationTypes),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();

function unavailable(): never {
  throw new HTTPException(409, {
    message: "relation_replay_result_unavailable",
  });
}

export async function revalidateCreateWorkItemRelationReplay(
  c: Context,
  key: string,
  receipt: unknown,
  accessFor: (tx: Transaction) => Promise<{ authorize: RelationAuthorizer }>,
) {
  const input = createRelationBody.safeParse(await c.req.json());
  const body = createRelationReceiptSchema.safeParse(receipt);
  const sourceKey = z.string().min(1).safeParse(key);
  if (!input.success || !body.success || !sourceKey.success) unavailable();
  if (body.data.type !== input.data.type) unavailable();

  const workspaceId = c.get("workspaceId") as string;
  await db.transaction(async (tx) => {
    // Approved relation mutation lock order (`loadRelationDeletionTarget` and the
    // create/delete write paths): every endpoint first, then projects in id order,
    // and the relation row's immutable tuple last. Locking the relation row before
    // the endpoints inverts the order the removal approval flow locks them in.
    const endpoints = await loadRelationReplayEndpoints(tx, [
      body.data.sourceId,
      body.data.targetId,
    ]);
    const source = endpoints.find(
      (endpoint) => endpoint.id === body.data.sourceId,
    );
    const target = endpoints.find(
      (endpoint) => endpoint.id === body.data.targetId,
    );
    if (!source || !target) unavailable();

    // A `relates` write can return the pre-existing row in either direction
    // (`findExisting` matches symmetrically); directed types always insert and
    // return the exact requested direction.
    const exact = source.key === key && target.key === input.data.targetKey;
    const flipped =
      input.data.type === "relates" &&
      source.key === input.data.targetKey &&
      target.key === key;
    if (!exact && !flipped) unavailable();

    for (const endpoint of [source, target]) {
      assertWorkItemStillLive(endpoint);
      if (endpoint.workspaceId !== workspaceId)
        throw new HTTPException(404, { message: "Work item not found" });
    }
    for (const projectId of [
      ...new Set(endpoints.map((endpoint) => endpoint.projectId)),
    ].sort())
      await assertProjectStillLive(tx, projectId);

    const row = await loadRelationReplayRow(tx, body.data.id);
    if (!row) unavailable();
    if (
      row.sourceId !== body.data.sourceId ||
      row.targetId !== body.data.targetId ||
      row.type !== body.data.type ||
      row.createdAt.toISOString() !== body.data.createdAt
    )
      unavailable();

    // Authorization re-reads through this transaction's own executor, not the
    // shared pool: the authority facts are then the same committed state the
    // endpoint and project locks above protect.
    const { authorize } = await accessFor(tx);
    for (const endpoint of [source, target]) await authorize(endpoint);
  });
}
