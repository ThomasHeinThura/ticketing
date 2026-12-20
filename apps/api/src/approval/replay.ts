import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  customerPortalOnFor,
  customerPortalScope,
} from "../feature-flag/enforce";
import { z } from "../openapi";
import {
  canWithdrawApproval,
  hasApprovalCapability,
  hasPortalApprovalDecideCapability,
  hasWorkItemReach,
  isCabTeamMember,
  listApprovalRows,
  loadApprovalRequestFacts,
  loadApprovalTargetByApprovalId,
  loadApprovalTargetByKey,
  resolveApprovalFeatureFlag,
  resolveApprovalIdentity,
  resolveApprovalIdentityIfActive,
} from "./repository";
import { createApprovalBody, decideApprovalBody } from "./schema";

const replayTimestamp = z.string().datetime({ offset: true });
const nullableReplayTimestamp = replayTimestamp.nullable();
const personReference = z.strictObject({
  id: z.string(),
  displayName: z.string().nullable(),
});

export const replayedApproval = z.strictObject({
  id: z.string(),
  workItemId: z.string(),
  workItemKey: z.string(),
  workItemTitle: z.string(),
  transitionId: z.string(),
  kind: z.enum(["customer", "cab"]),
  state: z.enum(["pending", "approved", "rejected", "expired", "withdrawn"]),
  requester: personReference,
  approver: personReference,
  createdAt: replayTimestamp,
  expiresAt: replayTimestamp,
  decidedAt: nullableReplayTimestamp,
  decisionNote: z.string().nullable(),
  approverReachLost: z.boolean(),
  canWithdraw: z.boolean(),
});

export type ApprovalReplayReceipt = z.infer<typeof replayedApproval>;
type ApprovalRow = Awaited<ReturnType<typeof listApprovalRows>>[number];

export function unavailableApprovalReplay(): never {
  throw new HTTPException(409, {
    message: "approval_replay_result_unavailable",
  });
}

function forbidden(): never {
  throw new HTTPException(403, { message: "Insufficient permissions" });
}

function sameInstant(encoded: string, value: Date): boolean {
  return Date.parse(encoded) === value.getTime();
}

/** PostgreSQL/node-postgres stores an unpaired UTF-16 code unit as U+FFFD; compare request text in that stored form. */
function utf8StoredForm(value: string): string {
  return Buffer.from(value, "utf8").toString("utf8");
}

function immutableApprovalFieldsMatch(
  receipt: ApprovalReplayReceipt,
  row: ApprovalRow,
): boolean {
  return (
    receipt.id === row.id &&
    receipt.workItemId === row.workItemId &&
    receipt.transitionId === row.transitionId &&
    receipt.kind === row.kind &&
    receipt.requester.id === row.requesterId &&
    receipt.approver.id === row.approverId &&
    receipt.requester.id !== receipt.approver.id &&
    sameInstant(receipt.createdAt, row.createdAt) &&
    sameInstant(receipt.expiresAt, row.expiresAt)
  );
}

async function receiptRow(
  identity: Awaited<ReturnType<typeof resolveApprovalIdentity>>,
  target: NonNullable<
    Awaited<ReturnType<typeof loadApprovalTargetByApprovalId>>
  >,
  receipt: ApprovalReplayReceipt,
): Promise<ApprovalRow> {
  const rows = await listApprovalRows(
    identity,
    target.workItemId,
    target.workspaceId,
  );
  const row = rows.find((candidate) => candidate.id === receipt.id);
  if (!row || !immutableApprovalFieldsMatch(receipt, row))
    unavailableApprovalReplay();
  return row;
}

/** Strict receipt attribution for approval creation. Mutable display names and titles are shape-checked only. */
export function createdApprovalReceiptMatches(input: {
  receipt: unknown;
  key: string;
  body: z.infer<typeof createApprovalBody>;
  requesterPersonId: string;
}): ApprovalReplayReceipt | undefined {
  const parsed = replayedApproval.safeParse(input.receipt);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  if (receipt.workItemKey !== input.key) return undefined;
  if (receipt.transitionId !== input.body.transitionId) return undefined;
  if (receipt.kind !== input.body.kind) return undefined;
  if (receipt.approver.id !== input.body.approverId) return undefined;
  if (receipt.requester.id !== input.requesterPersonId) return undefined;
  if (
    input.body.expiresAt !== undefined &&
    Date.parse(input.body.expiresAt) !== Date.parse(receipt.expiresAt)
  )
    return undefined;
  return receipt.state === "pending" &&
    receipt.decidedAt === null &&
    receipt.decisionNote === null &&
    receipt.approverReachLost === false &&
    receipt.canWithdraw === true
    ? receipt
    : undefined;
}

