import { randomBytes, randomUUID } from "node:crypto";
import { createId } from "@paralleldrive/cuid2";
import type { Capability } from "@taskdesk/permissions";
import { capabilitiesToPermissions } from "../api-key/capability-set";
import { insertApiKey } from "../api-key/repository";
import {
  apiKeySelector,
  hashApiKeySecretArgon2id,
} from "../api-key/secret-hash";
import { API_KEY_PREFIX } from "../api-key/service";
import db from "../database";
import { databaseErrorCode } from "../identity/grant-closure-retry";
import { findApiKeyOwnerStatus } from "../utils/access-lookups.repository";
import { auditMcpOAuth, notifyAuditFailure, personActor } from "./audit";
import { lockClient, type OauthClient, touchClient } from "./client.repository";
import { assertGrantableCapabilities, OAuthFlowError } from "./code";
import { MCP_OAUTH_SCOPE, mcpResourceUrl } from "./config";
import {
  deleteAuthCode,
  findAuthCodeUserId,
  insertAccessToken,
  insertGrant,
  insertRefreshToken,
  lockOwnerShared,
} from "./grant.repository";
import { verifyS256 } from "./pkce";
import { lockMcpOAuthSettings } from "./settings";
import { generateToken, hashToken } from "./tokens";

export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: typeof MCP_OAUTH_SCOPE;
};

export function tokenResponse(input: {
  accessToken: string;
  expiresInSec: number;
  refreshToken: string;
}): TokenResponse {
  return {
    access_token: input.accessToken,
    token_type: "Bearer",
    expires_in: input.expiresInSec,
    refresh_token: input.refreshToken,
    scope: MCP_OAUTH_SCOPE,
  };
}

/**
 * `authorization_code` grant. The code is deleted first, in the transaction that either
 * creates the grant or commits the deletion alone, so a wrong verifier, redirect or client
 * burns it. One transaction creates the grant, its hidden key row (random secret hashed and
 * discarded, so it can never be used as a `tdk_` key), the first refresh token, the first
 * access token and the `grant_created` audit event.
 */
