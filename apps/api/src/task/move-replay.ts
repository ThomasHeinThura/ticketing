import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "../openapi";
import {
  authoriseMoveSourceOnReplay,
  authoriseMoveTarget,
} from "../work-item/move-authorisation";
import {
  type LegacyMoveEvidence,
  loadLegacyMoveEvidence,
} from "./move-replay.repository";
import { moveTaskBody } from "./schema";

const replayTimestamp = z.string().datetime({ offset: true });
const nullableReplayTimestamp = replayTimestamp.nullable();

const replayedLegacyTask = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  position: z.number().nullable(),
  number: z.number().nullable(),
  userId: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  status: z.string(),
  columnId: z.string().nullable(),
  priority: z.string(),
  startDate: nullableReplayTimestamp,
  dueDate: nullableReplayTimestamp,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
  version: z.number().int().min(1),
});

export const replayedLegacyMove = z.strictObject({
  task: replayedLegacyTask,
  sourceProjectId: z.string(),
  destinationProjectId: z.string(),
});

export type LegacyMoveReplayReceipt = z.infer<typeof replayedLegacyMove>;

export function unavailableLegacyMoveReplay(): never {
  throw new HTTPException(409, {
    message: "work_item_move_replay_result_unavailable",
  });
}

/** Shape and exact-request attribution for the legacy move receipt. */
export function validateLegacyMoveReplayEnvelope(input: {
  receipt: unknown;
  taskId: string;
  destinationProjectId: string;
  destinationStatus?: string;
}): LegacyMoveReplayReceipt | undefined {
  const parsed = replayedLegacyMove.safeParse(input.receipt);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  if (receipt.task.id !== input.taskId) return undefined;
  if (receipt.destinationProjectId !== input.destinationProjectId)
    return undefined;
  if (receipt.task.projectId !== input.destinationProjectId) return undefined;
  if (receipt.sourceProjectId === receipt.destinationProjectId)
    return undefined;
  if (
    input.destinationStatus !== undefined &&
    receipt.task.status !== input.destinationStatus
  )
    return undefined;
  return receipt;
}

function legacyMoveFact(eventData: unknown):
  | {
      fromProjectId: string;
      toProjectId: string;
      newStatus: string;
    }
  | undefined {
  if (typeof eventData !== "object" || eventData === null) return undefined;
  const value = eventData as Record<string, unknown>;
  if (
    typeof value.fromProjectId !== "string" ||
    typeof value.toProjectId !== "string" ||
    typeof value.newStatus !== "string"
  )
    return undefined;
  return {
    fromProjectId: value.fromProjectId,
    toProjectId: value.toProjectId,
    newStatus: value.newStatus,
  };
}

/**
 * Binds the receipt to the legacy append-only `task_activity` move row and the task's immutable
 * creation instant. Later moves or edits do not invalidate the historical response.
 */
export function legacyMoveEvidenceMatches(input: {
  receipt: LegacyMoveReplayReceipt;
  evidence: LegacyMoveEvidence;
}): boolean {
  if (
    input.evidence.taskCreatedAt === undefined ||
    Date.parse(input.receipt.task.createdAt) !==
      input.evidence.taskCreatedAt.getTime()
  )
    return false;
  return input.evidence.moveEvents.some((row) => {
    const fact = legacyMoveFact(row.eventData);
    return (
      fact !== undefined &&
      fact.fromProjectId === input.receipt.sourceProjectId &&
      fact.toProjectId === input.receipt.destinationProjectId &&
      fact.newStatus === input.receipt.task.status
    );
  });
}

/**
 * Live revalidation for `PUT /api/task/move/{id}`. The route lookup has already re-resolved the
 * task in its current project; this restores the move handler's endpoint-project authority and
 * verifies the immutable move evidence without re-running actionability checks the first move
 * intentionally invalidated.
 */
export async function revalidateLegacyMoveReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const body = moveTaskBody.safeParse(await c.req.json());
  if (!body.success) unavailableLegacyMoveReplay();
  const taskId = c.req.param("id");
  const workspaceId = c.get("workspaceId") as string | undefined;
  const userId = c.get("userId") as string | undefined;
  if (!taskId || !workspaceId || !userId) unavailableLegacyMoveReplay();

  const receipt = validateLegacyMoveReplayEnvelope({
    receipt: replay,
    taskId,
    destinationProjectId: body.data.destinationProjectId,
    destinationStatus: body.data.destinationStatus,
  });
  if (!receipt) unavailableLegacyMoveReplay();
  const evidence = await loadLegacyMoveEvidence(taskId);
  if (!legacyMoveEvidenceMatches({ receipt, evidence }))
    unavailableLegacyMoveReplay();

  await authoriseMoveSourceOnReplay(
    c,
    userId,
    workspaceId,
    receipt.sourceProjectId,
  );
  await authoriseMoveTarget(
    c,
    userId,
    workspaceId,
    receipt.destinationProjectId,
  );
}
