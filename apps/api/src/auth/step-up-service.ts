import { createHash, randomBytes } from "node:crypto";
import { createId } from "@paralleldrive/cuid2";
import type { ScimAdminRequest } from "@taskdesk/domain";
import { canonicalScimAdminRequest } from "@taskdesk/domain";
import type db from "../database";
import {
  canonicalOidcGroupMappingBody,
  OIDC_GROUP_MAPPING_CREATE_OPERATION,
  OIDC_GROUP_MAPPING_CREATE_ROUTE,
  type OIDC_GROUP_MAPPING_UPDATE_OPERATION,
  OIDC_GROUP_MAPPING_UPDATE_ROUTE,
  type OidcGroupMappingCreateRequest,
  type OidcGroupMappingUpdateRequest,
} from "../identity/oidc-group-mapping-contract";
import { withTotpSessionEnrollment } from "../pending-action/credential-invalidation";
import { loadLocalFactorState } from "./local-factor-service";
import {
  consumeOperationProofRecord,
  consumePendingActionProofRecord,
  createOperationChallengeRecord,
  createPendingActionChallengeRecord,
  issueOperationTokenRecord,
  issuePendingActionTokenRecord,
  type PendingActionStepUpAdmission,
  type StepUpExecutor,
  type VerifiedStepUpAuthentication,
} from "./repository";

export const STEP_UP_OPERATION = "metrics_token_rotate" as const;
export const STEP_UP_ROUTE =
  "POST /api/instance/observability/metrics-token/rotate" as const;
export const MFA_RESET_OPERATION = "mfa_reset" as const;
export const MFA_RESET_ROUTE =
  "POST /api/instance/users/{id}/reset-mfa" as const;
export const INSTANCE_ADMIN_GRANT_OPERATION = "instance_admin_grant" as const;
export const INSTANCE_ADMIN_GRANT_ROUTE =
  "POST /api/instance/users/{id}/grant-admin" as const;
export const INSTANCE_ADMIN_SUSPEND_OPERATION =
  "instance_admin_suspend" as const;
export const INSTANCE_ADMIN_SUSPEND_ROUTE =
  "POST /api/instance/users/{id}/suspend" as const;
export const SCIM_ADMIN_OPERATION = "scim_admin_update" as const;
export const SCIM_ADMIN_ROUTE =
  "PATCH /api/instance/identity-connections/{id}/scim" as const;
export const SCIM_TOKEN_ROTATE_OPERATION = "scim_token_rotate" as const;
export const SCIM_TOKEN_ROTATE_ROUTE =
  "POST /api/instance/identity-connections/{id}/scim/rotate-token" as const;
export const SCIM_TOKEN_REVOKE_OPERATION = "scim_token_revoke" as const;
export const SCIM_TOKEN_REVOKE_ROUTE =
  "POST /api/instance/identity-connections/{id}/scim/revoke-token" as const;
export const IDENTITY_CONNECTION_CREATE_OPERATION =
  "identity_connection_create" as const;
export const IDENTITY_CONNECTION_CREATE_ROUTE =
  "POST /api/instance/identity-connections" as const;
export const IDENTITY_CONNECTION_CONFIGURE_OPERATION =
  "identity_connection_configure" as const;
export const IDENTITY_CONNECTION_CONFIGURE_ROUTE =
  "PATCH /api/instance/identity-connections/{id}" as const;
export class StepUpAttemptLimitError extends Error {
  constructor() {
    super("step_up_attempt_limit");
  }
}
export const STEP_UP_CHALLENGE_LIMIT = 5;
export const STEP_UP_CHALLENGE_WINDOW_MINUTES = 15;

export function canonicalRotationBody(version: number): Buffer {
  return canonicalOperationBody(STEP_UP_OPERATION, STEP_UP_ROUTE, version, {
    version,
  });
}

export function canonicalMfaResetBody(
  userId: string,
  verificationNote: string,
): Buffer {
  return canonicalOperationBody(MFA_RESET_OPERATION, MFA_RESET_ROUTE, 1, {
    userId,
    verificationNote,
  });
}

