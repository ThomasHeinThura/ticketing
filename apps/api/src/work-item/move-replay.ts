import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "../openapi";
import {
  authoriseMoveSourceOnReplay,
  authoriseMoveTarget,
} from "./move-authorisation";
import { MAX_MOVE_SUBTREE } from "./move-plan";
import {
  loadMoveReplayEvidence,
  type MoveReplayEvidence,
} from "./move-replay.repository";
import { moveWorkItemBody } from "./schema";

const replayTimestamp = z.string().datetime({ offset: true });
const nullableReplayTimestamp = replayTimestamp.nullable();

const replayedMoveWorkItemRow = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  workspaceId: z.string(),
  typeId: z.string(),
  number: z.number().int().positive(),
  key: z.string(),
  title: z.string(),
  description: z.unknown().nullable(),
  stateId: z.string(),
  priority: z.string().nullable(),
  assigneeId: z.string().nullable(),
  requesterId: z.string().nullable(),
  parentId: z.string().nullable(),
  serviceId: z.string().nullable(),
  cycleId: z.string().nullable(),
  moduleId: z.string().nullable(),
  estimatePointId: z.string().nullable(),
  slaStartedAt: nullableReplayTimestamp,
  slaPolicyVersionId: z.string().nullable(),
  firstResponseAt: nullableReplayTimestamp,
  resolvedAt: nullableReplayTimestamp,
  position: z.string(),
  customerVisibility: z.string(),
  startDate: nullableReplayTimestamp,
  dueDate: nullableReplayTimestamp,
  archivedAt: nullableReplayTimestamp,
  deletedAt: nullableReplayTimestamp,
  version: z.number().int().positive(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});

export const replayedMoveWorkItem = z.strictObject({
  item: replayedMoveWorkItemRow,
  moved: z
    .array(
      z.strictObject({
        id: z.string(),
        fromKey: z.string(),
        toKey: z.string(),
      }),
    )
    .min(1)
    .max(MAX_MOVE_SUBTREE),
  detachedChildKeys: z.array(z.string()),
  droppedLabelCount: z.number().int().nonnegative(),
});

export type MoveWorkItemReplayReceipt = z.infer<typeof replayedMoveWorkItem>;

export function unavailableMoveReplay(): never {
  throw new HTTPException(409, {
    message: "work_item_move_replay_result_unavailable",
  });
}

/**
 * Validates everything the receipt itself must prove before any database read: strict shape,
 * attribution to this exact key/body, unique rows, and the root entry connecting the path key to
 * the returned post-move item. Mutable item fields are shape-checked only; the immutable journal
 * and alias rows below prove the move itself.
 */
export function validateMoveReplayEnvelope(input: {
  receipt: unknown;
  key: string;
  targetProjectId: string;
  moveChildren: boolean;
  workspaceId: string;
}): MoveWorkItemReplayReceipt | undefined {
  const parsed = replayedMoveWorkItem.safeParse(input.receipt);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  if (receipt.item.projectId !== input.targetProjectId) return undefined;
  if (receipt.item.workspaceId !== input.workspaceId) return undefined;

  const ids = new Set<string>();
  const fromKeys = new Set<string>();
  const toKeys = new Set<string>();
  let root: MoveWorkItemReplayReceipt["moved"][number] | undefined;
  for (const entry of receipt.moved) {
    if (ids.has(entry.id) || fromKeys.has(entry.fromKey)) return undefined;
    if (toKeys.has(entry.toKey)) return undefined;
    ids.add(entry.id);
    fromKeys.add(entry.fromKey);
    toKeys.add(entry.toKey);
    if (entry.fromKey === input.key) root = entry;
  }
  if (!root || root.id !== receipt.item.id) return undefined;
  if (root.toKey !== receipt.item.key) return undefined;
  if (!ids.has(receipt.item.id)) return undefined;

  const detached = new Set<string>();
  for (const key of receipt.detachedChildKeys) {
    if (detached.has(key) || fromKeys.has(key)) return undefined;
    detached.add(key);
  }
  if (input.moveChildren && receipt.detachedChildKeys.length > 0)
    return undefined;
  if (!input.moveChildren && receipt.moved.length !== 1) return undefined;
  return receipt;
}

