import { and } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { schema } from "../database";
import { customerPortalCondition } from "../feature-flag/enforce";
import { z } from "../openapi";
import { listReachOf } from "../utils/reach-filtered-list";
import {
  portalBacklogReach,
  rankPortalBacklogBodySchema,
  requireBacklogWorkspaceEnabled,
} from "./portal-backlog";
import {
  type AcceptedCreationPayload,
  loadAcceptDestinationProject,
  loadAcceptedCreationPayload,
  loadDuplicateTargetProject,
  loadPortalBacklogRankTarget,
  loadSubmissionReplayRow,
  loadVisiblePortalBacklogItem,
} from "./replay.repository";
import { loadPortalViewer, portalIdentity } from "./repository";
import { acceptBody, duplicateBody } from "./schema";

const replayedSubmissionWorkItem = z.strictObject({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  projectId: z.string(),
  typeId: z.string(),
  workspaceId: z.string(),
  requesterId: z.string().nullable(),
});

export const replayedAcceptedSubmission = z.strictObject({
  ref: z.string(),
  state: z.literal("accepted"),
  workItem: replayedSubmissionWorkItem,
});

export const replayedDuplicateSubmission = z.strictObject({
  ref: z.string(),
  state: z.literal("duplicate"),
  workItem: replayedSubmissionWorkItem,
});

export type AcceptedSubmissionReplayReceipt = z.infer<
  typeof replayedAcceptedSubmission
>;
export type DuplicateSubmissionReplayReceipt = z.infer<
  typeof replayedDuplicateSubmission
>;
type SubmissionReplayReceipt =
  | AcceptedSubmissionReplayReceipt
  | DuplicateSubmissionReplayReceipt;

export function unavailableIntakeReplay(): never {
  throw new HTTPException(409, {
    message: "intake_replay_result_unavailable",
  });
}

function hiddenTarget(): never {
  throw new HTTPException(404, { message: "Work item not found" });
}

export function acceptedSubmissionReceiptMatches(input: {
  receipt: unknown;
  ref: string;
  body: z.infer<typeof acceptBody>;
  workspaceId: string;
}): AcceptedSubmissionReplayReceipt | undefined {
  const parsed = replayedAcceptedSubmission.safeParse(input.receipt);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  return receipt.ref === input.ref &&
    receipt.workItem.projectId === input.body.projectId &&
    receipt.workItem.typeId === input.body.workItemTypeId &&
    receipt.workItem.workspaceId === input.workspaceId
    ? receipt
    : undefined;
}

export function duplicateSubmissionReceiptMatches(input: {
  receipt: unknown;
  ref: string;
  body: z.infer<typeof duplicateBody>;
  workspaceId: string;
}): DuplicateSubmissionReplayReceipt | undefined {
  const parsed = replayedDuplicateSubmission.safeParse(input.receipt);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  return receipt.ref === input.ref &&
    receipt.workItem.id === input.body.workItemId &&
    receipt.workItem.workspaceId === input.workspaceId
    ? receipt
    : undefined;
}

async function requireReachableProject(
  c: Context,
  project: {
    id: string;
    workspaceId: string;
    organisationId: string | null;
  },
): Promise<void> {
  const reachable = await listReachOf(c).reaches({
    projectId: project.id,
    workspaceId: project.workspaceId,
    organisationId: project.organisationId,
  });
  if (!reachable) hiddenTarget();
}

function creationPayloadMatches(
  payload: AcceptedCreationPayload | undefined,
  receipt: SubmissionReplayReceipt,
): boolean {
  return (
    payload !== undefined &&
    payload.key === receipt.workItem.key &&
    payload.title === receipt.workItem.title
  );
}

/** Live destination reach plus immutable conversion evidence for `POST /submissions/{ref}/accept`. */
export async function revalidateAcceptSubmissionReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const body = acceptBody.safeParse(await c.req.json());
  if (!body.success) unavailableIntakeReplay();
  const ref = c.req.param("ref");
  const workspaceId = c.get("workspaceId") as string | undefined;
  if (!ref || !workspaceId) unavailableIntakeReplay();
  const receipt = acceptedSubmissionReceiptMatches({
    receipt: replay,
    ref,
    body: body.data,
    workspaceId,
  });
  if (!receipt) unavailableIntakeReplay();

  const submission = await loadSubmissionReplayRow(ref, workspaceId);
  if (!submission) unavailableIntakeReplay();
  if (
    submission.state !== "accepted" ||
    submission.workItemId !== receipt.workItem.id ||
    submission.requesterId !== receipt.workItem.requesterId
  )
    unavailableIntakeReplay();

  const creationPayload = await loadAcceptedCreationPayload(
    workspaceId,
    receipt.workItem.id,
  );
  if (!creationPayloadMatches(creationPayload, receipt))
    unavailableIntakeReplay();

  const project = await loadAcceptDestinationProject(
    workspaceId,
    body.data.projectId,
  );
  if (!project) hiddenTarget();
  if (project.organisationId !== submission.organisationId)
    unavailableIntakeReplay();
  await requireReachableProject(c, project);
}