export function decidedApprovalReceiptMatches(input: {
  receipt: unknown;
  approvalId: string;
  body: z.infer<typeof decideApprovalBody>;
  approverPersonId: string;
}): ApprovalReplayReceipt | undefined {
  const parsed = replayedApproval.safeParse(input.receipt);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  const expectedState =
    input.body.action === "approve" ? "approved" : "rejected";
  const expectedNote =
    input.body.note === undefined || input.body.note === null
      ? null
      : utf8StoredForm(input.body.note);
  return receipt.id === input.approvalId &&
    receipt.state === expectedState &&
    receipt.approver.id === input.approverPersonId &&
    receipt.decidedAt !== null &&
    receipt.decisionNote === expectedNote &&
    receipt.approverReachLost === false &&
    receipt.canWithdraw === false
    ? receipt
    : undefined;
}

export function withdrawnApprovalReceiptMatches(input: {
  receipt: unknown;
  approvalId: string;
  requesterPersonId: string;
}): ApprovalReplayReceipt | undefined {
  const parsed = replayedApproval.safeParse(input.receipt);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  return receipt.id === input.approvalId &&
    receipt.state === "withdrawn" &&
    receipt.requester.id === input.requesterPersonId &&
    receipt.decidedAt !== null &&
    receipt.decisionNote === null &&
    receipt.approverReachLost === false &&
    receipt.canWithdraw === false
    ? receipt
    : undefined;
}

/**
 * Revalidates the authority halves of approval creation that the strict terminal replay skips:
 * staff standing, live work-item reach/capability, the feature gate, and the still-active,
 * still-reachable named approver (including live CAB membership). Expiry-age and transition
 * actionability are not re-run; a valid original request does not become invalid merely because
 * time passed or the approval was later decided.
 */
export async function revalidateCreateApprovalReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const body = createApprovalBody.safeParse(await c.req.json());
  if (!body.success) unavailableApprovalReplay();
  const key = c.req.param("key");
  const userId = c.get("userId") as string | undefined;
  if (!key || !userId) unavailableApprovalReplay();
  const session = c.get("session") as
    | { impersonatedBy?: string | null }
    | null
    | undefined;
  const identity = await resolveApprovalIdentity(
    userId,
    c.get("apiKey"),
    session?.impersonatedBy,
  );
  const target = await loadApprovalTargetByKey(identity, key);
  if (!(await hasWorkItemReach(identity, target))) {
    throw new HTTPException(404, { message: "Work item not found" });
  }
  if (!hasApprovalCapability(identity, "approval:request", target)) forbidden();
  if (
    body.data.kind === "cab" &&
    !hasApprovalCapability(identity, "approval:request_cab", target)
  )
    forbidden();

  const receipt = createdApprovalReceiptMatches({
    receipt: replay,
    key,
    body: body.data,
    requesterPersonId: identity.personId,
  });
  if (!receipt) unavailableApprovalReplay();

  const feature = await resolveApprovalFeatureFlag({
    identity,
    workspaceId: target.workspaceId,
    projectId: target.projectId,
  });
  if (!feature.enabled) {
    throw new HTTPException(404, { message: "Approval requests are disabled" });
  }

  const facts = await loadApprovalRequestFacts(
    identity,
    target.workItemId,
    target.workspaceId,
    receipt.approver.id,
  );
  if (
    !facts.approver?.userId ||
    facts.approver.side !== (receipt.kind === "cab" ? "staff" : "customer")
  )
    forbidden();
  if (
    receipt.kind === "cab" &&
    !(await isCabTeamMember(
      identity,
      facts.approver.userId,
      target.workspaceId,
      target.workItemId,
    ))
  )
    forbidden();
  const approverIdentity = await resolveApprovalIdentityIfActive(
    facts.approver.userId,
  );
  if (!approverIdentity || !(await hasWorkItemReach(approverIdentity, target)))
    forbidden();

  await receiptRow(identity, target, receipt);
}

