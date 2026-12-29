import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import type { Transaction } from "../database/executor";
import { z } from "../openapi";
import {
  assertProjectStillLive,
  assertWorkItemStillLive,
  workItemProjectChanged,
} from "../work-item/assert-work-item-live";
import { lockWorkItemProjectsShare } from "../work-item/repository";
import {
  loadRelationReplayEndpoints,
  loadRelationReplayRow,
} from "./replay.repository";
import { findEndpoint } from "./repository";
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
  const sourceKey = z.string().min(1).safeParse(key);
  if (!input.success || !sourceKey.success) unavailable();

  const workspaceId = c.get("workspaceId") as string;
  await db.transaction(async (tx) => {
    // Target-first precedence: the requested endpoints are resolved from the
    // request keys within this workspace before the parked receipt is examined,
    // so a missing or purged request target keeps the fresh write's ordinary 404
    // even when the stored receipt is malformed or inconsistent. The unlocked key
    // lookup only resolves the requested IDs; the rows are then locked in the
    // approved project -> endpoint -> relation order and judged for liveness
    // before receipt parsing, exactly as a fresh write would judge its targets.
    const requestedSource = await findEndpoint(key, workspaceId, tx);
    const requestedTarget = await findEndpoint(
      input.data.targetKey,
      workspaceId,
      tx,
    );
    if (!requestedSource || !requestedTarget)
      throw new HTTPException(404, { message: "Work item not found" });

    const lockedProjectIds = await lockWorkItemProjectsShare(tx, [
      requestedSource.id,
      requestedTarget.id,
    ]);
    const endpoints = await loadRelationReplayEndpoints(tx, [
      requestedSource.id,
      requestedTarget.id,
    ]);
    const lockedSource = endpoints.find(
      (endpoint) => endpoint.id === requestedSource.id,
    );
    const lockedTarget = endpoints.find(
      (endpoint) => endpoint.id === requestedTarget.id,
    );
    if (!lockedSource || !lockedTarget)
      throw new HTTPException(404, { message: "Work item not found" });
    for (const endpoint of [lockedSource, lockedTarget]) {
      assertWorkItemStillLive(endpoint);
      if (endpoint.workspaceId !== workspaceId)
        throw new HTTPException(404, { message: "Work item not found" });
    }
    for (const projectId of [
      ...new Set(endpoints.map((endpoint) => endpoint.projectId)),
    ].sort()) {
      if (!lockedProjectIds.has(projectId)) throw workItemProjectChanged();
      await assertProjectStillLive(tx, projectId);
    }

    const body = createRelationReceiptSchema.safeParse(receipt);
    if (!body.success) unavailable();
    if (body.data.type !== input.data.type) unavailable();

    // A `relates` write can return the pre-existing row in either direction
    // (`findExisting` matches symmetrically); directed types always insert and
    // return the exact requested direction. A receipt naming any other endpoint
    // is inconsistent with the live requested pair and fails closed here rather
    // than locking arbitrary receipt-controlled rows out of order.
    if (lockedSource.key !== key || lockedTarget.key !== input.data.targetKey)
      unavailable();
    const exact =
      body.data.sourceId === lockedSource.id &&
      body.data.targetId === lockedTarget.id;
    const flipped =
      input.data.type === "relates" &&
      body.data.sourceId === lockedTarget.id &&
      body.data.targetId === lockedSource.id;
    if (!exact && !flipped) unavailable();
    const source = endpoints.find(
      (endpoint) => endpoint.id === body.data.sourceId,
    );
    const target = endpoints.find(
      (endpoint) => endpoint.id === body.data.targetId,
    );
    if (!source || !target) unavailable();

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