/** Live target reach plus terminal duplicate linkage evidence for `POST /submissions/{ref}/duplicate`. */
export async function revalidateDuplicateSubmissionReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const body = duplicateBody.safeParse(await c.req.json());
  if (!body.success) unavailableIntakeReplay();
  const ref = c.req.param("ref");
  const workspaceId = c.get("workspaceId") as string | undefined;
  if (!ref || !workspaceId) unavailableIntakeReplay();
  const receipt = duplicateSubmissionReceiptMatches({
    receipt: replay,
    ref,
    body: body.data,
    workspaceId,
  });
  if (!receipt) unavailableIntakeReplay();

  const submission = await loadSubmissionReplayRow(ref, workspaceId);
  if (!submission) unavailableIntakeReplay();
  if (
    submission.state !== "duplicate" ||
    submission.workItemId !== receipt.workItem.id
  )
    unavailableIntakeReplay();

  const target = await loadDuplicateTargetProject(
    workspaceId,
    receipt.workItem.id,
  );
  if (!target) hiddenTarget();
  if (
    target.itemTypeId !== receipt.workItem.typeId ||
    target.itemWorkspaceId !== receipt.workItem.workspaceId ||
    target.projectId !== receipt.workItem.projectId ||
    target.projectOrganisationId !== submission.organisationId
  )
    unavailableIntakeReplay();
  await requireReachableProject(c, {
    id: target.projectId,
    workspaceId: target.projectWorkspaceId,
    organisationId: target.projectOrganisationId,
  });
}

const replayedPortalBacklogRank = z.strictObject({
  key: z.string(),
  position: z.string(),
  version: z.number().int(),
});

function hiddenBacklogItem(): never {
  throw new HTTPException(404, { message: "Backlog item not found" });
}

/**
 * Read-only revalidation of a parked portal backlog rank replay. The write resolved the target
 * and both neighbours inside the customer's visible, portal-enabled backlog partition; the
 * replay re-proves exactly that visibility live, so a customer whose project access, portal
 * flag or request participation narrowed since the write gets the ordinary 404 rather than a
 * parked response that confirms the item ever existed. The position/version pair must still be
 * the row's own current values: a later re-rank makes the receipt unprovable (409), never a
 * stale answer.
 */
export async function revalidatePortalBacklogRankReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableIntakeReplay;
  const body = rankPortalBacklogBodySchema.safeParse(await c.req.json());
  if (!body.success) unavailable();
  const input = body.data;

  const identity = await portalIdentity(c.get("userId") as string);
  const viewer = await loadPortalViewer(identity.personId);
  const portalOn = await customerPortalCondition(
    schema.workItemTable.workspaceId,
    schema.workItemTable.projectId,
  );
  const reachCombined = and(portalBacklogReach(viewer), portalOn);
  if (!reachCombined) unavailable();
  const reach = reachCombined;

  const anchor = await loadPortalBacklogRankTarget(reach, input.key);
  if (!anchor) hiddenBacklogItem();
  await requireBacklogWorkspaceEnabled(anchor.workspaceId);

  const target = await loadVisiblePortalBacklogItem(reach, anchor.id);
  if (!target) hiddenBacklogItem();
  if (
    target.key !== input.key ||
    target.projectId !== anchor.projectId ||
    target.stateId !== anchor.stateId
  )
    hiddenBacklogItem();

  const neighbourIds = [input.beforeId, input.afterId].filter(
    (id): id is string => Boolean(id),
  );
  for (const id of neighbourIds) {
    if (id === target.id) unavailable();
    const neighbour = await loadVisiblePortalBacklogItem(reach, id);
    if (!neighbour) hiddenBacklogItem();
    if (
      neighbour.projectId !== target.projectId ||
      neighbour.stateId !== target.stateId ||
      neighbour.workspaceId !== target.workspaceId
    )
      hiddenBacklogItem();
  }

  const receipt = replayedPortalBacklogRank.safeParse(replay);
  if (!receipt.success) unavailable();
  const receiptData = receipt.data;
  if (
    receiptData.key !== target.key ||
    receiptData.position !== String(target.position) ||
    receiptData.version !== target.version
  )
    unavailable();
}
