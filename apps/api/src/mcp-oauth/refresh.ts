import { lockApiKey } from "../api-key/repository";
import db from "../database";
import { findApiKeyOwnerStatus } from "../utils/access-lookups.repository";
import type { OauthClient } from "./client.repository";
import { OAuthFlowError } from "./code";
import {
  consumeRefreshToken,
  findRefreshWithGrant,
  insertAccessToken,
  insertRefreshToken,
  lockGrant,
  pruneExpiredAccessTokens,
  touchGrant,
} from "./grant.repository";
import { revokeGrant } from "./revoke";
import { lockMcpOAuthSettings } from "./settings";
import { type TokenResponse, tokenResponse } from "./token";
import { generateToken, hashToken } from "./tokens";

type Outcome =
  | { kind: "ok"; response: TokenResponse }
  | { kind: "error"; error: OAuthFlowError }
  | { kind: "reuse"; grantId: string };

/**
 * `refresh_token` grant with rotation. Every use consumes the presented token in one atomic
 * statement and issues the next pair. A token that was already consumed (a replay, or the
 * loser of a parallel use) revokes the whole grant. Lifetimes are re-read every time, so a cap
 * the owner lowered ends grants that already exist.
 */
export async function rotateRefreshToken(input: {
  token: string;
  client: OauthClient;
  now?: Date;
}): Promise<TokenResponse> {
  const now = input.now ?? new Date();
  const hash = hashToken(input.token);
  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    // Shared lock on the settings row, first: the kill switch either commits before (refused
    // here) or waits for this rotation and then revokes the new tokens. Caps are read here too.
    const settings = await lockMcpOAuthSettings(tx, "share");
    if (!settings.enabled)
      return { kind: "error", error: new OAuthFlowError("invalid_grant") };
    const invalid = (): Outcome => ({
      kind: "error",
      error: new OAuthFlowError("invalid_grant"),
    });
    const first = await findRefreshWithGrant(tx, hash);
    if (!first) return invalid();
    // Lock order: api key, then grant (same as revocation), then re-read, so a revocation that
    // committed meanwhile is seen and a vanished grant is an invalid_grant, not a 500.
    if (!(await lockApiKey(tx, first.grant.apiKeyId))) return invalid();
    if (!(await lockGrant(tx, first.grant.id))) return invalid();
    const found = await findRefreshWithGrant(tx, hash);
    if (!found) return invalid();
    const { grant } = found;
    // Another client's token is refused without being consumed.
    if (grant.clientId !== input.client.id) return invalid();
    if (grant.revokedAt) return invalid();

    const lastActivity = (grant.lastUsedAt ?? grant.createdAt).getTime();
    const absoluteAt = Math.min(
      grant.absoluteExpiresAt.getTime(),
      grant.createdAt.getTime() + settings.absoluteSec * 1000,
    );
    const idleAt = Math.min(
      grant.refreshIdleExpiresAt.getTime(),
      lastActivity + settings.refreshIdleSec * 1000,
      absoluteAt,
    );
    if (now.getTime() >= absoluteAt || now.getTime() >= idleAt)
      return invalid();
    if (
      found.keyEnabled !== true ||
      (found.keyExpiresAt && found.keyExpiresAt.getTime() <= now.getTime())
    )
      return invalid();
    const owner = found.ownerUserId
      ? await findApiKeyOwnerStatus(found.ownerUserId, tx)
      : undefined;
    if (
      !owner ||
      owner.banned === true ||
      owner.personActive !== true ||
      owner.personSide !== "staff"
    )
      return invalid();

    if (!(await consumeRefreshToken(tx, hash, now)))
      return { kind: "reuse", grantId: grant.id };

    const nextIdleAt = new Date(
      Math.min(now.getTime() + settings.refreshIdleSec * 1000, absoluteAt),
    );
    const accessExpiresAt = new Date(
      Math.min(now.getTime() + settings.accessTtlSec * 1000, absoluteAt),
    );
    const refresh = generateToken("tdr_");
    const access = generateToken("tdo_");
    await insertRefreshToken(tx, {
      hash: refresh.hash,
      grantId: grant.id,
      familyId: grant.familyId,
    });
    await insertAccessToken(tx, {
      hash: access.hash,
      grantId: grant.id,
      expiresAt: accessExpiresAt,
    });
    await touchGrant(tx, grant.id, { idleExpiresAt: nextIdleAt, now });
    await pruneExpiredAccessTokens(tx, grant.id, now);
    return {
      kind: "ok",
      response: tokenResponse({
        accessToken: access.token,
        expiresInSec: Math.floor(
          (accessExpiresAt.getTime() - now.getTime()) / 1000,
        ),
        refreshToken: refresh.token,
      }),
    };
  });
  if (outcome.kind === "reuse") {
    await revokeGrant(outcome.grantId, "reuse", undefined, now);
    throw new OAuthFlowError("invalid_grant");
  }
  if (outcome.kind === "error") throw outcome.error;
  return outcome.response;
}