export function canonicalInstanceAdminGrantBody(userId: string): Buffer {
  return canonicalOperationBody(
    INSTANCE_ADMIN_GRANT_OPERATION,
    INSTANCE_ADMIN_GRANT_ROUTE,
    1,
    { userId },
  );
}

export function canonicalInstanceAdminSuspendBody(
  userId: string,
  request: { reason?: string; expiresAt?: string | null },
): Buffer {
  return canonicalOperationBody(
    INSTANCE_ADMIN_SUSPEND_OPERATION,
    INSTANCE_ADMIN_SUSPEND_ROUTE,
    1,
    { userId, request },
  );
}

export function canonicalScimAdminBody(
  connectionId: string,
  request: ScimAdminRequest,
): Buffer {
  return Buffer.from(canonicalScimAdminRequest(connectionId, request), "utf8");
}

export function canonicalScimTokenBody(version: number): Buffer {
  // PA-15 stores the operation, route, version, person and session as separate
  // binding columns. The body hash is only the canonical validated request body.
  return Buffer.from(JSON.stringify({ version }), "utf8");
}

export function canonicalIdentityConnectionCreateBody(
  request: Record<string, unknown>,
): Buffer {
  return canonicalOperationBody(
    IDENTITY_CONNECTION_CREATE_OPERATION,
    IDENTITY_CONNECTION_CREATE_ROUTE,
    1,
    request,
  );
}

export function canonicalIdentityConnectionConfigureBody(
  connectionId: string,
  request: Record<string, unknown>,
): Buffer {
  return canonicalOperationBody(
    IDENTITY_CONNECTION_CONFIGURE_OPERATION,
    IDENTITY_CONNECTION_CONFIGURE_ROUTE,
    Number(request.configVersion),
    { connectionId, request },
  );
}

export function createIdentityConnectionChallenge(input: {
  personId: string;
  sessionId: string;
  connectionId?: string;
  request: Record<string, unknown>;
  operation:
    | typeof IDENTITY_CONNECTION_CREATE_OPERATION
    | typeof IDENTITY_CONNECTION_CONFIGURE_OPERATION;
}) {
  const creating = input.operation === IDENTITY_CONNECTION_CREATE_OPERATION;
  return createOperationChallenge({
    personId: input.personId,
    sessionId: input.sessionId,
    operation: input.operation,
    route: creating
      ? IDENTITY_CONNECTION_CREATE_ROUTE
      : IDENTITY_CONNECTION_CONFIGURE_ROUTE,
    version: creating ? 1 : Number(input.request.configVersion),
    body: creating
      ? canonicalIdentityConnectionCreateBody(input.request)
      : canonicalIdentityConnectionConfigureBody(
          input.connectionId ?? "",
          input.request,
        ),
  });
}

export function createScimAdminChallenge(input: {
  personId: string;
  sessionId: string;
  connectionId: string;
  request: ScimAdminRequest;
}) {
  return createOperationChallenge({
    personId: input.personId,
    sessionId: input.sessionId,
    operation: SCIM_ADMIN_OPERATION,
    route: SCIM_ADMIN_ROUTE,
    version: input.request.configVersion,
    body: canonicalScimAdminBody(input.connectionId, input.request),
  });
}

export function createOidcGroupMappingChallenge(input: {
  personId: string;
  sessionId: string;
  connectionId: string;
  mappingId?: string;
  request: OidcGroupMappingCreateRequest | OidcGroupMappingUpdateRequest;
  operation:
    | typeof OIDC_GROUP_MAPPING_CREATE_OPERATION
    | typeof OIDC_GROUP_MAPPING_UPDATE_OPERATION;
}) {
  const creating = input.operation === OIDC_GROUP_MAPPING_CREATE_OPERATION;
  return createOperationChallenge({
    personId: input.personId,
    sessionId: input.sessionId,
    operation: input.operation,
    route: creating
      ? OIDC_GROUP_MAPPING_CREATE_ROUTE
      : OIDC_GROUP_MAPPING_UPDATE_ROUTE,
    version: input.request.configVersion,
    body: canonicalOidcGroupMappingBody(input),
  });
}

