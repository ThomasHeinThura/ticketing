import { HTTPException } from "hono/http-exception";
import { publishEvent } from "../../events";
import type { z } from "../../openapi";
import type { callerReach } from "../../utils/caller-reach";
import { rejectNulByte } from "../../utils/reject-nul-byte";
import type { ApiKeyPermissionScope } from "../../utils/require-api-key-permission-scope";
import {
  assertCallerHasCapability,
  capabilityCredential,
} from "../../utils/require-workspace-capability";
import { assertCanShareView } from "../assert-can-share-view";
import {
  type SavedViewAuditActor,
  savedViewAuditState,
  writeSavedViewAudit,
} from "../audit";
import {
  findProjectInWorkspace,
  insertSavedView,
  teamMemberInWorkspace,
} from "../repository";
import type { createViewBody } from "../schema";

type CallerReach = Awaited<ReturnType<typeof callerReach>>;
type CreateViewInput = z.infer<typeof createViewBody>;

// SV-15/SV-18: `scope`/`scope_id` (what the query targets) is a separate axis from
// `visibility` (who can see the view). This validates the FORMER -- that `scopeId`
// genuinely names a workspace-or-project the view's own `workspaceId` contains -- so a
// view can never be created pointing at another tenant's project.
//
// #741: a project scope also requires the caller's REACH to that project. A project in the
// workspace that the caller cannot reach is answered with the exact error a missing id gets, so
// the response is not a same-workspace existence oracle and nothing is written.
export async function assertScopeBelongsToWorkspace(
  workspaceId: string,
  scope: "workspace" | "project",
  scopeId: string,
  reach: CallerReach,
) {
  if (scope === "workspace") {
    if (scopeId !== workspaceId) {
      throw new HTTPException(400, {
        message: "scopeId must equal workspaceId when scope is 'workspace'",
      });
    }
    return;
  }

  rejectNulByte(scopeId, "scopeId");
  const project = await findProjectInWorkspace(scopeId, workspaceId);

  if (
    !project ||
    !(await reach.reaches({
      projectId: project.id,
      workspaceId: project.workspaceId,
      organisationId: project.organisationId,
    }))
  ) {
    throw new HTTPException(400, {
      message: "scopeId must be a project in this workspace",
    });
  }
}

async function createView(
  input: CreateViewInput,
  personId: string,
  userId: string,
  auditActor: SavedViewAuditActor,
  apiKey: ApiKeyPermissionScope | undefined,
  reach: CallerReach,
) {
  const { workspaceId, scope, scopeId, visibility, sharedWithTeamId } = input;

  await assertScopeBelongsToWorkspace(workspaceId, scope, scopeId, reach);

  // SV-15: this is a separate axis from `scope`/`scopeId` above.
  if (visibility === "team") {
    if (!sharedWithTeamId) {
      throw new HTTPException(400, {
        message: "sharedWithTeamId is required when visibility is 'team'",
      });
    }
    rejectNulByte(sharedWithTeamId, "sharedWithTeamId");
    // `saved_view:share` (rbac.md) and membership in THIS team are separate gates.
    await assertCanShareView(workspaceId, userId, apiKey);
    const membershipExists = await teamMemberInWorkspace(
      sharedWithTeamId,
      userId,
      workspaceId,
    );
    if (!membershipExists) {
      throw new HTTPException(403, {
        message: "Not a member of the team this view would be shared with",
      });
    }
  } else if (sharedWithTeamId) {
    throw new HTTPException(400, {
      message: "sharedWithTeamId is only valid when visibility is 'team'",
    });
  }

  // SV-18: "A workspace view requires `workspace:manage_settings` to create."
  if (visibility === "workspace") {
    await assertCallerHasCapability(
      workspaceId,
      userId,
      "workspace:manage_settings",
      capabilityCredential(apiKey),
    );
  }

  const inserted = await insertSavedView(
    {
      workspaceId,
      createdBy: personId,
      name: input.name,
      scope,
      scopeId,
      visibility,
      sharedWithTeamId: visibility === "team" ? sharedWithTeamId : null,
      layout: input.layout,
      query: input.query,
    },
    {
      personId,
      userId,
      apiKeyId: auditActor.apiKeyId ?? undefined,
    },
  );

  if (!inserted) {
    throw new Error("Failed to create saved view");
  }

  await writeSavedViewAudit({
    actor: auditActor,
    action: "saved_view.created",
    workspaceId,
    projectId: inserted.scope === "project" ? inserted.scopeId : null,
    entityId: inserted.id,
    before: null,
    after: savedViewAuditState(inserted),
  });

  await publishEvent("saved_view.created", {
    savedViewId: inserted.id,
    workspaceId,
    visibility,
    userId,
  });

  return inserted;
}

export default createView;
