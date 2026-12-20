import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "../openapi";
import { listReachOf } from "../utils/reach-filtered-list";
import {
  loadAcceptDestinationProject,
  loadAcceptedCreationPayload,
  loadDuplicateTargetProject,
  loadSubmissionReplayRow,
} from "./replay.repository";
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
  payload: unknown,
  receipt: SubmissionReplayReceipt,
): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const value = payload as Record<string, unknown>;
  return (
    value.key === receipt.workItem.key && value.title === receipt.workItem.title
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