/** Session-only live revalidation for an immediate `200` approval decision (`202` API-key pending-action handling is unchanged elsewhere). */
export async function revalidateDecideApprovalReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const body = decideApprovalBody.safeParse(await c.req.json());
  if (!body.success) unavailableApprovalReplay();
  const approvalId = c.req.param("id");
  const userId = c.get("userId") as string | undefined;
  const session = c.get("session") as
    | { id?: string; impersonatedBy?: string | null }
    | null
    | undefined;
  if (!approvalId || !userId || !session?.id || session.impersonatedBy)
    throw new HTTPException(403, {
      message: "session_required",
    });
  const identity = await resolveApprovalIdentity(
    userId,
    c.get("apiKey"),
    session.impersonatedBy,
  );
  if (identity.credential !== "session")
    throw new HTTPException(403, {
      message: "session_required",
    });

  const target = await loadApprovalTargetByApprovalId(approvalId, identity);
  if (!target) throw new HTTPException(404, { message: "Approval not found" });
  if (!hasApprovalCapability(identity, "approval:decide", target)) forbidden();
  if (!(await hasWorkItemReach(identity, target))) forbidden();

  const receipt = decidedApprovalReceiptMatches({
    receipt: replay,
    approvalId,
    body: body.data,
    approverPersonId: identity.personId,
  });
  if (!receipt) unavailableApprovalReplay();
  const row = await receiptRow(identity, target, receipt);
  if (
    row.state !== receipt.state ||
    row.decidedAt === null ||
    !sameInstant(receipt.decidedAt ?? "", row.decidedAt) ||
    row.decisionNote !== receipt.decisionNote
  )
    unavailableApprovalReplay();

  if (
    row.approverId !== identity.personId ||
    row.requesterId === identity.personId
  )
    forbidden();
  if (
    row.kind === "cab" &&
    (!hasApprovalCapability(identity, "approval:decide_cab", target) ||
      !(await isCabTeamMember(
        identity,
        userId,
        target.workspaceId,
        target.workItemId,
      )))
  )
    forbidden();
}

/** Portal decision replays re-check the customer caller, portal availability, live target reach and the persisted decision. */
export async function revalidateDecidePortalApprovalReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const body = decideApprovalBody.safeParse(await c.req.json());
  if (!body.success) unavailableApprovalReplay();
  const approvalId = c.req.param("id");
  const userId = c.get("userId") as string | undefined;
  if (!approvalId || !userId) unavailableApprovalReplay();
  const session = c.get("session") as
    | { impersonatedBy?: string | null }
    | null
    | undefined;
  const identity = await resolveApprovalIdentity(
    userId,
    c.get("apiKey"),
    session?.impersonatedBy,
  );
  if (identity.side !== "customer")
    throw new HTTPException(403, {
      message: "Customer portal identity required",
    });
  const target = await loadApprovalTargetByApprovalId(approvalId, identity);
  if (
    !target ||
    !customerPortalOnFor(
      await customerPortalScope(),
      target.workspaceId,
      target.projectId,
    )
  )
    throw new HTTPException(404, { message: "Approval not found" });
  if (!(await hasWorkItemReach(identity, target))) forbidden();
  if (!hasPortalApprovalDecideCapability(identity, target)) forbidden();

  const receipt = decidedApprovalReceiptMatches({
    receipt: replay,
    approvalId,
    body: body.data,
    approverPersonId: identity.personId,
  });
  if (!receipt) unavailableApprovalReplay();
  const row = await receiptRow(identity, target, receipt);
  if (
    row.state !== receipt.state ||
    row.kind !== "customer" ||
    row.approverId !== identity.personId ||
    row.decidedAt === null ||
    !sameInstant(receipt.decidedAt ?? "", row.decidedAt) ||
    row.decisionNote !== receipt.decisionNote
  )
    unavailableApprovalReplay();
}

/** Live requester withdrawal authority, while deliberately treating terminal state as evidence rather than actionability. */
export async function revalidateWithdrawApprovalReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const approvalId = c.req.param("id");
  const userId = c.get("userId") as string | undefined;
  if (!approvalId || !userId) unavailableApprovalReplay();
  const session = c.get("session") as
    | { impersonatedBy?: string | null }
    | null
    | undefined;
  const identity = await resolveApprovalIdentity(
    userId,
    c.get("apiKey"),
    session?.impersonatedBy,
  );
  const target = await loadApprovalTargetByApprovalId(approvalId, identity);
  if (!target) throw new HTTPException(404, { message: "Approval not found" });

  const receipt = withdrawnApprovalReceiptMatches({
    receipt: replay,
    approvalId,
    requesterPersonId: identity.personId,
  });
  if (!receipt) unavailableApprovalReplay();
  const row = await receiptRow(identity, target, receipt);
  if (
    row.state !== "withdrawn" ||
    row.decidedAt === null ||
    !sameInstant(receipt.decidedAt ?? "", row.decidedAt) ||
    row.decisionNote !== null
  )
    unavailableApprovalReplay();

  const withdrawal = await canWithdrawApproval(row, identity, target, {
    allowInstanceAdmin: false,
  });
  if (!withdrawal.authorized) forbidden();
}