export async function exchangeAuthCode(input: {
  code: string;
  verifier: string;
  redirectUri: string;
  client: OauthClient;
  resource?: string | null;
  now?: Date;
}): Promise<TokenResponse> {
  const now = input.now ?? new Date();
  let auditFailed = false;
  const exchange = async (): Promise<TokenResponse | OAuthFlowError> =>
    db.transaction(async (tx): Promise<TokenResponse | OAuthFlowError> => {
      // Shared lock on the settings row: the kill switch (exclusive) either commits first, so
      // this refuses, or waits for this commit and then revokes the grant created here.
      const settings = await lockMcpOAuthSettings(tx, "share");
      if (!settings.enabled) return new OAuthFlowError("invalid_grant");
      // Shared lock: client deletion (exclusive) cannot slip between this check and the commit.
      const liveClient = await lockClient(tx, input.client.id, "share");
      if (!liveClient?.enabled) return new OAuthFlowError("invalid_client");
      // Owner locks come before the code row is deleted, the order password, MFA and session
      // changes use (user row, then the user's codes), so those two sides cannot deadlock. Deactivation locks person first; see the retry below.
      const codeHash = hashToken(input.code);
      const codeOwnerId = await findAuthCodeUserId(tx, codeHash);
      if (codeOwnerId) {
        // Share-lock the owner's user and person rows (password, MFA and session changes lock the
        // user row, deactivation updates the person row) so a revoker either commits before this
        // read or waits for this commit and then revokes the grant created here.
        await lockOwnerShared(tx, codeOwnerId);
      }
      const code = await deleteAuthCode(tx, codeHash);
      if (!code || code.expiresAt.getTime() <= now.getTime())
        return new OAuthFlowError("invalid_grant");
      if (
        code.clientId !== input.client.id ||
        code.redirectUri !== input.redirectUri ||
        !verifyS256(input.verifier, code.codeChallenge)
      )
        return new OAuthFlowError("invalid_grant");
      if (
        code.resource !== mcpResourceUrl() ||
        (input.resource != null && input.resource !== code.resource)
      )
        return new OAuthFlowError("invalid_target");
      let capabilities: string[];
      try {
        capabilities = assertGrantableCapabilities(code.capabilities);
      } catch {
        return new OAuthFlowError("invalid_grant");
      }
      const owner = await findApiKeyOwnerStatus(code.userId, tx);
      if (
        !owner ||
        owner.banned === true ||
        owner.personActive !== true ||
        owner.personSide !== "staff"
      )
        return new OAuthFlowError("invalid_grant");

      const grantId = randomUUID();
      const absoluteExpiresAt = new Date(
        now.getTime() + settings.absoluteSec * 1000,
      );
      const refreshIdleExpiresAt = new Date(
        Math.min(
          now.getTime() + settings.refreshIdleSec * 1000,
          absoluteExpiresAt.getTime(),
        ),
      );
      const accessExpiresAt = new Date(
        Math.min(
          now.getTime() + settings.accessTtlSec * 1000,
          absoluteExpiresAt.getTime(),
        ),
      );
      // The key secret exists only long enough to be hashed.
      const keySecret = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
      const keyId = createId();
      await insertApiKey(tx, {
        id: keyId,
        name: `${input.client.clientName} (OAuth)`,
        prefix: API_KEY_PREFIX,
        start: apiKeySelector(keySecret),
        hashedKey: await hashApiKeySecretArgon2id(keySecret),
        userId: code.userId,
        permissions: capabilitiesToPermissions(capabilities as Capability[]),
        expiresAt: absoluteExpiresAt,
        rateLimitPerMinute: null,
        extension: {
          workspaceId: null,
          personId: code.personId,
          createdByPersonId: code.personId,
          capabilities: null,
          ipAllowlist: null,
          isMcp: true,
          origin: "oauth",
          oauthGrantId: grantId,
        },
      });
      await insertGrant(tx, {
        id: grantId,
        clientId: input.client.id,
        personId: code.personId,
        apiKeyId: keyId,
        toolCatalogVersion: code.toolCatalogVersion,
        familyId: grantId,
        refreshIdleExpiresAt,
        absoluteExpiresAt,
      });
      const refresh = generateToken("tdr_");
      const access = generateToken("tdo_");
      await insertRefreshToken(tx, {
        hash: refresh.hash,
        grantId,
        familyId: grantId,
      });
      await insertAccessToken(tx, {
        hash: access.hash,
        grantId,
        expiresAt: accessExpiresAt,
      });
      auditFailed = await auditMcpOAuth(tx, "grant_created", {
        actor: personActor(code.userId),
        entityType: "oauth_grant",
        entityId: grantId,
        after: {
          grantId,
          clientId: input.client.id,
          personId: code.personId,
          capabilities,
          stepUpUsed: code.stepUpId !== null,
        },
      });
      return tokenResponse({
        accessToken: access.token,
        expiresInSec: Math.floor(
          (accessExpiresAt.getTime() - now.getTime()) / 1000,
        ),
        refreshToken: refresh.token,
      });
    });
  // The owner locks are taken user then person; God Mode deactivation takes person then user, so
  // Postgres can pick this side as the deadlock victim. The rollback restores the code: retry.
  let outcome: TokenResponse | OAuthFlowError;
  for (let attempt = 1; ; attempt += 1) {
    try {
      outcome = await exchange();
      break;
    } catch (error) {
      if (databaseErrorCode(error) !== "40P01" || attempt >= 3) throw error;
      auditFailed = false;
    }
  }
  await notifyAuditFailure(auditFailed);
  if (outcome instanceof OAuthFlowError) throw outcome;
  await touchClient(input.client.id);
  return outcome;
}
