import { HTTPException } from "hono/http-exception";
import type { Executor } from "../../database/executor";
import { publishEvent } from "../../events";
import type { z } from "../../openapi";
import { withWorkspaceDeletionAccessLifecycle } from "../../pending-action/workspace-access-invalidation";
import { rejectNulByte } from "../../utils/reject-nul-byte";
import type { ApiKeyPermissionScope } from "../../utils/require-api-key-permission-scope";
import {
  assertCallerHasCapability,
  capabilityCredential,
} from "../../utils/require-workspace-capability";
import { assertCanEditView } from "../assert-can-edit-view";
import { assertCanShareView } from "../assert-can-share-view";
import { assertTeamLeadKeepsAudience } from "../assert-team-lead-keeps-audience";
import {
  type SavedViewAuditActor,
  savedViewAuditState,
  writeSavedViewAudit,
} from "../audit";
import {
  enqueueSavedViewUpdatedEvent,
  findSavedViewById,
  lockSavedViewByIdInTransaction,
  lockTeamLeadGrant,
  teamMemberInWorkspace,
  updateSavedView,
} from "../repository";
import type { updateViewBody } from "../schema";

type UpdateViewInput = z.infer<typeof updateViewBody>;

async function updateView(
  id: string,
  input: UpdateViewInput,
  personId: string,
  userId: string,
  auditActor: SavedViewAuditActor,
  apiKey?: ApiKeyPermissionScope,
  assertQueryReach?: (
    row: { workspaceId: string; query: unknown },
    executor: Executor,
  ) => Promise<void>,
) {
  const existing = await findSavedViewById(id);
  if (!existing)
    throw new HTTPException(404, { message: "Saved view not found" });
  const { updated, before } = await withWorkspaceDeletionAccessLifecycle(
    existing.workspaceId,
    async (tx) => {
      const view = await lockSavedViewByIdInTransaction(tx, id);

      if (!view || view.workspaceId !== existing.workspaceId) {
        throw new HTTPException(404, { message: "Saved view not found" });
      }

      const grant = await assertCanEditView(view, personId, userId, apiKey, tx);
      if (
        grant === "team_lead" &&
        (!view.sharedWithTeamId ||
          !(await lockTeamLeadGrant(
            tx,
            view.workspaceId,
            view.sharedWithTeamId,
            userId,
          )))
      )
        throw new HTTPException(403, { message: "Insufficient permissions" });
      await assertQueryReach?.(view, tx);
      if (input.query !== undefined)
        await assertQueryReach?.(
          { workspaceId: view.workspaceId, query: input.query },
          tx,
        );

      if (view.queuePairId) {
        throw new HTTPException(409, {
          message:
            "This saved view belongs to an intake queue; edit the queue instead",
        });
      }

      const nextVisibility = input.visibility ?? view.visibility;
      const nextSharedWithTeamId =
        input.sharedWithTeamId !== undefined
          ? input.sharedWithTeamId
          : input.visibility !== undefined &&
              input.visibility !== view.visibility
            ? null
            : view.sharedWithTeamId;
      assertTeamLeadKeepsAudience(
        grant,
        view,
        nextVisibility,
        nextSharedWithTeamId,
      );

      if (nextVisibility === "team") {
        if (!nextSharedWithTeamId) {
          throw new HTTPException(400, {
            message: "sharedWithTeamId is required when visibility is 'team'",
          });
        }
        rejectNulByte(nextSharedWithTeamId, "sharedWithTeamId");
        const teamAudienceChanged =
          view.visibility !== "team" ||
          nextSharedWithTeamId !== view.sharedWithTeamId;
        if (teamAudienceChanged) {
          await assertCanShareView(view.workspaceId, userId, apiKey);
        }
        // Same check as create-view.ts's `assertScopeBelongsToWorkspace`-adjacent team
        // membership check: membership in the team alone is not enough -- the team must
        // also belong to THIS view's own workspace, or a caller who is a member of some
        // unrelated team in a foreign workspace could re-share their own view into it.
        const membershipExists = await teamMemberInWorkspace(
          nextSharedWithTeamId,
          userId,
          view.workspaceId,
          tx,
        );
        if (!membershipExists) {
          throw new HTTPException(403, {
            message: "Not a member of the team this view would be shared with",
          });
        }
      } else if (nextSharedWithTeamId) {
        throw new HTTPException(400, {
          message: "sharedWithTeamId is only valid when visibility is 'team'",
        });
      }

      if (nextVisibility === "workspace" && view.visibility !== "workspace") {
        await assertCallerHasCapability(
          view.workspaceId,
          userId,
          "workspace:manage_settings",
          capabilityCredential(apiKey),
        );
      }

      const updated = await updateSavedView(tx, id, {
        name: input.name ?? view.name,
        visibility: nextVisibility,
        sharedWithTeamId:
          nextVisibility === "team" ? nextSharedWithTeamId : null,
        layout: input.layout ?? view.layout,
        query: input.query ?? view.query,
      });

      if (!updated) {
        throw new HTTPException(404, { message: "Saved view not found" });
      }

      await enqueueSavedViewUpdatedEvent(tx, updated, {
        personId,
        userId,
        apiKeyId: auditActor.apiKeyId ?? undefined,
      });

      return { updated, before: savedViewAuditState(view) };
    },
  );

  await writeSavedViewAudit({
    actor: auditActor,
    action: "saved_view.updated",
    workspaceId: updated.workspaceId,
    projectId: updated.scope === "project" ? updated.scopeId : null,
    entityId: updated.id,
    before,
    after: savedViewAuditState(updated),
  });

  await publishEvent("saved_view.updated", {
    savedViewId: updated.id,
    workspaceId: updated.workspaceId,
    userId,
  });

  return updated;
}

export default updateView;
