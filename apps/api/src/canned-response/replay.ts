import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  replayTimestamp,
  revalidateIdempotent200,
  sameJson,
  timestampEqual,
  utf8StoredForm,
  utf8StoredJsonForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { resolveCallerIdentity } from "../utils/has-project-reach";
import { listCannedResponsesForManagement } from "./repository";
import { cannedResponseSchema } from "./response";
import { createCannedResponseBody, updateCannedResponseBody } from "./schema";

export const replayedCannedResponseSchema = z.strictObject({
  ...cannedResponseSchema.shape,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export type ReplayedCannedResponse = z.infer<
  typeof replayedCannedResponseSchema
>;

export function unavailableCannedResponseReplay(): never {
  replayResultUnavailable("canned_response_replay_result_unavailable");
}

function receipt(value: unknown): ReplayedCannedResponse {
  return parseReplayReceipt(
    replayedCannedResponseSchema,
    value,
    unavailableCannedResponseReplay,
  );
}

function liveMatches(
  row: Awaited<ReturnType<typeof listCannedResponsesForManagement>>[number],
  body: ReplayedCannedResponse,
): boolean {
  return (
    row.id === body.id &&
    row.workspaceId === body.workspaceId &&
    row.name === body.name &&
    row.visibilityDefault === body.visibilityDefault &&
    row.createdBy === body.createdBy &&
    sameJson(row.body, body.body) &&
    timestampEqual(body.createdAt, row.createdAt) &&
    timestampEqual(body.updatedAt, row.updatedAt)
  );
}

async function requireLiveCannedResponse(
  c: Context,
  body: ReplayedCannedResponse,
) {
  const identity = await resolveCallerIdentity(c, c.get("userId"));
  if (!identity) throw new HTTPException(401, { message: "Unauthorized" });
  const rows = await listCannedResponsesForManagement(
    identity,
    body.workspaceId,
  );
  const live = rows.find((row) => row.id === body.id);
  if (!live)
    throw new HTTPException(404, { message: "Canned response not found" });
  if (!liveMatches(live, body)) unavailableCannedResponseReplay();
}

export function createdCannedResponseReceiptMatches(
  input: z.infer<typeof createCannedResponseBody>,
  body: ReplayedCannedResponse,
  userId: string,
): boolean {
  return (
    body.workspaceId === input.workspaceId &&
    body.name === utf8StoredForm(input.name) &&
    sameJson(body.body, utf8StoredJsonForm(input.body)) &&
    body.visibilityDefault === (input.visibilityDefault ?? "internal") &&
    body.createdBy === userId
  );
}

export function updatedCannedResponseReceiptMatches(
  input: z.infer<typeof updateCannedResponseBody>,
  body: ReplayedCannedResponse,
  id: string,
  workspaceId: string,
): boolean {
  if (body.id !== id || body.workspaceId !== workspaceId) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (
    input.body !== undefined &&
    !sameJson(body.body, utf8StoredJsonForm(input.body))
  )
    return false;
  if (
    input.visibilityDefault !== undefined &&
    body.visibilityDefault !== input.visibilityDefault
  )
    return false;
  return true;
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createCannedResponseBody,
    unavailableCannedResponseReplay,
  );
  const body = receipt(value);
  if (
    !createdCannedResponseReceiptMatches(input, body, c.get("userId") as string)
  )
    unavailableCannedResponseReplay();
  await requireLiveCannedResponse(c, body);
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateCannedResponseBody,
    unavailableCannedResponseReplay,
  );
  const body = receipt(value);
  if (
    !updatedCannedResponseReceiptMatches(
      input,
      body,
      c.req.param("id") ?? "",
      c.get("workspaceId") as string,
    )
  )
    unavailableCannedResponseReplay();
  await requireLiveCannedResponse(c, body);
}

export const revalidateCreateCannedResponseReplay = revalidateIdempotent200(
  unavailableCannedResponseReplay,
  validateCreate,
);
export const revalidateUpdateCannedResponseReplay = revalidateIdempotent200(
  unavailableCannedResponseReplay,
  validateUpdate,
);