export function createScimTokenChallenge(input: {
  personId: string;
  sessionId: string;
  connectionId: string;
  version: number;
  operation:
    | typeof SCIM_TOKEN_ROTATE_OPERATION
    | typeof SCIM_TOKEN_REVOKE_OPERATION;
}) {
  const route =
    input.operation === SCIM_TOKEN_ROTATE_OPERATION
      ? SCIM_TOKEN_ROTATE_ROUTE
      : SCIM_TOKEN_REVOKE_ROUTE;
  return createOperationChallenge({
    personId: input.personId,
    sessionId: input.sessionId,
    operation: input.operation,
    route,
    version: input.version,
    body: canonicalScimTokenBody(input.version),
  });
}

export function canonicalOperationBody(
  operation: string,
  route: string,
  version: number,
  request: Record<string, unknown>,
): Buffer {
  return Buffer.from(
    JSON.stringify({ operation, route, version, request }),
    "utf8",
  );
}

export function sha256(value: Buffer | string): Buffer {
  return createHash("sha256").update(value).digest();
}

export async function createRotationChallenge(input: {
  personId: string;
  sessionId: string;
  version: number;
}) {
  return createOperationChallenge({
    ...input,
    operation: STEP_UP_OPERATION,
    route: STEP_UP_ROUTE,
    body: canonicalRotationBody(input.version),
  });
}

export async function createMfaResetChallenge(input: {
  personId: string;
  sessionId: string;
  userId: string;
  verificationNote: string;
}) {
  return createOperationChallenge({
    personId: input.personId,
    sessionId: input.sessionId,
    userId: input.userId,
    operation: MFA_RESET_OPERATION,
    route: MFA_RESET_ROUTE,
    version: 1,
    body: canonicalMfaResetBody(input.userId, input.verificationNote),
  });
}

export async function createInstanceAdminGrantChallenge(input: {
  personId: string;
  sessionId: string;
  userId: string;
}) {
  return createOperationChallenge({
    ...input,
    operation: INSTANCE_ADMIN_GRANT_OPERATION,
    route: INSTANCE_ADMIN_GRANT_ROUTE,
    version: 1,
    body: canonicalInstanceAdminGrantBody(input.userId),
  });
}

export async function createInstanceAdminSuspendChallenge(input: {
  personId: string;
  sessionId: string;
  userId: string;
  request: { reason?: string; expiresAt?: string | null };
}) {
  return createOperationChallenge({
    ...input,
    operation: INSTANCE_ADMIN_SUSPEND_OPERATION,
    route: INSTANCE_ADMIN_SUSPEND_ROUTE,
    version: 1,
    body: canonicalInstanceAdminSuspendBody(input.userId, input.request),
  });
}

export async function createPendingActionChallenge(input: {
  personId: string;
  sessionId: string;
  pendingActionId: string;
}) {
  const id = createId();
  const nonce = randomBytes(32);
  const challengeExpiresAt = await withStepUpLifecycle(async (tx) => {
    return createPendingActionChallengeRecord(tx, {
      id,
      personId: input.personId,
      sessionId: input.sessionId,
      pendingActionId: input.pendingActionId,
      nonceHash: sha256(nonce),
      limit: STEP_UP_CHALLENGE_LIMIT,
      onLimit: () => {
        throw new StepUpAttemptLimitError();
      },
    });
  });
  if (!challengeExpiresAt) return null;
  return {
    id,
    nonce: nonce.toString("base64url"),
    expiresAt: challengeExpiresAt.toISOString(),
  };
}

