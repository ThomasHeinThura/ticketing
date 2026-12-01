import { expandCapabilities, roleScopeTier } from "@taskdesk/permissions";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";

/**
 * Every capability the person behind a grant key holds right now in any scope they belong to,
 * intersected with the key's frozen subset (owner RBAC ∩ key subset, AK-3). It only decides
 * which tools `tools/list` shows; every call is still authorised by its own route. It is read
 * per request, so a role downgrade narrows the next listing.
 */
export async function liveKeyCapabilities(key: {
  id: string;
  userId: string;
  permissions: Record<string, string[]> | null;
}): Promise<Set<string>> {
  const identity = await resolveRequestIdentity({
    userId: key.userId,
    apiKey: { ...key, enabled: true, isMcp: true },
  });
  if (!identity || identity.keyCapabilities === undefined) return new Set();
  const keyHeld = expandCapabilities(identity.keyCapabilities);
  const held = new Set<string>();
  for (const grant of identity.authority)
    for (const capability of expandCapabilities(grant.capabilities, {
      tier: roleScopeTier(grant.scope),
    }))
      if (keyHeld.has(capability)) held.add(capability);
  return held;
}