type MoveActivityFact = {
  sourceProjectId: string;
  sourceKey: string;
  targetProjectId: string;
  targetKey: string;
  moveChildren: boolean;
};

function projectMoveFact(row: {
  oldValue: unknown;
  newValue: unknown;
  payload: unknown;
}): MoveActivityFact | undefined {
  if (
    typeof row.oldValue !== "object" ||
    row.oldValue === null ||
    typeof row.newValue !== "object" ||
    row.newValue === null ||
    typeof row.payload !== "object" ||
    row.payload === null
  )
    return undefined;
  const oldValue = row.oldValue as Record<string, unknown>;
  const newValue = row.newValue as Record<string, unknown>;
  const payload = row.payload as Record<string, unknown>;
  if (
    typeof oldValue.projectId !== "string" ||
    typeof oldValue.key !== "string" ||
    typeof newValue.projectId !== "string" ||
    typeof newValue.key !== "string" ||
    typeof payload.moveChildren !== "boolean"
  )
    return undefined;
  return {
    sourceProjectId: oldValue.projectId,
    sourceKey: oldValue.key,
    targetProjectId: newValue.projectId,
    targetKey: newValue.key,
    moveChildren: payload.moveChildren,
  };
}

/**
 * Binds the receipt to the immutable journal and key-alias rows the original transaction wrote.
 * Repeated later moves cannot forge these `(work item, from key, to project, to key)` facts: old
 * keys are globally retired, and activity rows are append-only.
 */
export function bindMoveReplayEvidence(input: {
  receipt: MoveWorkItemReplayReceipt;
  targetProjectId: string;
  moveChildren: boolean;
  evidence: MoveReplayEvidence;
}): { sourceProjectId: string } | undefined {
  let sourceProjectId: string | undefined;
  for (const entry of input.receipt.moved) {
    const alias = input.evidence.aliases.find(
      (row) => row.oldKey === entry.fromKey,
    );
    if (!alias || alias.workItemId !== entry.id) return undefined;

    const fact = input.evidence.activities
      .filter((row) => row.workItemId === entry.id)
      .map(projectMoveFact)
      .find(
        (row) =>
          row !== undefined &&
          row.sourceKey === entry.fromKey &&
          row.targetProjectId === input.targetProjectId &&
          row.targetKey === entry.toKey &&
          row.moveChildren === input.moveChildren,
      );
    if (!fact) return undefined;
    if (sourceProjectId === undefined) sourceProjectId = fact.sourceProjectId;
    else if (sourceProjectId !== fact.sourceProjectId) return undefined;
  }
  return sourceProjectId === undefined ? undefined : { sourceProjectId };
}

/**
 * Live revalidation for `POST /api/v2/work-items/{key}/move`. The route middleware has already
 * re-resolved the moved row and its current project; this adds the two facts only the original
 * handler knew: the immutable move evidence and live authority over BOTH endpoint projects.
 * Authority is deliberately revalidated, while move actionability (state mapping, subtree size,
 * version) is not: the first successful move intentionally invalidated those predicates.
 */
export async function revalidateMoveWorkItemReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const body = moveWorkItemBody.safeParse(await c.req.json());
  if (!body.success) unavailableMoveReplay();
  const key = c.req.param("key");
  const workspaceId = c.get("workspaceId") as string | undefined;
  const userId = c.get("userId") as string | undefined;
  if (!key || !workspaceId || !userId) unavailableMoveReplay();

  const receipt = validateMoveReplayEnvelope({
    receipt: replay,
    key,
    targetProjectId: body.data.targetProjectId,
    moveChildren: body.data.moveChildren,
    workspaceId,
  });
  if (!receipt) unavailableMoveReplay();
  const evidence = await loadMoveReplayEvidence(workspaceId, receipt);
  const bound = bindMoveReplayEvidence({
    receipt,
    targetProjectId: body.data.targetProjectId,
    moveChildren: body.data.moveChildren,
    evidence,
  });
  if (!bound) unavailableMoveReplay();

  await authoriseMoveSourceOnReplay(
    c,
    userId,
    workspaceId,
    bound.sourceProjectId,
  );
  await authoriseMoveTarget(c, userId, workspaceId, body.data.targetProjectId);
}