export async function createOperationChallenge(input: {
  personId: string;
  sessionId: string;
  userId?: string;
  operation: string;
  route: string;
  version: number;
  body: Buffer;
}) {
  const id = createId();
  const nonce = randomBytes(32);
  const bodyHash = sha256(input.body);
  const challengeExpiresAt = await withStepUpLifecycle(async (tx) => {
    const expiresAt = await createOperationChallengeRecord(tx, {
      id,
      personId: input.personId,
      sessionId: input.sessionId,
      operation: input.operation,
      route: input.route,
      version: input.version,
      bodyHash,
      nonceHash: sha256(nonce),
      limit: STEP_UP_CHALLENGE_LIMIT,
    });
    if (!expiresAt) throw new StepUpAttemptLimitError();
    return expiresAt;
  });

  return {
    id,
    nonce: nonce.toString("base64url"),
    expiresAt: challengeExpiresAt.toISOString(),
  };
}

type StepUpTransaction = StepUpExecutor;

type StepUpFinalizer = <T>(
  callback: (executor: StepUpTransaction) => Promise<T>,
) => Promise<T | null>;

/** Admit every step-up producer through the existing PA lifecycle transaction. */
async function withStepUpLifecycle<T>(
  callback: (
    executor: StepUpTransaction,
    finalize: StepUpFinalizer,
  ) => Promise<T>,
): Promise<T> {
  let finalizationError: unknown;
  let hasFinalizationError = false;
  const result = await withTotpSessionEnrollment(
    async (executor) => {
      const finalize: StepUpFinalizer = async (work) => {
        try {
          return await executor.transaction((nested) => work(nested));
        } catch (error) {
          finalizationError = error;
          hasFinalizationError = true;
          return null;
        }
      };
      return callback(executor, finalize);
    },
    { markExplicitSessionMutation: false },
  );
  if (hasFinalizationError) throw finalizationError;
  return result;
}

export async function consumeRotationProof(
  tx: StepUpTransaction,
  input: {
    token: string;
    personId: string;
    sessionId: string;
    version: number;
  },
): Promise<{
  authMethod:
    | "password"
    | "totp"
    | "backup_code"
    | "sso_prompt_login"
    | "email_otp";
} | null> {
  return consumeOperationProof(tx, {
    ...input,
    operation: STEP_UP_OPERATION,
    route: STEP_UP_ROUTE,
    body: canonicalRotationBody(input.version),
  });
}

export async function consumeMfaResetProof(
  tx: StepUpTransaction,
  input: {
    token: string;
    personId: string;
    sessionId: string;
    userId: string;
    verificationNote: string;
  },
): Promise<{
  authMethod:
    | "password"
    | "totp"
    | "backup_code"
    | "sso_prompt_login"
    | "email_otp";
} | null> {
  return consumeOperationProof(tx, {
    ...input,
    version: 1,
    operation: MFA_RESET_OPERATION,
    route: MFA_RESET_ROUTE,
    body: canonicalMfaResetBody(input.userId, input.verificationNote),
  });
}

export async function consumeInstanceAdminGrantProof(
  tx: StepUpTransaction,
  input: { token: string; personId: string; sessionId: string; userId: string },
): Promise<{
  authMethod:
    | "password"
    | "totp"
    | "backup_code"
    | "sso_prompt_login"
    | "email_otp";
} | null> {
  return consumeOperationProof(tx, {
    ...input,
    version: 1,
    operation: INSTANCE_ADMIN_GRANT_OPERATION,
    route: INSTANCE_ADMIN_GRANT_ROUTE,
    body: canonicalInstanceAdminGrantBody(input.userId),
  });
}

export async function consumeInstanceAdminSuspendProof(
  tx: StepUpTransaction,
  input: {
    token: string;
    personId: string;
    sessionId: string;
    userId: string;
    request: { reason?: string; expiresAt?: string | null };
  },
): Promise<{
  authMethod:
    | "password"
    | "totp"
    | "backup_code"
    | "sso_prompt_login"
    | "email_otp";
} | null> {
  return consumeOperationProof(tx, {
    ...input,
    version: 1,
    operation: INSTANCE_ADMIN_SUSPEND_OPERATION,
    route: INSTANCE_ADMIN_SUSPEND_ROUTE,
    body: canonicalInstanceAdminSuspendBody(input.userId, input.request),
  });
}

