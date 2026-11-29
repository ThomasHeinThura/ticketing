import { capabilityTier, isCapability } from "@taskdesk/permissions";
import { isReadCapability } from "../api-key/capability-set";
import { findPersonIdForUser } from "../api-key/repository";
import db from "../database";
import { findApiKeyOwnerStatus } from "../utils/access-lookups.repository";
import { AUTH_CODE_TTL_MS } from "./config";
import {
  consumeAuthorizationRequest,
  insertAuthCode,
} from "./grant.repository";
import { generateToken } from "./tokens";

/** An OAuth protocol error (RFC 6749 section 5.2 names) raised by the grant services. */
export class OAuthFlowError extends Error {
  constructor(
    readonly error:
      | "invalid_request"
      | "invalid_grant"
      | "invalid_client"
      | "invalid_target"
      | "invalid_scope"
      | "access_denied"
      | "unsupported_grant_type"
      | "unauthorized_client",
    description?: string,
  ) {
    super(description ?? error);
    this.name = "OAuthFlowError";
  }
}

/**
 * A grant carries a non-empty set of known, workspace-tier capabilities. Instance-tier
 * capabilities are never grantable (spec 6.3), whatever a caller or a stored snapshot says.
 */
export function assertGrantableCapabilities(
  capabilities: readonly string[],
): string[] {
  const unique = [...new Set(capabilities)].sort();
  if (
    unique.length === 0 ||
    !unique.every(
      (name) => isCapability(name) && capabilityTier(name) === "workspace",
    )
  )
    throw new OAuthFlowError(
      "invalid_scope",
      "capabilities: a non-empty set of workspace capabilities is required",
    );
  return unique;
}

export function requiresWriteStepUp(capabilities: readonly string[]): boolean {
  return capabilities.some((name) => !isReadCapability(name as never));
}

/**
 * Turns an approved authorization request into a 60 second, single-use code. The request must
 * be bound to `userId`; it is consumed in the same transaction. Consent (slice 3) decides the
 * capability set and, for a write grant, supplies the step-up bound to it.
 */
export async function issueAuthCode(input: {
  requestId: string;
  userId: string;
  capabilities: string[];
  stepUpId: string | null;
  now?: Date;
}): Promise<{ code: string }> {
  const now = input.now ?? new Date();
  const capabilities = assertGrantableCapabilities(input.capabilities);
  if (requiresWriteStepUp(capabilities) && input.stepUpId === null)
    throw new OAuthFlowError(
      "access_denied",
      "a write grant needs a step-up bound to this client",
    );
  const owner = await findApiKeyOwnerStatus(input.userId);
  const personId = await findPersonIdForUser(input.userId);
  if (
    !owner ||
    !personId ||
    owner.banned === true ||
    owner.personActive !== true ||
    owner.personSide !== "staff"
  )
    throw new OAuthFlowError("access_denied", "only active staff may connect");
  const { token, hash } = generateToken("tdc_");
  const issued = await db.transaction(async (tx) => {
    const request = await consumeAuthorizationRequest(tx, {
      requestId: input.requestId,
      userId: input.userId,
      now,
    });
    if (!request) return false;
    await insertAuthCode(tx, {
      codeHash: hash,
      clientId: request.clientId,
      userId: input.userId,
      personId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      resource: request.resource,
      capabilities,
      stepUpId: input.stepUpId,
      expiresAt: new Date(now.getTime() + AUTH_CODE_TTL_MS),
    });
    return true;
  });
  if (!issued)
    throw new OAuthFlowError(
      "invalid_request",
      "the authorization request is unknown, expired, used or bound to another user",
    );
  return { code: token };
}
