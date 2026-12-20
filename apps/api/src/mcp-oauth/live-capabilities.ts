import { expandCapabilities, roleScopeTier } from "@taskdesk/permissions";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import { apiKeyScopeSatisfies } from "../utils/require-api-key-permission-scope";
import { userSatisfiesWorkspacePermission } from "../utils/require-workspace-permission";

type LiveGrantKey = {
  id: string;
  userId: string;
  permissions: Record<string, string[]> | null;
};

/**
 * Every capability the person behind a grant key holds right now in any scope they belong to,
 * intersected with the key's frozen subset (owner RBAC ∩ key subset, AK-3). This is the pure
 * canonical closure: implications are honored, so a key scoped to `project:manage_settings`
 * also carries canonical `project:update` and the `update_project` field-edit tool. It only
 * decides which tools `tools/list` shows; every call is still authorised by its own route.
 * It is read per request, so a role downgrade narrows the next listing.
 *
 * `allowsLegacyProjectUpdate` is deliberately separate from that canonical closure. It gates
 * the legacy project-update routes exposed as `update_project_summary`,
 * `update_project_health`, `create_milestone`, `update_milestone`,
 * `create_project_prerequisite`, `update_project_prerequisite` and
 * `create_project_document_link`; the other milestone, prerequisite, stakeholder and
 * document-link writes; project archive, unarchive and restore; and project reorder. Those
 * retained routes
 * additionally require the key's stored scope to contain literal `project:update` and the
 * caller's workspace membership role to satisfy the legacy `project:update` statements in a
 * workspace where they also hold workspace-scope `project:update` authority. A project-scope
 * grant never qualifies by itself, and authority is never combined across workspaces: each
 * workspace-scope grant below is checked only against the caller's membership in that same
 * workspace.
 */
export async function liveKeyToolAccess(key: LiveGrantKey): Promise<{
  capabilities: Set<string>;
  allowsLegacyProjectUpdate: boolean;
}> {
  const keyHasLiteralProjectUpdate = apiKeyScopeSatisfies(
    { permissions: key.permissions },
    { project: ["update"] },
  );
  const identity = await resolveRequestIdentity({
    userId: key.userId,
    apiKey: { ...key, enabled: true, isMcp: true },
  });
  if (!identity || identity.keyCapabilities === undefined) {
    return { capabilities: new Set(), allowsLegacyProjectUpdate: false };
  }

  const keyHeld = expandCapabilities(identity.keyCapabilities);
  const held = new Set<string>();
  for (const grant of identity.authority)
    for (const capability of expandCapabilities(grant.capabilities, {
      tier: roleScopeTier(grant.scope),
    }))
      if (keyHeld.has(capability)) held.add(capability);

  let allowsLegacyProjectUpdate = false;
  if (keyHasLiteralProjectUpdate) {
    for (const grant of identity.authority) {
      if (grant.scope !== "workspace" || grant.scopeId === null) continue;
      if (
        !expandCapabilities(grant.capabilities, { tier: "workspace" }).has(
          "project:update",
        )
      )
        continue;
      if (
        await userSatisfiesWorkspacePermission(grant.scopeId, key.userId, {
          project: ["update"],
        })
      ) {
        allowsLegacyProjectUpdate = true;
        break;
      }
    }
  }

  return { capabilities: held, allowsLegacyProjectUpdate };
}

export async function liveKeyCapabilities(
  key: LiveGrantKey,
): Promise<Set<string>> {
  return (await liveKeyToolAccess(key)).capabilities;
}