export async function consumePendingActionProof(
  tx: StepUpTransaction,
  input: {
    token: string;
    personId: string;
    sessionId: string;
    userId: string;
    pendingActionId: string;
  },
): Promise<{ id: string; authMethod: string } | null> {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(input.token)) return null;
  const raw = Buffer.from(input.token, "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== input.token)
    return null;
  const tokenHash = sha256(raw);
  const factor = await loadLocalFactorState(input.userId, tx);
  if (factor.personId !== input.personId) return null;
  return consumePendingActionProofRecord(tx, {
    tokenHash,
    personId: input.personId,
    sessionId: input.sessionId,
    pendingActionId: input.pendingActionId,
    isAuthMethodAllowed: (authMethod) =>
      authMethod === "password" ||
      authMethod === "sso_prompt_login" ||
      authMethod === "email_otp"
        ? !factor.required && !factor.enabled
        : (authMethod === "totp" || authMethod === "backup_code") &&
          factor.enabled,
  });
}

export async function consumeScimAdminProof(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  input: {
    token: string;
    personId: string;
    sessionId: string;
    connectionId: string;
    request: ScimAdminRequest;
  },
) {
  return consumeOperationProof(tx, {
    ...input,
    version: input.request.configVersion,
    operation: SCIM_ADMIN_OPERATION,
    route: SCIM_ADMIN_ROUTE,
    body: canonicalScimAdminBody(input.connectionId, input.request),
  });
}

export async function consumeOidcGroupMappingProof(
  tx: StepUpTransaction,
  input: {
    token: string;
    personId: string;
    sessionId: string;
    connectionId: string;
    mappingId?: string;
    request: OidcGroupMappingCreateRequest | OidcGroupMappingUpdateRequest;
    operation:
      | typeof OIDC_GROUP_MAPPING_CREATE_OPERATION
      | typeof OIDC_GROUP_MAPPING_UPDATE_OPERATION;
  },
) {
  const creating = input.operation === OIDC_GROUP_MAPPING_CREATE_OPERATION;
  return consumeOperationProof(tx, {
    ...input,
    version: input.request.configVersion,
    route: creating
      ? OIDC_GROUP_MAPPING_CREATE_ROUTE
      : OIDC_GROUP_MAPPING_UPDATE_ROUTE,
    body: canonicalOidcGroupMappingBody(input),
  });
}

export async function consumeIdentityConnectionProof(
  tx: StepUpTransaction,
  input: {
    token: string;
    personId: string;
    sessionId: string;
    connectionId?: string;
    request: Record<string, unknown>;
    operation:
      | typeof IDENTITY_CONNECTION_CREATE_OPERATION
      | typeof IDENTITY_CONNECTION_CONFIGURE_OPERATION;
  },
) {
  const creating = input.operation === IDENTITY_CONNECTION_CREATE_OPERATION;
  return consumeOperationProof(tx, {
    ...input,
    version: creating ? 1 : Number(input.request.configVersion),
    route: creating
      ? IDENTITY_CONNECTION_CREATE_ROUTE
      : IDENTITY_CONNECTION_CONFIGURE_ROUTE,
    body: creating
      ? canonicalIdentityConnectionCreateBody(input.request)
      : canonicalIdentityConnectionConfigureBody(
          input.connectionId ?? "",
          input.request,
        ),
  });
}

