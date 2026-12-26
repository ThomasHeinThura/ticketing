import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayBody,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
  utf8StoredForm,
  utf8StoredJsonForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { listReachOf } from "../utils/reach-filtered-list";
import type { ApiKeyPermissionScope } from "../utils/require-api-key-permission-scope";
import {
  assertCallerHasCapability,
  capabilityCredential,
} from "../utils/require-workspace-capability";
import { assertCanEditView } from "./assert-can-edit-view";
import { assertCanShareView } from "./assert-can-share-view";
import { assertTeamLeadKeepsAudience } from "./assert-team-lead-keeps-audience";
import { assertScopeBelongsToWorkspace } from "./controllers/create-view";
import { assertSavedViewQueryReach } from "./query-reach";
import { findSavedViewById, teamMemberInWorkspace } from "./repository";
import { resolveCallerPersonId } from "./resolve-person-id";
import { savedViewSchema } from "./response";
import { createViewBody, updateViewBody } from "./schema";

const replayTimestamp = z.string().datetime({ offset: true });

export const replayedSavedViewSchema = z.strictObject({
  ...savedViewSchema.shape,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export type ReplayedSavedView = z.infer<typeof replayedSavedViewSchema>;

export function unavailableSavedViewReplay(): never {
  replayResultUnavailable("saved_view_replay_result_unavailable");
}

type CreateInput = z.infer<typeof createViewBody>;
type UpdateInput = z.infer<typeof updateViewBody>;

function storedQuery(value: unknown) {
  return utf8StoredJsonForm(value);
}

export function createdViewReceiptMatches(
  input: CreateInput,
  receipt: ReplayedSavedView,
  personId: string,
): boolean {
  const visibility = input.visibility ?? "private";
  return (
    receipt.workspaceId === input.workspaceId &&
    receipt.createdBy === personId &&
    receipt.name === utf8StoredForm(input.name) &&
    receipt.scope === input.scope &&
    receipt.scopeId === input.scopeId &&
    receipt.visibility === visibility &&
    receipt.sharedWithTeamId ===
      (visibility === "team" ? (input.sharedWithTeamId ?? null) : null) &&
    receipt.layout === input.layout &&
    sameJson(receipt.query, storedQuery(input.query))
  );
}

export function updatedViewReceiptMatches(
  input: UpdateInput,
  receipt: ReplayedSavedView,
  id: string,
  existing: {
    workspaceId: string;
    createdBy: string;
    scope: string;
    scopeId: string;
  },
): boolean {
  if (
    receipt.id !== id ||
    receipt.workspaceId !== existing.workspaceId ||
    receipt.createdBy !== existing.createdBy ||
    receipt.scope !== existing.scope ||
    receipt.scopeId !== existing.scopeId
  )
    return false;
  if (
    receipt.visibility === "team"
      ? receipt.sharedWithTeamId === null
      : receipt.sharedWithTeamId !== null
  )
    return false;
  if (input.name !== undefined && receipt.name !== utf8StoredForm(input.name))
    return false;
  if (input.visibility !== undefined && receipt.visibility !== input.visibility)
    return false;
  if (
    input.sharedWithTeamId !== undefined &&
    receipt.visibility === "team" &&
    receipt.sharedWithTeamId !== input.sharedWithTeamId
  )
    return false;
  if (input.layout !== undefined && receipt.layout !== input.layout)
    return false;
  if (
    input.query !== undefined &&
    !sameJson(receipt.query, storedQuery(input.query))
  )
    return false;
  return true;
}

function receipt(value: unknown): ReplayedSavedView {
  const parsed = replayedSavedViewSchema.safeParse(value);
  if (!parsed.success) unavailableSavedViewReplay();
  return parsed.data;
}

function apiKeyOf(c: Context) {
  return c.get("apiKey") as ApiKeyPermissionScope | undefined;
}

async function assertTeamShareReplayAuthority(
  workspaceId: string,
  teamId: string,
  userId: string,
  apiKey: ApiKeyPermissionScope | undefined,
) {
  await assertCanShareView(workspaceId, userId, apiKey);
  if (!(await teamMemberInWorkspace(teamId, userId, workspaceId)))
    throw new HTTPException(403, {
      message: "Not a member of the team this view would be shared with",
    });
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createViewBody,
    unavailableSavedViewReplay,
  );
  const userId = c.get("userId") as string;
  const personId = await resolveCallerPersonId(userId);
  const apiKey = apiKeyOf(c);
  await assertScopeBelongsToWorkspace(
    input.workspaceId,
    input.scope,
    input.scopeId,
    listReachOf(c),
  );
  const visibility = input.visibility ?? "private";
  if (visibility === "team") {
    if (!input.sharedWithTeamId) unavailableSavedViewReplay();
    await assertTeamShareReplayAuthority(
      input.workspaceId,
      input.sharedWithTeamId,
      userId,
      apiKey,
    );
  } else if (input.sharedWithTeamId) unavailableSavedViewReplay();
  if (visibility === "workspace")
    await assertCallerHasCapability(
      input.workspaceId,
      userId,
      "workspace:manage_settings",
      capabilityCredential(apiKey),
    );
  if (!createdViewReceiptMatches(input, receipt(value), personId))
    unavailableSavedViewReplay();
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateViewBody,
    unavailableSavedViewReplay,
  );
  const id = c.req.param("id") ?? "";
  const userId = c.get("userId") as string;
  const personId = await resolveCallerPersonId(userId);
  const apiKey = apiKeyOf(c);
  const view = await findSavedViewById(id);
  if (!view) throw new HTTPException(404, { message: "Saved view not found" });

  const storedReceipt = receipt(value);
  const grant = await assertCanEditView(view, personId, userId, apiKey);
  await assertSavedViewQueryReach(c, view);
  if (input.query !== undefined)
    await assertSavedViewQueryReach(c, {
      workspaceId: view.workspaceId,
      query: input.query,
    });
  else
    await assertSavedViewQueryReach(c, {
      workspaceId: view.workspaceId,
      query: storedReceipt.query,
    });
  if (view.queuePairId)
    throw new HTTPException(409, {
      message:
        "This saved view belongs to an intake queue; edit the queue instead",
    });

  const nextVisibility = input.visibility ?? view.visibility;
  const nextSharedWithTeamId =
    input.sharedWithTeamId !== undefined
      ? input.sharedWithTeamId
      : input.visibility !== undefined && input.visibility !== view.visibility
        ? null
        : view.sharedWithTeamId;
  assertTeamLeadKeepsAudience(
    grant,
    view,
    nextVisibility,
    nextSharedWithTeamId,
  );
  assertTeamLeadKeepsAudience(
    grant,
    view,
    storedReceipt.visibility,
    storedReceipt.sharedWithTeamId,
  );
  if (
    storedReceipt.visibility === "team" &&
    (!storedReceipt.sharedWithTeamId ||
      !(await teamMemberInWorkspace(
        storedReceipt.sharedWithTeamId,
        userId,
        view.workspaceId,
      )))
  )
    throw new HTTPException(403, {
      message: "Not a member of the team this view would be shared with",
    });
  // `view` is the live, post-write row: comparing input against it cannot reconstruct whether
  // the original write WIDENED the audience, so the share/manage_settings authority is required
  // whenever the replayed request itself expresses the widening, exactly as in validateCreate.
  if (input.visibility === "team" || typeof input.sharedWithTeamId === "string")
    await assertCanShareView(view.workspaceId, userId, apiKey);
  if (nextVisibility === "team") {
    if (!nextSharedWithTeamId) unavailableSavedViewReplay();
    if (
      !(await teamMemberInWorkspace(
        nextSharedWithTeamId,
        userId,
        view.workspaceId,
      ))
    )
      throw new HTTPException(403, {
        message: "Not a member of the team this view would be shared with",
      });
  } else if (nextSharedWithTeamId) unavailableSavedViewReplay();
  if (input.visibility === "workspace")
    await assertCallerHasCapability(
      view.workspaceId,
      userId,
      "workspace:manage_settings",
      capabilityCredential(apiKey),
    );

  if (!updatedViewReceiptMatches(input, storedReceipt, id, view))
    unavailableSavedViewReplay();
}

export const revalidateCreateViewReplay = revalidateIdempotent200(
  unavailableSavedViewReplay,
  validateCreate,
);
export const revalidateUpdateViewReplay = revalidateIdempotent200(
  unavailableSavedViewReplay,
  validateUpdate,
);
