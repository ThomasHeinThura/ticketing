import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  markShadowLegacyAuthorizationUnknown,
  setShadowLegacyAuthorization,
} from "../permissions/shadow-context";
import type { ApiKeyPermissionScope } from "../utils/require-api-key-permission-scope";
import {
  assertCanDeleteView,
  assertCanEditView,
  type SavedViewEditGrant,
} from "./assert-can-edit-view";
import { teamMemberInWorkspace } from "./repository";
import { resolveCallerPersonId } from "./resolve-person-id";

/**
 * Admission gate for the saved-view PATCH/DELETE `orOwner` policy, and with `allowTeamLead`
 * (PATCH only) SV-17's team-lead branch. The preceding `workspaceAccess.fromSavedView()`
 * middleware supplies the row's workspace, creator and audience after its existence-and-reach
 * lookup; do not derive any of them from the request. The handler rechecks its locked row.
 */
export function requireSavedViewEditAccess({ allowTeamLead = false } = {}) {
  return async (c: Context, next: Next) => {
    markShadowLegacyAuthorizationUnknown(c);
    const workspaceId = c.get("workspaceId") as string | undefined;
    const userId = c.get("userId") as string | undefined;
    const row = c.get("policyRowFacts") as
      | {
          createdBy?: string;
          visibility?: string;
          sharedWithTeamId?: string | null;
        }
      | undefined;
    if (!workspaceId || !userId || !row?.createdBy) {
      setShadowLegacyAuthorization(c, "denied");
      throw new HTTPException(404, { message: "Saved view not found" });
    }

    let grant: SavedViewEditGrant = "owner_or_manager";
    try {
      const personId = await resolveCallerPersonId(userId);
      const apiKey = c.get("apiKey") as ApiKeyPermissionScope | undefined;
      const view = {
        workspaceId,
        createdBy: row.createdBy,
        visibility: row.visibility ?? "private",
        sharedWithTeamId: row.sharedWithTeamId ?? null,
      };
      if (allowTeamLead)
        grant = await assertCanEditView(view, personId, userId, apiKey);
      else await assertCanDeleteView(view, personId, userId, apiKey);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 403) {
        if (
          row.visibility === "team" &&
          row.sharedWithTeamId &&
          row.createdBy !== (await resolveCallerPersonId(userId)) &&
          !(await teamMemberInWorkspace(
            row.sharedWithTeamId,
            userId,
            workspaceId,
          ))
        ) {
          setShadowLegacyAuthorization(c, "denied");
          throw new HTTPException(404, { message: "Saved view not found" });
        }
        setShadowLegacyAuthorization(c, "denied");
      }
      throw error;
    }

    // The route policy cannot express the team-lead branch (no `row.is_lead` predicate, as
    // for TM-3 rosters), so that grant leaves no verdict for the shadow comparison.
    if (grant !== "team_lead") setShadowLegacyAuthorization(c, "allowed");
    return next();
  };
}