export async function consumeScimTokenProof(
  tx: StepUpTransaction,
  input: {
    token: string;
    personId: string;
    sessionId: string;
    connectionId: string;
    version: number;
    operation:
      | typeof SCIM_TOKEN_ROTATE_OPERATION
      | typeof SCIM_TOKEN_REVOKE_OPERATION;
  },
) {
  const route =
    input.operation === SCIM_TOKEN_ROTATE_OPERATION
      ? SCIM_TOKEN_ROTATE_ROUTE
      : SCIM_TOKEN_REVOKE_ROUTE;
  return consumeOperationProof(tx, {
    ...input,
    route,
    body: canonicalScimTokenBody(input.version),
  });
}

export async function consumeOperationProof(
  tx: StepUpTransaction,
  input: {
    token: string;
    personId: string;
    sessionId: string;
    userId?: string;
    version: number;
    operation: string;
    route: string;
    body: Buffer;
  },
): Promise<{
  authMethod:
    | "password"
    | "totp"
    | "backup_code"
    | "sso_prompt_login"
    | "email_otp";
} | null> {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(input.token)) return null;
  const raw = Buffer.from(input.token, "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== input.token)
    return null;
  const tokenHash = sha256(raw);
  const bodyHash = sha256(input.body);
  return consumeOperationProofRecord(tx, {
    tokenHash,
    personId: input.personId,
    sessionId: input.sessionId,
    operation: input.operation,
    route: input.route,
    version: input.version,
    bodyHash,
  });
}

export async function issueRotationToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    portal?: "agent" | "customer";
    version: number;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  return issueOperationToken(
    {
      ...input,
      operation: STEP_UP_OPERATION,
      route: STEP_UP_ROUTE,
      body: canonicalRotationBody(input.version),
    },
    verifyAuthentication,
  );
}

export async function issueMfaResetToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    /** Acting administrator, used to recheck the live session. */
    userId: string;
    /** Reset target, used only in the canonical operation binding. */
    targetUserId: string;
    verificationNote: string;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  return issueOperationToken(
    {
      ...input,
      version: 1,
      operation: MFA_RESET_OPERATION,
      route: MFA_RESET_ROUTE,
      body: canonicalMfaResetBody(input.targetUserId, input.verificationNote),
    },
    verifyAuthentication,
  );
}

export async function issueInstanceAdminGrantToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    targetUserId: string;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  return issueOperationToken(
    {
      ...input,
      version: 1,
      operation: INSTANCE_ADMIN_GRANT_OPERATION,
      route: INSTANCE_ADMIN_GRANT_ROUTE,
      body: canonicalInstanceAdminGrantBody(input.targetUserId),
    },
    verifyAuthentication,
  );
}

export async function issueInstanceAdminSuspendToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    targetUserId: string;
    request: { reason?: string; expiresAt?: string | null };
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  return issueOperationToken(
    {
      ...input,
      version: 1,
      operation: INSTANCE_ADMIN_SUSPEND_OPERATION,
      route: INSTANCE_ADMIN_SUSPEND_ROUTE,
      body: canonicalInstanceAdminSuspendBody(
        input.targetUserId,
        input.request,
      ),
    },
    verifyAuthentication,
  );
}

export async function issuePendingActionToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    pendingActionId: string;
    expectedPendingAction?: PendingActionStepUpAdmission;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(input.nonce)) return null;
  const nonce = Buffer.from(input.nonce, "base64url");
  if (nonce.length !== 32 || nonce.toString("base64url") !== input.nonce)
    return null;
  const token = randomBytes(32);
  const result = await withStepUpLifecycle((tx, finalize) =>
    issuePendingActionTokenRecord(tx, {
      id: input.id,
      personId: input.personId,
      sessionId: input.sessionId,
      userId: input.userId,
      pendingActionId: input.pendingActionId,
      expectedPendingAction: input.expectedPendingAction,
      nonceHash: sha256(nonce),
      tokenHash: sha256(token),
      verifyAuthentication,
      finalize,
    }),
  );
  return result
    ? {
        token: token.toString("base64url"),
        expiresAt: result.tokenExpiresAt.toISOString(),
        authMethod: result.authMethod,
      }
    : null;
}

