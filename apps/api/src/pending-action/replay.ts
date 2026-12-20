import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayReceipt,
  replayResultUnavailable,
  replayTimestamp,
  revalidateIdempotent200,
  sameJson,
  timestampEqual,
} from "../middleware/replay-200";
import type { ApiKey } from "../openapi";
import { z } from "../openapi";
import { findPendingActionReplayRow } from "./replay.repository";
import {
  currentPendingActionProjectionForReplay,
  requirePendingActionRequesterIdentity,
} from "./service";

const pendingActionKind = z.enum([
  "delete",
  "bulk_delete",
  "purge",
  "mcp_destructive",
]);
const pendingActionOrigin = z.enum(["web", "api", "mcp"]);
const confirmation = z.enum([
  "click",
  "typed_name",
  "typed_count",
  "typed_name_step_up",
  "typed_count_step_up",
]);

export const replayedPendingActionDecisionSchema = z.strictObject({
  id: z.string(),
  action: pendingActionKind,
  origin: pendingActionOrigin,
  targetType: z.string(),
  targetIds: z.array(z.string()),
  summary: z.record(z.string(), z.unknown()),
  confirmation,
  approvalSupported: z.boolean(),
  stepUpRequired: z.boolean(),
  state: z.enum(["denied", "cancelled", "expired"]),
  createdAt: replayTimestamp,
  expiresAt: replayTimestamp,
});

const replayedBulkResult = z.strictObject({
  succeeded: z.array(z.string()),
  failed: z.array(z.strictObject({ id: z.string(), reason: z.string() })),
});

export const replayedPendingActionApprovalSchema = z.strictObject({
  id: z.string(),
  state: z.enum(["executed", "expired"]),
  result: replayedBulkResult.optional(),
});

export function unavailablePendingActionReplay(): never {
  replayResultUnavailable("pending_action_replay_result_unavailable");
}

function sessionOf(c: Context) {
  return c.get("session") as
    | { id?: string; impersonatedBy?: string | null }
    | null
    | undefined;
}

async function requireReplayRequester(c: Context) {
  return requirePendingActionRequesterIdentity(
    c.get("userId"),
    c.get("apiKey") as ApiKey | undefined,
  );
}

function requireDecisionSession(c: Context): string {
  const session = sessionOf(c);
  if (c.get("apiKey") || !session?.id || session.impersonatedBy) {
    throw new HTTPException(403, { message: "session_required" });
  }
  return session.id;
}

async function loadOwnedTerminalRow(c: Context, receiptId: string) {
  if (c.req.param("id") !== receiptId) unavailablePendingActionReplay();
  const requesterPersonId = await requireReplayRequester(c);
  const row = await findPendingActionReplayRow(receiptId);
  if (!row || row.requestedByPersonId !== requesterPersonId)
    throw new HTTPException(404, { message: "Pending action not found" });
  if (row.decidedByPersonId !== requesterPersonId || row.decidedAt === null)
    unavailablePendingActionReplay();
  return row;
}

function immutableDecisionFieldsMatch(
  receipt: z.infer<typeof replayedPendingActionDecisionSchema>,
  row: NonNullable<Awaited<ReturnType<typeof findPendingActionReplayRow>>>,
): boolean {
  return (
    receipt.id === row.id &&
    receipt.origin === row.origin &&
    receipt.confirmation === row.confirmationRequired &&
    timestampEqual(receipt.createdAt, row.createdAt) &&
    timestampEqual(receipt.expiresAt, row.expiresAt)
  );
}

async function validateDecision(
  c: Context,
  value: unknown,
  outcome: "denied" | "cancelled",
) {
  const receipt = parseReplayReceipt(
    replayedPendingActionDecisionSchema,
    value,
    unavailablePendingActionReplay,
  );
  if (outcome === "denied") requireDecisionSession(c);
  const row = await loadOwnedTerminalRow(c, receipt.id);
  if (!immutableDecisionFieldsMatch(receipt, row))
    unavailablePendingActionReplay();
  if (
    row.state !== receipt.state ||
    (outcome === "denied" && row.decisionSessionId === null) ||
    (receipt.state !== "expired" && receipt.state !== outcome)
  )
    unavailablePendingActionReplay();

  const userId = c.get("userId") as string | undefined;
  const projected = userId
    ? await currentPendingActionProjectionForReplay(
        row,
        userId,
        c.get("apiKey") as ApiKey | undefined,
      )
    : null;
  if (
    !projected ||
    projected.action !== receipt.action ||
    projected.targetType !== receipt.targetType ||
    !sameJson(projected.targetIds, receipt.targetIds) ||
    !sameJson(projected.summary, receipt.summary) ||
    projected.approvalSupported !== receipt.approvalSupported ||
    projected.stepUpRequired !== receipt.stepUpRequired
  )
    unavailablePendingActionReplay();
}

async function validateApproval(c: Context, value: unknown) {
  const receipt = parseReplayReceipt(
    replayedPendingActionApprovalSchema,
    value,
    unavailablePendingActionReplay,
  );
  requireDecisionSession(c);
  const row = await loadOwnedTerminalRow(c, receipt.id);
  if (
    row.state !== receipt.state ||
    row.decisionSessionId === null ||
    (receipt.state === "executed") !== (row.executedAt !== null)
  )
    unavailablePendingActionReplay();
  if (receipt.result !== undefined) {
    const summary =
      row.payloadSummary &&
      typeof row.payloadSummary === "object" &&
      !Array.isArray(row.payloadSummary)
        ? (row.payloadSummary as Record<string, unknown>)
        : undefined;
    if (!sameJson(receipt.result, summary?.result))
      unavailablePendingActionReplay();
  }
}

export const revalidateApprovePendingActionReplay = revalidateIdempotent200(
  unavailablePendingActionReplay,
  validateApproval,
);
export const revalidateDenyPendingActionReplay = revalidateIdempotent200(
  unavailablePendingActionReplay,
  (c, value) => validateDecision(c, value, "denied"),
);
export const revalidateCancelPendingActionReplay = revalidateIdempotent200(
  unavailablePendingActionReplay,
  (c, value) => validateDecision(c, value, "cancelled"),
);
