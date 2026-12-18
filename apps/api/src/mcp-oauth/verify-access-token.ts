import { loadApiKeyKind } from "../api-key/repository";
import { findApiKeyOwnerStatus } from "../utils/access-lookups.repository";
import { apiKeyScopeFromStoredPermissions } from "../utils/require-api-key-permission-scope";
import { findAccessTokenContext, findKeyRow } from "./access-token.repository";
import { grantDeadlines } from "./grant-lifetime";
import { getMcpOAuthSettings } from "./settings";
import { hashToken } from "./tokens";

export type AccessTokenRefusal =
  | "unknown"
  | "expired"
  | "grant_revoked"
  | "idle"
  | "absolute"
  | "key_disabled"
  | "key_expired"
  | "owner_banned"
  | "owner_inactive"
  | "owner_not_staff";

export type VerifiedAccessToken =
  | {
      ok: true;
      grantId: string;
      toolCatalogVersion: number;
      clientId: string;
      keyId: string;
      personId: string;
      userId: string;
    }
  | { ok: false; reason: AccessTokenRefusal };

/**
 * Spec 6.4: the checks a pasted key gets, plus the grant's own. One joined lookup (token to
 * grant to key to owner), then the owner's current lowered caps. Nothing here widens authority:
 * the key still carries its frozen subset and every tool call re-reads the owner's live RBAC.
 */
export async function verifyAccessToken(
  token: string,
  now: Date = new Date(),
): Promise<VerifiedAccessToken> {
  if (!token.startsWith("tdo_")) return { ok: false, reason: "unknown" };
  const row = await findAccessTokenContext(hashToken(token));
  if (!row) return { ok: false, reason: "unknown" };
  const refuse = (reason: AccessTokenRefusal): VerifiedAccessToken => ({
    ok: false,
    reason,
  });
  const at = now.getTime();
  if (row.tokenExpiresAt.getTime() <= at) return refuse("expired");
  if (row.grant.revokedAt) return refuse("grant_revoked");
  const { absoluteAt, idleAt } = grantDeadlines(
    row.grant,
    await getMcpOAuthSettings(),
  );
  if (at >= absoluteAt) return refuse("absolute");
  if (at >= idleAt) return refuse("idle");
  if (row.keyEnabled !== true || row.keyDisabledAt)
    return refuse("key_disabled");
  if (row.keyExpiresAt && row.keyExpiresAt.getTime() <= at)
    return refuse("key_expired");
  if (!row.ownerUserId || row.banned === true) return refuse("owner_banned");
  if (row.personActive !== true) return refuse("owner_inactive");
  if (row.personSide !== "staff") return refuse("owner_not_staff");
  return {
    ok: true,
    grantId: row.grant.id,
    toolCatalogVersion: row.grant.toolCatalogVersion,
    clientId: row.grant.clientId,
    keyId: row.grant.apiKeyId,
    personId: row.grant.personId,
    userId: row.ownerUserId,
  };
}

/**
 * The grant key as a request principal for one in-process tool call, or null when it is no
 * longer usable. Mirrors the tail of `verifyApiKey` (kind, owner state) without any secret:
 * the key's own secret was discarded at creation, so this is the only way to act as it.
 */
export async function resolveGrantKeyPrincipal(
  keyId: string,
  now = new Date(),
) {
  const key = await findKeyRow(keyId);
  if (key?.enabled !== true) return null;
  if (key.expiresAt && key.expiresAt.getTime() <= now.getTime()) return null;
  const kind = await loadApiKeyKind(keyId);
  if (
    kind.kind !== "personal" ||
    !kind.isMcp ||
    !kind.personId ||
    kind.disabledAt
  )
    return null;
  const ownerId = key.referenceId ?? key.userId ?? "";
  const owner = ownerId ? await findApiKeyOwnerStatus(ownerId) : undefined;
  if (
    !owner ||
    owner.banned === true ||
    owner.personActive !== true ||
    owner.personSide !== "staff"
  )
    return null;
  return {
    kind,
    key: {
      id: key.id,
      userId: ownerId,
      enabled: true,
      permissions:
        key.permissions === null
          ? null
          : (apiKeyScopeFromStoredPermissions(key.permissions).permissions ??
            {}),
    },
  };
}