export async function issueScimAdminToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    connectionId: string;
    request: ScimAdminRequest;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  return issueOperationToken(
    {
      ...input,
      version: input.request.configVersion,
      operation: SCIM_ADMIN_OPERATION,
      route: SCIM_ADMIN_ROUTE,
      body: canonicalScimAdminBody(input.connectionId, input.request),
    },
    verifyAuthentication,
  );
}

export async function issueOidcGroupMappingToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    connectionId: string;
    mappingId?: string;
    request: OidcGroupMappingCreateRequest | OidcGroupMappingUpdateRequest;
    operation:
      | typeof OIDC_GROUP_MAPPING_CREATE_OPERATION
      | typeof OIDC_GROUP_MAPPING_UPDATE_OPERATION;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  const creating = input.operation === OIDC_GROUP_MAPPING_CREATE_OPERATION;
  return issueOperationToken(
    {
      ...input,
      version: input.request.configVersion,
      route: creating
        ? OIDC_GROUP_MAPPING_CREATE_ROUTE
        : OIDC_GROUP_MAPPING_UPDATE_ROUTE,
      body: canonicalOidcGroupMappingBody(input),
    },
    verifyAuthentication,
  );
}

export async function issueIdentityConnectionToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    connectionId?: string;
    request: Record<string, unknown>;
    operation:
      | typeof IDENTITY_CONNECTION_CREATE_OPERATION
      | typeof IDENTITY_CONNECTION_CONFIGURE_OPERATION;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  const creating = input.operation === IDENTITY_CONNECTION_CREATE_OPERATION;
  return issueOperationToken(
    {
      ...input,
      version: creating ? 1 : Number(input.request.configVersion),
      route: creating
        ? IDENTITY_CONNECTION_CREATE_ROUTE
        : IDENTITY_CONNECTION_CONFIGURE_ROUTE,
      body: creating
        ? canonicalIdentityConnectionCreateBody(input.request)
        : canonicalIdentityConnectionConfigureBody(
            input.connectionId ?? "",
            input.request,
          ),
    },
    verifyAuthentication,
  );
}

export async function issueScimTokenToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    connectionId: string;
    version: number;
    operation:
      | typeof SCIM_TOKEN_ROTATE_OPERATION
      | typeof SCIM_TOKEN_REVOKE_OPERATION;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  const route =
    input.operation === SCIM_TOKEN_ROTATE_OPERATION
      ? SCIM_TOKEN_ROTATE_ROUTE
      : SCIM_TOKEN_REVOKE_ROUTE;
  return issueOperationToken(
    {
      ...input,
      route,
      body: canonicalScimTokenBody(input.version),
    },
    verifyAuthentication,
  );
}

export async function issueOperationToken(
  input: {
    id: string;
    nonce: string;
    personId: string;
    sessionId: string;
    userId: string;
    portal?: "agent" | "customer";
    version: number;
    operation: string;
    route: string;
    body: Buffer;
  },
  verifyAuthentication: (
    executor: StepUpTransaction,
  ) => Promise<VerifiedStepUpAuthentication | null>,
) {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(input.nonce)) return null;
  const nonce = Buffer.from(input.nonce, "base64url");
  if (nonce.length !== 32 || nonce.toString("base64url") !== input.nonce) {
    return null;
  }
  const bodyHash = sha256(input.body);
  const token = randomBytes(32);
  const result = await withStepUpLifecycle((tx, finalize) =>
    issueOperationTokenRecord(tx, {
      id: input.id,
      personId: input.personId,
      sessionId: input.sessionId,
      userId: input.userId,
      portal: input.portal,
      operation: input.operation,
      route: input.route,
      version: input.version,
      bodyHash,
      nonceHash: sha256(nonce),
      tokenHash: sha256(token),
      verifyAuthentication,
      finalize,
    }),
  );

  return result
    ? {
        token: token.toString("base64url"),
        expiresAt: result.tokenExpiresAt.toISOString(),
        authMethod: result.authMethod,
      }
    : null;
}
