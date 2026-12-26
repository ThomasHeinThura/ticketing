import type { Capability } from "@taskdesk/permissions";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import { enforcedPolicySources } from "../permissions/enforcement-config";
import type { ApiKeyPermissionScope } from "../utils/require-api-key-permission-scope";
import {
  assertCallerHasCapability,
  assertCallerHasCapabilityOrOwner,
  capabilityCredential,
} from "../utils/require-workspace-capability";
import { listLedTeamIds } from "./repository";

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export type SavedViewEditGrant = "owner_or_manager" | "team_lead";

/**
 * Who may `PATCH /api/views/{id}`. The route policy's two branches
 * (`workspace:manage_settings · orOwner(created_by, saved_view:create)`) plus SV-17/TM-3: a
 * lead of the team a view is shared with may edit it, in a browser session and holding
 * `saved_view:create`. A `team_lead` grant never covers the view's audience; the callers
 * enforce that. The caller's facts are read once, so a list costs the same as one view.
 */
export async function savedViewEditGrants(
  workspaceId: string,
  personId: string,
  userId: string,
  apiKey?: ApiKeyPermissionScope,
  executor: DbOrTx = db,
) {
  const holds = async (capability: Capability) => {
    try {
      await assertCallerHasCapability(
        workspaceId,
        userId,
        capability,
        capabilityCredential(apiKey),
        executor,
      );
      return true;
    } catch (error) {
      if (error instanceof HTTPException && error.status === 403) return false;
      throw error;
    }
  };
  const canManage = await holds("workspace:manage_settings");
  const canCreate = await holds("saved_view:create");
  // Strict policy enforcement evaluates only the closed `OWNER_PREDICATES` DSL, so it refuses
  // lead-only PATCH until `rbac.md` extends it. Gate the read/grant projection to match.
  const ledTeamIds =
    canCreate &&
    !apiKey &&
    !enforcedPolicySources.has("apps/api/src/view/policy.ts")
      ? await listLedTeamIds(workspaceId, userId, executor)
      : new Set<string>();

  return (view: {
    createdBy: string;
    visibility: string;
    sharedWithTeamId: string | null;
  }): SavedViewEditGrant | null => {
    if (canManage || (canCreate && view.createdBy === personId))
      return "owner_or_manager";
    return view.visibility === "team" &&
      view.sharedWithTeamId !== null &&
      ledTeamIds.has(view.sharedWithTeamId)
      ? "team_lead"
      : null;
  };
}

export async function assertCanEditView(
  view: {
    workspaceId: string;
    createdBy: string;
    visibility: string;
    sharedWithTeamId: string | null;
  },
  personId: string,
  userId: string,
  apiKey?: ApiKeyPermissionScope,
  executor: DbOrTx = db,
): Promise<SavedViewEditGrant> {
  const grantFor = await savedViewEditGrants(
    view.workspaceId,
    personId,
    userId,
    apiKey,
    executor,
  );
  const grant = grantFor(view);
  if (!grant)
    throw new HTTPException(403, { message: "Insufficient permissions" });
  return grant;
}

/**
 * `DELETE /api/views/{id}` stays with the route policy alone: `workspace:manage_settings`, or
 * the owner with `saved_view:create`, each intersected with API-key scope. A team lead may
 * not delete another person's view. Checked at admission and again against the locked row.
 */
export async function assertCanDeleteView(
  view: { workspaceId: string; createdBy: string },
  personId: string,
  userId: string,
  apiKey?: ApiKeyPermissionScope,
  executor: DbOrTx = db,
): Promise<void> {
  await assertCallerHasCapabilityOrOwner(
    view.workspaceId,
    userId,
    "workspace:manage_settings",
    "saved_view:create",
    view.createdBy === personId,
    capabilityCredential(apiKey),
    executor,
  );
}
