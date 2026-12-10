import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createId } from "@paralleldrive/cuid2";
import type {
  EntraGroupClaimEvidence,
  NormalisedEntraIdentity,
  VerifiedEntraClaims,
} from "@taskdesk/domain";
import {
  canonicalEntraGroupObjectId,
  normaliseEntraClaims,
  parseIdentityClaimMapping,
  parseIdentityJitPolicy,
  validateEntraAdmission,
} from "@taskdesk/domain";
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { and, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { appendAuditLog } from "../audit/audit-writer";
import {
  getFirstActiveUserWorkspaceMembership,
  getSetupCompletionMarker,
} from "../auth/repository";
import { staffSelfRegistrationEnabled } from "../auth/staff-registration";
import {
  customerInvitationContinuationCookieName,
  readCustomerInvitationContinuationContext,
} from "../customer-invitation/continuation-context";
import {
  acceptCustomerInvitationContinuationInTransaction,
  finalizeCustomerInvitationAcceptance,
  validateCustomerInvitationContinuation,
} from "../customer-invitation/service";
import db, { schema } from "../database";
import { appendAuditSavepoint } from "../events/audit-savepoint";
import {
  type DbTransaction,
  enqueueOutboxEvent,
  eventScope,
} from "../events/outbox";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../instance/observability/audit-failure-notifier";
import { logTaskDesk } from "../instance/observability/runtime";
import {
  findWorkspaceRoleId,
  insertWorkspaceMember,
  listPendingStaffInvitationsForEmail,
  markStaffInvitationAcceptedByEmail,
} from "../invitation/repository";
import {
  lockPendingActionLifecycle,
  reportPendingActionAuditFailures,
} from "../pending-action/lifecycle-invalidation";
import {
  captureWorkspaceDeletionAccessForWorkspaces,
  invalidateWorkspaceDeletionAccessLosses,
} from "../pending-action/workspace-access-invalidation";
import { dbNowUtc } from "../utils/db-time";
import { findPendingInvitation } from "../utils/registration.repository";
import { ensureInternalOrganisation } from "../utils/seed-internal-organisation";
import { roleGrantsOwner } from "../utils/workspace-member-roles";
import {
  InsufficientPermissionToGrantError,
  RoleRankError,
} from "../workspace/controllers/workspace-role-errors";
import { assertMayAssignRole } from "../workspace/role-assignment-guard";
import { syncWorkspaceAdminReach } from "../workspace/workspace-admin-reach";
import { lockWorkspaceRoleAssignment } from "../workspace/workspace-role-assignment.repository";
import { invalidateNativeAuthorization } from "../ws";
import {
  type AccountLinkOidcContext,
  accountLinkOidcContextSchema,
} from "./account-link-contract";
import { decryptIdentityClientSecret } from "./client-secret";
import { IdentityGrantClosureChangedError } from "./errors";
import { retryIdentityGrantClosure } from "./grant-closure-retry";
import { projectMembershipKeys } from "./membership-projection";
import {
  exchangeEntraCode,
  loadEntraDiscovery,
  loadEntraJwks,
} from "./oidc-provider";
import {
  completeOidcStepUpCallback,
  isOidcStepUpState,
  oidcStepUpStateCookieName,
} from "./oidc-step-up";
import { validateEntraIdToken } from "./oidc-token";
import {
  findOidcEmailOwner,
  findOidcIdentityForClosure,
  getOidcConnectionForCallback,
  getOidcConnectionForStart,
  getOidcConnectionSnapshot,
  getOidcIdentityForSignIn,
  getOidcPersonForSignIn,
  getOidcUserFactorState,
  listActiveOidcGrantsForSignIn,
  listAdmissionFailedOidcGrants,
  listEnabledOidcDomainOwners,
  listOidcMappingsForReconciliation,
  lockIdentityConnection,
  lockOidcConnection,
  lockOidcDefaultRole,
  lockOidcDefaultWorkspace,
  lockOidcExternalIdentity,
  lockOidcPerson,
  lockOidcVerification,
  lockScimGrantClosure,
  validateOidcMappingRole,
} from "./repository";

const FLOW_TTL_MS = 5 * 60_000;
const STATE_COOKIE = "__Host-tdk_oidc_state";
const DEV_STATE_COOKIE = "tdk_oidc_state";
const IDENTITY_PROVIDER_PREFIX = "taskdesk-entra:";

/**
 * Better Auth `account.account_id` for a JIT identity. PostgreSQL text rejects NUL, so the
 * issuer and subject are percent-encoded (which removes every `:`) and joined by `:`; the
 * pair is therefore unambiguous and splits on the single remaining `:`. No other code parses
 * this value and no earlier row used another format (JIT first login never committed).
 */
export function identityAccountId(issuer: string, subject: string): string {
  return `${encodeURIComponent(issuer)}:${encodeURIComponent(subject)}`;
}

type OidcGrantRetirementReason =
  | "claim_missing"
  | "claim_removed"
  | "claim_overage"
  | "mapping_changed";

function classifyOidcGrantRetirementReason(input: {
  evidence: EntraGroupClaimEvidence;
  grant: {
    roleId: string;
    scope: string;
    scopeId: string;
    oidcGroupMappingId: string | null;
  };
  mapping: typeof schema.oidcGroupMappingTable.$inferSelect | undefined;
  eligibleMappingIds: ReadonlySet<string>;
}): OidcGrantRetirementReason {
  const { evidence, grant, mapping, eligibleMappingIds } = input;
  if (evidence.kind === "overage") return "claim_overage";
  if (evidence.kind === "missing" || evidence.kind === "malformed")
    return "claim_missing";
  if (
    !mapping ||
    !grant.oidcGroupMappingId ||
    mapping.id !== grant.oidcGroupMappingId ||
    !eligibleMappingIds.has(mapping.id) ||
    mapping.roleId !== grant.roleId ||
    mapping.scope !== grant.scope ||
    mapping.scopeId !== grant.scopeId
  ) {
    return "mapping_changed";
  }
  return "claim_removed";
}

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function equalSecret(left: string, right: string) {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function oidcStateCookieName(secure: boolean) {
  return secure ? STATE_COOKIE : DEV_STATE_COOKIE;
}

function originForPortal(portal: "agent" | "customer") {
  const configured =
    portal === "agent"
      ? process.env.TASKDESK_AGENT_URL || "http://localhost:5173"
      : process.env.TASKDESK_PORTAL_URL || "http://localhost:5174";
  return new URL(configured).origin;
}

export type ParsedOidcFlow = {
  connectionId: string;
  portal: "agent" | "customer";
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  organisationId: string | null;
  invitationId?: string;
  purpose: "login" | "account_link";
  accountLink?: AccountLinkOidcContext;
};

export function parseOidcFlow(value: string): ParsedOidcFlow | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return null;
    const flow = parsed as Record<string, unknown>;
    if (
      typeof flow.connectionId !== "string" ||
      (flow.portal !== "agent" && flow.portal !== "customer") ||
      typeof flow.nonce !== "string" ||
      typeof flow.codeVerifier !== "string" ||
      typeof flow.redirectUri !== "string" ||
      !(
        typeof flow.organisationId === "string" || flow.organisationId === null
      ) ||
      (flow.invitationId !== undefined &&
        (typeof flow.invitationId !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}$/u.test(flow.invitationId)))
    )
      return null;
    // Old unexpired rows predate the discriminator and remain ordinary login state. Every
    // newly created row is explicitly tagged; malformed link state never falls back to login.
    const purpose = flow.purpose ?? "login";
    if (purpose === "login") {
      if (flow.accountLink !== undefined) return null;
      return {
        connectionId: flow.connectionId,
        portal: flow.portal,
        nonce: flow.nonce,
        codeVerifier: flow.codeVerifier,
        redirectUri: flow.redirectUri,
        organisationId: flow.organisationId,
        ...(typeof flow.invitationId === "string"
          ? { invitationId: flow.invitationId }
          : {}),
        purpose,
      };
    }
    if (purpose !== "account_link") return null;
    const link = accountLinkOidcContextSchema.safeParse(flow.accountLink);
    if (
      !link.success ||
      link.data.purpose !== "account_link" ||
      flow.connectionId === link.data.sourceConnectionId
    )
      return null;
    return {
      connectionId: flow.connectionId,
      portal: flow.portal,
      nonce: flow.nonce,
      codeVerifier: flow.codeVerifier,
      redirectUri: flow.redirectUri,
      organisationId: flow.organisationId,
      purpose,
      accountLink: link.data,
    };
  } catch {
    // Stored flow values are untrusted; treat malformed rows as invalid.
  }
  return null;
}

async function safeFailure(
  ctx: { redirect(url: string): unknown },
  portal: "agent" | "customer" = "agent",
  audit?: {
    connectionId?: string;
    kind: OidcFailureKind;
    reason: OidcFailureReason;
  },
): Promise<never> {
  if (audit)
    await recordOidcFailure(audit.connectionId, audit.kind, audit.reason);
  safeFailureContexts.add(ctx);
  throw ctx.redirect(
    portal === "customer"
      ? "/sign-in?identity_error=sign_in_failed"
      : "/auth/sign-in?identity_error=sign_in_failed",
  );
}

type OidcFailureKind = "auth.failed" | "request.denied";
type OidcFailureReason =
  | "callback_invalid"
  | "state_invalid"
  | "connection_unavailable"
  | "configuration_invalid"
  | "provider_failure"
  | "token_invalid"
  | "identity_denied";

const safeFailureContexts = new WeakSet<object>();

/** Bounded IP-24 failure record; never persists request, state, claims, or provider text. */
async function recordOidcFailure(
  connectionId: string | undefined,
  kind: OidcFailureKind,
  reason: OidcFailureReason,
) {
  try {
    const [connection] = connectionId
      ? await db
          .select({ id: schema.identityConnectionTable.id })
          .from(schema.identityConnectionTable)
          .where(eq(schema.identityConnectionTable.id, connectionId))
          .limit(1)
      : [];
    await db.insert(schema.provisioningEventTable).values({
      // Callback state/path values are untrusted until the server-side OIDC flow is
      // consumed and matched. A missing/unresolved connection stays instance-only.
      identityConnectionId: connection?.id ?? null,
      kind,
      outcome: kind === "auth.failed" ? "failed" : "denied",
      detail: { reason },
      actorType: "oidc",
    });
  } catch {
    logTaskDesk({
      module: "auth",
      message: "auth.failure",
      level: "error",
      result: "degraded",
    });
  }
}

const OIDC_SESSION_SOURCE_PREFIX = "oidc-session-source:";
export const OIDC_PENDING_SESSION_COOKIE = "taskdesk_oidc_pending_session";

export type OidcAuthorizationStart = {
  authorizationUrl: string;
  state: string;
  secure: boolean;
};

export type OidcStartConnection = Pick<
  typeof schema.identityConnectionTable.$inferSelect,
  | "id"
  | "organisationId"
  | "portalScope"
  | "enabled"
  | "tenantId"
  | "defaultWorkspaceId"
  | "issuer"
  | "clientId"
  | "redirectUri"
  | "scopes"
  | "claimMapping"
  | "jitPolicy"
>;

/** Local (no network) checks the start routes apply; the sign-in list reuses them. */
export function isOidcStartConfigurationValid(
  connection: OidcStartConnection,
  portal: "agent" | "customer",
) {
  const jit = parseIdentityJitPolicy(connection.jitPolicy);
  return (
    connection.portalScope === portal &&
    connection.enabled &&
    !!connection.tenantId &&
    !(portal === "customer" && !connection.organisationId) &&
    jit.ok &&
    !(
      portal === "agent" &&
      jit.value.enabled &&
      !connection.defaultWorkspaceId
    ) &&
    parseIdentityClaimMapping(connection.claimMapping).ok &&
    connection.redirectUri ===
      `${originForPortal(portal)}/api/auth/identity/${connection.id}/callback`
  );
}

/** Shared, server-side OIDC initiation for both legacy by-id and fixed home-realm routes. */
export async function createOidcAuthorizationStart(input: {
  connection: OidcStartConnection;
  portal: "agent" | "customer";
  invitationId?: string;
  accountLink?: AccountLinkOidcContext;
  revalidate?: () => Promise<boolean>;
}): Promise<OidcAuthorizationStart | null> {
  const { connection, portal } = input;
  if (!isOidcStartConfigurationValid(connection, portal)) {
    await recordOidcFailure(
      connection.id,
      "request.denied",
      "configuration_invalid",
    );
    return null;
  }

  const origin = originForPortal(portal);
  const callback = `${origin}/api/auth/identity/${connection.id}/callback`;
  // The tenant id is guaranteed by the validity check above.
  const tenantId = connection.tenantId as string;
  let discovery: Awaited<ReturnType<typeof loadEntraDiscovery>>;
  try {
    discovery = await loadEntraDiscovery(tenantId);
  } catch {
    logTaskDesk({
      module: "auth",
      message: "auth.failure",
      level: "warn",
      result: "failed",
    });
    await recordOidcFailure(connection.id, "auth.failed", "provider_failure");
    return null;
  }
  if (discovery.issuer !== connection.issuer) {
    await recordOidcFailure(
      connection.id,
      "request.denied",
      "configuration_invalid",
    );
    return null;
  }
  if (input.revalidate && !(await input.revalidate())) {
    await recordOidcFailure(
      connection.id,
      "request.denied",
      "connection_unavailable",
    );
    return null;
  }

  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256")
    .update(verifier, "utf8")
    .digest("base64url");
  const secure = origin.startsWith("https://");
  const expiresAt = new Date(Date.now() + FLOW_TTL_MS);
  await db.insert(schema.verificationTable).values({
    identifier: `oidc-state:${digest(state)}`,
    value: JSON.stringify({
      connectionId: connection.id,
      portal,
      nonce,
      codeVerifier: verifier,
      redirectUri: callback,
      organisationId: connection.organisationId ?? null,
      purpose: input.accountLink ? "account_link" : "login",
      ...(input.invitationId ? { invitationId: input.invitationId } : {}),
      ...(input.accountLink ? { accountLink: input.accountLink } : {}),
    }),
    expiresAt,
  });

  const authorize = new URL(discovery.authorizationEndpoint);
  authorize.search = new URLSearchParams({
    client_id: connection.clientId,
    response_type: "code",
    response_mode: "query",
    redirect_uri: callback,
    scope: [
      ...new Set(["openid", "profile", "email", ...connection.scopes]),
    ].join(" "),
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return { authorizationUrl: authorize.toString(), state, secure };
}

export function oidcStateCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    secure,
    sameSite: "Lax" as const,
    path: secure ? "/" : "/api/auth",
    maxAge: FLOW_TTL_MS / 1000,
  };
}

/**
 * Bind a just-created Better Auth session to the validated connection before its
 * cookie is emitted. The parent lock serializes this tag with connection disable;
 * the caller deletes the unexposed session when the source is no longer enabled.
 */
export async function bindOidcSessionProvenance(input: {
  sessionId: string;
  userId: string;
  connectionId: string;
  portal: "agent" | "customer";
}) {
  return db.transaction(async (tx) => {
    const [connection] = await lockOidcConnection(tx, input.connectionId);
    if (!connection?.enabled || connection.portalScope !== input.portal)
      return false;

    const [identity] = await lockOidcExternalIdentity(
      tx,
      input.connectionId,
      input.userId,
    );
    if (!identity) return false;

    const [session] = await tx
      .update(schema.sessionTable)
      .set({ identityConnectionId: input.connectionId })
      .where(
        and(
          eq(schema.sessionTable.id, input.sessionId),
          eq(schema.sessionTable.userId, input.userId),
          eq(schema.sessionTable.portal, input.portal),
          gt(schema.sessionTable.expiresAt, dbNowUtc()),
          isNull(schema.sessionTable.identityConnectionId),
        ),
      )
      .returning({ id: schema.sessionTable.id });
    return Boolean(session);
  });
}

/**
 * OIDC login can first produce a Better Auth `two_factor` challenge. Carry its
 * connection source in a short-lived verification row keyed by the signed
 * challenge identifier, then bind only the matching session after the native
 * factor endpoint succeeds. A missing marker is an ordinary local 2FA session.
 */
export async function bindTwoFactorOidcSession(
  input: {
    challengeId: string | null;
    sourceMarker: string | null;
    sessionId: string;
    userId: string;
    portal: "agent" | "customer";
  },
  transaction?: DbTransaction,
): Promise<"not_oidc" | "bound" | "invalid"> {
  if (!input.challengeId) return input.sourceMarker ? "invalid" : "not_oidc";
  if (input.sourceMarker && input.sourceMarker !== input.challengeId)
    return "invalid";
  const identifier = `${OIDC_SESSION_SOURCE_PREFIX}${digest(input.challengeId)}`;
  const bind = async (tx: DbTransaction) => {
    const [row] = await lockOidcVerification(tx, identifier);
    if (!row) return input.sourceMarker ? "invalid" : "not_oidc";
    await tx
      .delete(schema.verificationTable)
      .where(eq(schema.verificationTable.id, row.id));
    if (row.expiresAt <= new Date()) return "invalid";
    let source: unknown;
    try {
      source = JSON.parse(row.value) as unknown;
    } catch {
      return "invalid";
    }
    if (
      typeof source !== "object" ||
      source === null ||
      Array.isArray(source) ||
      !("connectionId" in source) ||
      typeof source.connectionId !== "string" ||
      !("portal" in source) ||
      source.portal !== input.portal ||
      !("userId" in source) ||
      source.userId !== input.userId
    )
      return "invalid";
    const [connection] = await lockOidcConnection(tx, source.connectionId);
    if (!connection?.enabled || connection.portalScope !== input.portal)
      return "invalid";
    const [identity] = await lockOidcExternalIdentity(
      tx,
      source.connectionId,
      input.userId,
    );
    if (!identity) return "invalid";
    const [session] = await tx
      .update(schema.sessionTable)
      .set({ identityConnectionId: source.connectionId })
      .where(
        and(
          eq(schema.sessionTable.id, input.sessionId),
          eq(schema.sessionTable.userId, input.userId),
          eq(schema.sessionTable.portal, input.portal),
          gt(schema.sessionTable.expiresAt, dbNowUtc()),
          isNull(schema.sessionTable.identityConnectionId),
        ),
      )
      .returning({ id: schema.sessionTable.id });
    return session ? "bound" : "invalid";
  };
  return transaction ? bind(transaction) : db.transaction(bind);
}

export function identityOidcPlugin(
  portal: "agent" | "customer",
): BetterAuthPlugin {
  const start = createAuthEndpoint(
    "/identity/:connectionId/start",
    {
      method: "GET",
      query: z.object({
        returnTo: z.string().max(2048).optional(),
        invitationId: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,128}$/u)
          .optional(),
      }),
    },
    async (ctx: GenericEndpointContext) => {
      const connectionId = ctx.params?.connectionId;
      if (!connectionId || portal === "customer")
        return safeFailure(ctx, portal, {
          ...(connectionId ? { connectionId } : {}),
          kind: "request.denied",
          reason: "connection_unavailable",
        });
      const [connection] = await getOidcConnectionForStart(connectionId);
      if (!connection || connection.portalScope !== portal)
        return safeFailure(ctx, portal, {
          connectionId,
          kind: "request.denied",
          reason: "connection_unavailable",
        });
      const start = await createOidcAuthorizationStart({
        connection,
        portal,
        ...(ctx.query.invitationId
          ? { invitationId: ctx.query.invitationId }
          : {}),
      });
      if (!start) return safeFailure(ctx, portal);
      ctx.setCookie(
        oidcStateCookieName(start.secure),
        start.state,
        oidcStateCookieOptions(start.secure),
      );
      return ctx.redirect(start.authorizationUrl);
    },
  );

  const callback = createAuthEndpoint(
    "/identity/:connectionId/callback",
    {
      method: "GET",
      query: z.object({
        code: z.string().min(1).max(4096).optional(),
        state: z.string().min(1).max(128).optional(),
        error: z.string().max(128).optional(),
      }),
    },
    async (ctx: GenericEndpointContext) => {
      const connectionId = ctx.params?.connectionId;
      if (!connectionId)
        return safeFailure(ctx, portal, {
          kind: "auth.failed",
          reason: "callback_invalid",
        });
      const state = ctx.query.state;
      if (isOidcStepUpState(state) && portal === "agent") {
        const origin = originForPortal(portal);
        const secure = origin.startsWith("https://");
        const cookieName = oidcStepUpStateCookieName(secure);
        const cookieState = ctx.getCookie(cookieName);
        ctx.setCookie(cookieName, "", {
          httpOnly: true,
          secure,
          sameSite: "Lax",
          path: secure ? "/" : "/api/auth",
          maxAge: 0,
        });
        // The external identity callback does not run the session middleware that populates
        // `ctx.context.session`; resolve the existing browser session from its request cookies.
        const { authForHost } = await import("../auth");
        const requestHeaders = ctx.request?.headers;
        const callbackAuth = requestHeaders
          ? authForHost(requestHeaders.get("host"))
          : null;
        const current =
          callbackAuth && requestHeaders
            ? await callbackAuth.api.getSession({ headers: requestHeaders })
            : null;
        await completeOidcStepUpCallback({
          state,
          cookieState: cookieState ?? undefined,
          code: ctx.query.code,
          providerError: ctx.query.error,
          connectionId,
          sessionId: current?.session?.id ?? undefined,
          userId: current?.user?.id,
        });
        return new Response(
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Verification complete</title></head><body><p>Verification complete. You may close this window and return to TaskDesk.</p></body></html>',
          {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
            },
          },
        );
      }
      if (!state || ctx.query.error || !ctx.query.code)
        return safeFailure(ctx, portal, {
          kind: "auth.failed",
          reason: "callback_invalid",
        });
      const origin = originForPortal(portal);
      const secure = origin.startsWith("https://");
      const cookieName = oidcStateCookieName(secure);
      const cookieState = ctx.getCookie(cookieName);
      ctx.setCookie(cookieName, "", {
        httpOnly: true,
        secure,
        sameSite: "Lax",
        path: secure ? "/" : "/api/auth",
        maxAge: 0,
      });
      if (!cookieState || !equalSecret(cookieState, state))
        return safeFailure(ctx, portal, {
          kind: "auth.failed",
          reason: "state_invalid",
        });

      const identifier = `oidc-state:${digest(state)}`;
      const consumedState = await db.transaction(async (tx) => {
        const [row] = await lockOidcVerification(tx, identifier);
        if (!row || row.expiresAt <= new Date()) return null;
        await tx
          .delete(schema.verificationTable)
          .where(eq(schema.verificationTable.id, row.id));
        return { flow: parseOidcFlow(row.value), expiresAt: row.expiresAt };
      });
      const consumed = consumedState?.flow;
      if (
        !consumed ||
        consumed.connectionId !== connectionId ||
        consumed.portal !== portal ||
        consumed.redirectUri !==
          `${origin}/api/auth/identity/${connectionId}/callback` ||
        (portal === "customer" && !consumed.organisationId)
      )
        return safeFailure(ctx, portal, {
          kind: "auth.failed",
          reason: "state_invalid",
        });

      const [connection] = await getOidcConnectionForCallback(connectionId);
      if (
        !connection?.enabled ||
        connection.portalScope !== portal ||
        !connection.tenantId ||
        connection.redirectUri !== consumed.redirectUri ||
        connection.organisationId !== consumed.organisationId
      )
        return safeFailure(ctx, portal, {
          connectionId,
          kind: "request.denied",
          reason: "connection_unavailable",
        });
      const jitPolicy = parseIdentityJitPolicy(connection.jitPolicy);
      if (!jitPolicy.ok)
        return safeFailure(ctx, portal, {
          connectionId,
          kind: "request.denied",
          reason: "configuration_invalid",
        });
      const claimMapping = parseIdentityClaimMapping(connection.claimMapping);
      if (!claimMapping.ok)
        return safeFailure(ctx, portal, {
          connectionId,
          kind: "request.denied",
          reason: "configuration_invalid",
        });

      try {
        const secret = decryptIdentityClientSecret(
          connection.id,
          connection.clientSecret,
        );
        const discovery = await loadEntraDiscovery(connection.tenantId);
        if (discovery.issuer !== connection.issuer)
          return safeFailure(ctx, portal, {
            connectionId,
            kind: "request.denied",
            reason: "configuration_invalid",
          });
        const tokens = await exchangeEntraCode({
          tokenEndpoint: discovery.tokenEndpoint,
          clientId: connection.clientId,
          clientSecret: secret,
          code: ctx.query.code,
          codeVerifier: consumed.codeVerifier,
          redirectUri: consumed.redirectUri,
        });
        const jwks = await loadEntraJwks(discovery.jwksUri);
        const verified = validateEntraIdToken(tokens.idToken, jwks, {
          issuer: connection.issuer,
          tenantId: connection.tenantId,
          clientId: connection.clientId,
          nonce: consumed.nonce,
        });
        if (!verified.ok)
          return safeFailure(ctx, portal, {
            connectionId,
            kind: "auth.failed",
            reason: "token_invalid",
          });
        if (consumed.purpose === "account_link") {
          const link = consumed.accountLink;
          const subject = verified.claims.oid;
          const tenant = verified.claims.tid;
          const domainOwners = await listEnabledOidcDomainOwners();
          const normalized = normaliseEntraClaims(
            verified.claims as VerifiedEntraClaims,
            {
              identityConnectionId: connection.id,
              issuer: connection.issuer,
              tenantId: connection.tenantId,
            },
            domainOwners,
            {
              claimMapping: connection.claimMapping,
              jitPolicy: connection.jitPolicy,
              enforceAdmission: false,
            },
          );
          const admission = validateEntraAdmission(
            verified.claims as VerifiedEntraClaims,
            jitPolicy.value,
          );
          if (
            !link ||
            portal !== "agent" ||
            typeof subject !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
              subject,
            ) ||
            tenant !== connection.tenantId ||
            !normalized.ok ||
            !admission.ok
          )
            return safeFailure(ctx, portal, {
              connectionId,
              kind: "request.denied",
              reason: "identity_denied",
            });
          const requestHeaders = ctx.request?.headers;
          const { authForHost } = await import("../auth");
          const callbackAuth = requestHeaders
            ? authForHost(requestHeaders.get("host"))
            : null;
          const current =
            callbackAuth && requestHeaders
              ? await callbackAuth.api.getSession({ headers: requestHeaders })
              : null;
          if (
            !current?.session?.id ||
            !current.user?.id ||
            current.session.id !== link.sessionId ||
            current.user.id !== link.userId
          )
            return safeFailure(ctx, portal, {
              connectionId,
              kind: "request.denied",
              reason: "identity_denied",
            });
          const { storeAccountLinkCandidate } = await import("./account-link");
          const intentId = await storeAccountLinkCandidate({
            link,
            portal,
            organisationId: connection.organisationId,
            targetConnectionId: connection.id,
            issuer: connection.issuer,
            subject: normalized.identity.subject.oid,
            accountLabel: normalized.identity.address,
            displayName: normalized.identity.displayName ?? null,
            expiresAt: consumedState.expiresAt,
          });
          if (!intentId)
            return safeFailure(ctx, portal, {
              connectionId,
              kind: "request.denied",
              reason: "identity_denied",
            });
          return ctx.redirect(
            `${origin}/dashboard/settings/account/security?identityLinkIntent=${encodeURIComponent(intentId)}`,
          );
        }
        if (consumed.purpose !== "login" || consumed.accountLink)
          return safeFailure(ctx, portal, {
            connectionId,
            kind: "auth.failed",
            reason: "state_invalid",
          });
        let invitationContext: { invitationId: string; nonce: string } | null =
          null;
        if (portal === "customer" && consumed.invitationId) {
          invitationContext = readCustomerInvitationContinuationContext({
            headers: ctx.request?.headers,
            invitationId: consumed.invitationId,
          });
          if (
            verified.claims.email_verified !== true ||
            !invitationContext ||
            !(await validateCustomerInvitationContinuation({
              ...invitationContext,
              email: String(verified.claims.email ?? ""),
            }))
          )
            return safeFailure(ctx, portal, {
              connectionId,
              kind: "request.denied",
              reason: "identity_denied",
            });
        }
        const domainOwners = await listEnabledOidcDomainOwners();
        const normalized = normaliseEntraClaims(
          verified.claims as VerifiedEntraClaims,
          {
            identityConnectionId: connection.id,
            issuer: connection.issuer,
            tenantId: connection.tenantId,
          },
          domainOwners,
          {
            claimMapping: connection.claimMapping,
            jitPolicy: connection.jitPolicy,
            enforceAdmission: false,
          },
        );
        if (!normalized.ok)
          return safeFailure(ctx, portal, {
            connectionId,
            kind:
              normalized.reason === "domain_bound_elsewhere" ||
              normalized.reason === "ambiguous_domain_binding"
                ? "request.denied"
                : "auth.failed",
            reason:
              normalized.reason === "domain_bound_elsewhere" ||
              normalized.reason === "ambiguous_domain_binding"
                ? "identity_denied"
                : "token_invalid",
          });
        const signedIn = await signInAdmittedIdentity({
          ctx,
          portal,
          connection,
          identity: normalized.identity,
          claims: verified.claims as VerifiedEntraClaims,
          initiatedOrganisationId: consumed.organisationId,
          ...(invitationContext ? { invitationContext } : {}),
          ...(portal === "agent" && consumed.invitationId
            ? { staffInvitationId: consumed.invitationId }
            : {}),
        });
        if (signedIn.kind === "denied")
          return safeFailure(ctx, portal, {
            connectionId,
            kind: "request.denied",
            reason: "identity_denied",
          });
        if (signedIn.kind === "two_factor") {
          return ctx.redirect(
            portal === "agent" && consumed.invitationId
              ? `/auth/two-factor?redirect=${encodeURIComponent(`/invitation/accept/${encodeURIComponent(consumed.invitationId)}`)}`
              : "/auth/two-factor",
          );
        }
        await setSessionCookie(ctx, {
          session: signedIn.session,
          user: signedIn.user,
        });
        if (signedIn.invitationAccepted && consumed.invitationId) {
          ctx.setCookie(
            customerInvitationContinuationCookieName(consumed.invitationId),
            "",
            {
              httpOnly: true,
              secure,
              sameSite: "Lax",
              path: "/",
              maxAge: 0,
            },
          );
        }
        return ctx.redirect(
          portal === "agent"
            ? !signedIn.staffInvitationAccepted && consumed.invitationId
              ? `/invitation/accept/${encodeURIComponent(consumed.invitationId)}`
              : "/agent"
            : signedIn.invitationAccepted
              ? "/catalogue"
              : consumed.invitationId
                ? `/invite/${encodeURIComponent(consumed.invitationId)}`
                : "/",
        );
      } catch (error) {
        if (safeFailureContexts.has(ctx)) {
          safeFailureContexts.delete(ctx);
          throw error;
        }
        logTaskDesk({
          module: "auth",
          message: "auth.failure",
          level: "warn",
          result: "failed",
        });
        return safeFailure(ctx, portal, {
          connectionId,
          kind:
            error instanceof IdentityGrantClosureChangedError
              ? "request.denied"
              : "auth.failed",
          reason:
            error instanceof IdentityGrantClosureChangedError
              ? "connection_unavailable"
              : error instanceof APIError
                ? "identity_denied"
                : "provider_failure",
        });
      }
    },
  );

  return {
    id: "taskdesk-identity-oidc",
    endpoints: { identityStart: start, identityCallback: callback },
  };
}

async function requireInitializedOidcUserCreation(
  tx: DbTransaction,
): Promise<void> {
  // The OIDC path writes user rows directly, outside Better Auth's user-create
  // hook. A completion marker is monotonic, so checking it in this same
  // transaction immediately before insertion safely rejects both zero-user
  // bootstrap and the pending first administrator without a new lock.
  const [setting] = await getSetupCompletionMarker(tx);
  if (setting?.setupCompletedAt == null) {
    throw new APIError("UNAUTHORIZED", { message: "Identity sign-in failed" });
  }
}

async function signInAdmittedIdentity(input: {
  ctx: GenericEndpointContext;
  portal: "agent" | "customer";
  connection: typeof schema.identityConnectionTable.$inferSelect;
  identity: NormalisedEntraIdentity;
  claims: VerifiedEntraClaims;
  initiatedOrganisationId: string | null;
  invitationContext?: { invitationId: string; nonce: string };
  staffInvitationId?: string;
}) {
  const { ctx, portal, connection, identity, claims, initiatedOrganisationId } =
    input;
  const now = new Date();
  const subject = identity.subject.oid;
  const result = await retryIdentityGrantClosure(() =>
    db.transaction(async (tx) => {
      await lockPendingActionLifecycle(tx);
      const [observedConnection] = await getOidcConnectionSnapshot(
        tx,
        connection.id,
      );
      if (
        !observedConnection ||
        !observedConnection.enabled ||
        observedConnection.providerType !== "entra" ||
        observedConnection.portalScope !== portal ||
        observedConnection.issuer !== connection.issuer ||
        observedConnection.tenantId !== connection.tenantId ||
        observedConnection.clientId !== connection.clientId
      )
        throw new APIError("UNAUTHORIZED", {
          message: "Identity sign-in failed",
        });
      const [observedIdentity] = await findOidcIdentityForClosure(tx, {
        connectionId: connection.id,
        issuer: connection.issuer,
        subject,
      });
      const observedJit = parseIdentityJitPolicy(observedConnection.jitPolicy);
      if (!observedJit.ok)
        throw new APIError("UNAUTHORIZED", {
          message: "Identity sign-in failed",
        });
      // Acquire workspace membership/role advisory locks before lockScimGrantClosure takes any
      // workspace row locks, matching native invitation writers' lock order.
      const preLockStaffInvite =
        portal === "agent" && !observedIdentity && !observedJit.value.enabled;
      const lockedStaffWorkspaceIds = new Set<string>();
      if (preLockStaffInvite) {
        const preLockCandidates = await listPendingStaffInvitationsForEmail(
          tx,
          identity.address,
          now,
        );
        const workspaceIdsToLock = [
          ...new Set(preLockCandidates.map((inv) => inv.workspaceId)),
        ].sort();
        for (const workspaceId of workspaceIdsToLock) {
          await lockWorkspaceRoleAssignment(tx, workspaceId);
          lockedStaffWorkspaceIds.add(workspaceId);
        }
      }
      const projectionClosure = await lockScimGrantClosure(tx, {
        connectionId: connection.id,
        sourceKinds: ["jit_default", "oidc_group"],
        ...(observedIdentity
          ? {
              additionalIdentityIds: [observedIdentity.id],
              additionalPersonIds: [observedIdentity.personId],
            }
          : {}),
        proposedRoleId: observedJit.value.default_role_id ?? undefined,
        proposedScope: portal === "agent" ? "workspace" : "organisation",
        proposedScopeId:
          portal === "agent"
            ? (observedConnection.defaultWorkspaceId ?? undefined)
            : (observedConnection.organisationId ?? undefined),
        proposedOrganisationId: observedConnection.organisationId ?? undefined,
      });
      const pendingActionAccess =
        await captureWorkspaceDeletionAccessForWorkspaces(
          tx,
          projectionClosure
            .filter((key) => key.scope === "workspace")
            .map((key) => key.scopeId),
        );
      const [currentConnection] = await lockIdentityConnection(
        tx,
        connection.id,
      );
      if (
        !currentConnection ||
        !currentConnection.enabled ||
        currentConnection.providerType !== "entra" ||
        currentConnection.portalScope !== portal ||
        currentConnection.issuer !== connection.issuer ||
        currentConnection.tenantId !== connection.tenantId ||
        currentConnection.clientId !== connection.clientId ||
        currentConnection.configVersion !== observedConnection.configVersion ||
        currentConnection.organisationId !== initiatedOrganisationId ||
        (portal === "customer" && !initiatedOrganisationId)
      )
        throw new IdentityGrantClosureChangedError();
      const currentJit = parseIdentityJitPolicy(currentConnection.jitPolicy);
      if (!currentJit.ok)
        throw new APIError("UNAUTHORIZED", {
          message: "Identity sign-in failed",
        });
      const jitPolicy = currentJit.value;
      const [existing] = await getOidcIdentityForSignIn(tx, {
        connectionId: connection.id,
        issuer: connection.issuer,
        subject,
      });
      if (
        observedIdentity &&
        (!existing ||
          existing.id !== observedIdentity.id ||
          existing.personId !== observedIdentity.personId)
      )
        throw new IdentityGrantClosureChangedError();
      const admission = validateEntraAdmission(
        claims,
        currentConnection.jitPolicy,
      );
      if (!admission.ok) {
        if (
          admission.reason !== "missing_app_role" &&
          admission.reason !== "guest_account"
        )
          throw new APIError("UNAUTHORIZED", {
            message: "Identity sign-in failed",
          });
        const denialKeys: Array<{
          personId: string;
          scope: "workspace" | "organisation";
          scopeId: string;
        }> = [];
        if (existing) {
          const removed = await listAdmissionFailedOidcGrants(tx, {
            personId: existing.personId,
            externalIdentityId: existing.id,
            connectionId: connection.id,
          });
          for (const grant of removed) {
            await tx
              .update(schema.membershipGrantTable)
              .set({
                revokedAt: now,
                revocationReason: "admission_failed",
                updatedAt: now,
                membershipId: null,
              })
              .where(eq(schema.membershipGrantTable.id, grant.id));
            denialKeys.push({
              personId: existing.personId,
              scope: grant.scope as "workspace" | "organisation",
              scopeId: grant.scopeId,
            });
            await tx.insert(schema.provisioningEventTable).values({
              identityConnectionId: connection.id,
              externalIdentityId: existing.id,
              kind: "group.member_removed",
              outcome: "success",
              detail: {
                source: grant.sourceKind,
                reason: "admission_failed",
                scope: grant.scope,
                scopeId: grant.scopeId,
              },
              actorType: "oidc",
              createdAt: now,
            });
          }
        }
        await projectMembershipKeys(tx, denialKeys);
        const pendingActionAuditFailures =
          await invalidateWorkspaceDeletionAccessLosses(
            tx,
            pendingActionAccess,
          );
        await tx.insert(schema.provisioningEventTable).values({
          identityConnectionId: connection.id,
          ...(existing ? { externalIdentityId: existing.id } : {}),
          kind: "auth.failed",
          outcome: "failed",
          detail: { reason: "admission_failed" },
          actorType: "oidc",
          createdAt: now,
        });
        if (denialKeys.length && existing) {
          try {
            await tx.transaction(async (auditTx) =>
              appendAuditLog(auditTx, {
                action: "membership.changed",
                actorId: null,
                actorType: "system",
                organisationId: existing.organisationId,
                workspaceId: null,
                entityType: "membership",
                entityId: existing.personId,
                after: {
                  source: "oidc",
                  reason: "admission_failed",
                  grantChanges: denialKeys.length,
                  scopes: [
                    ...new Set(
                      denialKeys.map((key) => `${key.scope}:${key.scopeId}`),
                    ),
                  ],
                },
              }),
            );
          } catch {
            logTaskDesk({
              module: "auth",
              message: "auth.failure",
              level: "warn",
              result: "failed",
            });
          }
        }
        return {
          denied: true as const,
          userId: existing?.userId ?? existing?.personUserId ?? undefined,
          changed: denialKeys.length > 0,
          workspaceIds: [
            ...new Set(
              denialKeys
                .filter((key) => key.scope === "workspace")
                .map((key) => key.scopeId),
            ),
          ],
          pendingActionAuditFailures,
          invitationAccepted: false,
          staffInvitationAccepted: false,
          staffInvitationAuditFailed: false,
          acceptedDeliveries: [],
        };
      }
      if (!observedIdentity && existing)
        throw new IdentityGrantClosureChangedError();

      let personId = existing?.personId;
      let userId = existing?.userId ?? existing?.personUserId ?? null;
      let externalIdentityId = existing?.id;
      let invitationAccepted = false;
      let staffInvitationAccepted = false;
      let staffInvitationAuditFailed = false;
      let acceptedStaffWorkspaceIds: string[] = [];
      let acceptedDeliveries: string[] = [];
      const invitedCustomer =
        portal === "customer" && input.invitationContext !== undefined;
      if (
        portal === "agent" &&
        !userId &&
        !staffSelfRegistrationEnabled() &&
        existing?.provisionedVia !== "scim"
      ) {
        const invitation = await findPendingInvitation({
          email: identity.address,
          now,
          executor: tx,
        });
        if (!invitation)
          throw new APIError("UNAUTHORIZED", {
            message: "Identity sign-in failed",
          });
      }
      if (existing) {
        if (
          !existing.active ||
          !existing.personActive ||
          existing.side !== (portal === "agent" ? "staff" : "customer") ||
          (portal === "customer" &&
            existing.organisationId !== currentConnection.organisationId) ||
          (existing.userId &&
            existing.personUserId &&
            existing.userId !== existing.personUserId)
        )
          throw new APIError("UNAUTHORIZED", {
            message: "Identity sign-in failed",
          });
        if (!userId) {
          // Owner decision 2026-10-10 (IP-19/IP-30): an identity SCIM created on THIS
          // connection for exactly this subject is activated by its first login. The
          // match above is connection + issuer + subject only; an address never selects a
          // person here, and an address already owned by another user refuses.
          const [emailOwner] = await findOidcEmailOwner(tx, identity.address);
          if (emailOwner)
            throw new APIError("UNAUTHORIZED", {
              message: "Identity sign-in failed",
            });
          const linkedUser = {
            id: createId(),
            name: identity.displayName ?? identity.address,
            email: identity.address,
            emailVerified: invitedCustomer,
            createdAt: now,
            updatedAt: now,
          };
          await requireInitializedOidcUserCreation(tx);
          await tx.insert(schema.userTable).values(linkedUser);
          userId = linkedUser.id;
          await tx.insert(schema.accountTable).values({
            id: createId(),
            accountId: identityAccountId(connection.issuer, subject),
            providerId: `${IDENTITY_PROVIDER_PREFIX}${connection.id}`,
            userId,
            createdAt: now,
            updatedAt: now,
          });
          await tx
            .update(schema.personTable)
            .set({ userId, isPlaceholder: false, updatedAt: now })
            .where(eq(schema.personTable.id, existing.personId));
        }
      } else {
        const staffInviteCandidate = portal === "agent" && !jitPolicy.enabled;
        if (!jitPolicy.enabled && !invitedCustomer && !staffInviteCandidate)
          throw new APIError("UNAUTHORIZED", {
            message: "Identity sign-in failed",
          });
        const [emailOwner] = await findOidcEmailOwner(tx, identity.address);
        if (emailOwner)
          throw new APIError("UNAUTHORIZED", {
            message: "Identity sign-in failed",
          });
        const validatedStaffInvitations: Array<{
          id: string;
          workspaceId: string;
          role: string;
          inviterId: string;
        }> = [];
        if (staffInviteCandidate) {
          if (!preLockStaffInvite) throw new IdentityGrantClosureChangedError();
          const locked = await listPendingStaffInvitationsForEmail(
            tx,
            identity.address,
            now,
          );
          if (
            locked.some((inv) => !lockedStaffWorkspaceIds.has(inv.workspaceId))
          )
            throw new IdentityGrantClosureChangedError();
          if (
            locked.length === 0 ||
            (input.staffInvitationId &&
              !locked.some((inv) => inv.id === input.staffInvitationId))
          )
            throw new APIError("UNAUTHORIZED", {
              message: "Identity sign-in failed",
            });
          const ordered = input.staffInvitationId
            ? [
                ...locked.filter((inv) => inv.id === input.staffInvitationId),
                ...locked.filter((inv) => inv.id !== input.staffInvitationId),
              ]
            : locked;
          const seenWorkspaces = new Set<string>();
          for (const inv of ordered) {
            if (seenWorkspaces.has(inv.workspaceId)) continue;
            const role = inv.role;
            if (!role || roleGrantsOwner(role)) continue;
            const roleRow = await findWorkspaceRoleId(
              tx,
              inv.workspaceId,
              role,
            );
            if (!roleRow) continue;
            try {
              await assertMayAssignRole(tx, {
                workspaceId: inv.workspaceId,
                actorUserId: inv.inviterId,
                targetRoleKey: role,
              });
            } catch (error) {
              if (
                error instanceof RoleRankError ||
                error instanceof InsufficientPermissionToGrantError
              )
                continue;
              throw error;
            }
            seenWorkspaces.add(inv.workspaceId);
            validatedStaffInvitations.push({
              id: inv.id,
              workspaceId: inv.workspaceId,
              role,
              inviterId: inv.inviterId,
            });
          }
          if (
            validatedStaffInvitations.length === 0 ||
            (input.staffInvitationId &&
              !validatedStaffInvitations.some(
                (inv) => inv.id === input.staffInvitationId,
              ))
          )
            throw new APIError("UNAUTHORIZED", {
              message: "Identity sign-in failed",
            });
        } else if (!invitedCustomer) {
          const [role] = await lockOidcDefaultRole(
            tx,
            jitPolicy.default_role_id ?? "",
          );
          const roleScope = portal === "agent" ? "workspace" : "organisation";
          if (
            !role ||
            role.scope !== roleScope ||
            role.rank < 0 ||
            (portal === "agent" &&
              (currentConnection.maxRoleRank === null ||
                role.rank > currentConnection.maxRoleRank ||
                !currentConnection.defaultWorkspaceId ||
                role.workspaceId !== currentConnection.defaultWorkspaceId ||
                role.key === "admin" ||
                role.key === "owner" ||
                !Array.isArray(role.capabilities))) ||
            (portal === "customer" &&
              (role.key !== "customer" || role.workspaceId !== null))
          )
            throw new APIError("UNAUTHORIZED", {
              message: "Identity sign-in failed",
            });
        }
        const internal =
          portal === "agent" && !invitedCustomer
            ? await ensureInternalOrganisation(tx)
            : null;
        const organisationId =
          portal === "agent" ? internal?.id : currentConnection.organisationId;
        if (!organisationId)
          throw new APIError("UNAUTHORIZED", {
            message: "Identity sign-in failed",
          });
        if (!invitedCustomer && !staffInviteCandidate) {
          const roleScope = portal === "agent" ? "workspace" : "organisation";
          const scopeId =
            roleScope === "workspace"
              ? currentConnection.defaultWorkspaceId
              : organisationId;
          if (!scopeId)
            throw new APIError("UNAUTHORIZED", {
              message: "Identity sign-in failed",
            });
          const [role] = await lockOidcDefaultRole(
            tx,
            jitPolicy.default_role_id ?? "",
          );
          if (
            !role ||
            !(await validateOidcMappingRole(tx, {
              providerType: currentConnection.providerType,
              portalScope: portal,
              // The agent branch of the shared validator requires a null organisation: the
              // internal organisation is implied by the workspace and is checked there.
              organisationId: portal === "agent" ? null : organisationId,
              maxRoleRank: currentConnection.maxRoleRank,
              scope: roleScope,
              scopeId,
              roleId: role.id,
            }))
          )
            throw new APIError("UNAUTHORIZED", {
              message: "Identity sign-in failed",
            });
          if (roleScope === "workspace") {
            const [target] = await lockOidcDefaultWorkspace(tx, scopeId);
            if (!target)
              throw new APIError("UNAUTHORIZED", {
                message: "Identity sign-in failed",
              });
          }
        }
        const user = {
          id: createId(),
          name: identity.displayName ?? identity.address,
          email: identity.address,
          emailVerified: invitedCustomer,
          createdAt: now,
          updatedAt: now,
        };
        await requireInitializedOidcUserCreation(tx);
        await tx.insert(schema.userTable).values(user);
        userId = user.id;
        if (invitedCustomer && input.invitationContext) {
          const acceptance =
            await acceptCustomerInvitationContinuationInTransaction(tx, {
              userId,
              ...input.invitationContext,
              expectedOrganisationId: organisationId,
            });
          personId = acceptance.accepted.personId;
          acceptedDeliveries = acceptance.acceptedDeliveries;
          invitationAccepted = true;
        } else {
          personId = createId();
          await tx.insert(schema.personTable).values({
            id: personId,
            userId,
            organisationId,
            side: portal === "agent" ? "staff" : "customer",
            displayName: identity.displayName ?? null,
            active: true,
            isPlaceholder: false,
            createdAt: now,
            updatedAt: now,
          });
        }
        externalIdentityId = createId();
        await tx.insert(schema.accountTable).values({
          id: createId(),
          accountId: identityAccountId(connection.issuer, subject),
          providerId: `${IDENTITY_PROVIDER_PREFIX}${connection.id}`,
          userId,
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(schema.externalIdentityTable).values({
          id: externalIdentityId,
          identityConnectionId: connection.id,
          personId,
          userId,
          issuer: connection.issuer,
          subject,
          userNameSnapshot: identity.address,
          emailSnapshot: identity.address,
          active: true,
          provisionedVia: staffInviteCandidate ? "invite" : "jit",
          firstSeenAt: now,
          lastLoginAt: now,
        });
        if (staffInviteCandidate) {
          for (const inv of validatedStaffInvitations) {
            const marked = await markStaffInvitationAcceptedByEmail(
              tx,
              inv.id,
              identity.address,
              { role: inv.role, inviterId: inv.inviterId },
              now,
            );
            if (!marked)
              throw new APIError("UNAUTHORIZED", {
                message: "Identity sign-in failed",
              });
            await insertWorkspaceMember(tx, {
              workspaceId: inv.workspaceId,
              userId,
              role: inv.role,
              joinedAt: now,
            });
            const reachSync = await syncWorkspaceAdminReach(
              tx,
              inv.workspaceId,
              userId,
              { auditSavepoint: true },
            );
            if (reachSync.auditFailed) {
              staffInvitationAuditFailed = true;
            }
          }
          for (const inv of validatedStaffInvitations) {
            if (
              await appendAuditSavepoint(tx, {
                action: "invitation.redeemed",
                actorId: userId,
                actorType: "person",
                organisationId,
                workspaceId: inv.workspaceId,
                entityType: "invitation",
                entityId: inv.id,
                after: { role: inv.role, via: "oidc" },
              })
            ) {
              staffInvitationAuditFailed = true;
            }
          }
          staffInvitationAccepted = true;
          acceptedStaffWorkspaceIds = validatedStaffInvitations.map(
            (inv) => inv.workspaceId,
          );
        }
        await tx.insert(schema.provisioningEventTable).values({
          identityConnectionId: connection.id,
          externalIdentityId,
          kind: "user.created",
          outcome: "success",
          detail: {
            source: invitationAccepted
              ? "customer_invitation"
              : staffInvitationAccepted
                ? "staff_invitation"
                : "jit",
            portal,
          },
          actorType: "oidc",
          createdAt: now,
        });
        await enqueueOutboxEvent(tx, {
          id: `evt_${createId()}`,
          kind: "identity.provisioned",
          occurredAt: now.toISOString(),
          actor: { type: "system", id: null, name: "TaskDesk OIDC" },
          scope: eventScope({
            workspaceId:
              currentConnection.portalScope === "agent"
                ? currentConnection.defaultWorkspaceId
                : null,
            organisationId: null,
            projectId: null,
          }),
          payload: {
            identityConnectionId: connection.id,
            personId,
            via: staffInvitationAccepted ? "invite" : "jit",
            organisationId,
          },
          causationId: null,
          depth: 0,
          originAutomationId: null,
        });
      }
      if (invitedCustomer && input.invitationContext && !invitationAccepted) {
        // A verified provider claim is sufficient to mark the matching stored address verified;
        // the shared acceptance transaction still checks the exact user email and organization.
        await tx
          .update(schema.userTable)
          .set({ emailVerified: true, updatedAt: now })
          .where(
            and(
              eq(schema.userTable.id, userId as string),
              eq(schema.userTable.email, identity.address),
            ),
          );
        const acceptance =
          await acceptCustomerInvitationContinuationInTransaction(tx, {
            userId: userId as string,
            ...input.invitationContext,
            expectedOrganisationId:
              currentConnection.organisationId ?? undefined,
          });
        personId = acceptance.accepted.personId;
        acceptedDeliveries = acceptance.acceptedDeliveries;
        invitationAccepted = true;
      }
      if (!personId || !userId || !externalIdentityId)
        throw new APIError("UNAUTHORIZED", {
          message: "Identity sign-in failed",
        });
      const [person] = await lockOidcPerson(tx, personId);
      if (!person)
        throw new APIError("UNAUTHORIZED", {
          message: "Identity sign-in failed",
        });
      if (!person.userId)
        await tx
          .update(schema.personTable)
          .set({ userId, updatedAt: now })
          .where(eq(schema.personTable.id, personId));
      await tx
        .update(schema.externalIdentityTable)
        .set({ userId, lastLoginAt: now })
        .where(eq(schema.externalIdentityTable.id, externalIdentityId));
      if (identity.displayName)
        await tx
          .update(schema.personTable)
          .set({ displayName: identity.displayName, updatedAt: now })
          .where(eq(schema.personTable.id, personId));
      const [currentPerson] = await getOidcPersonForSignIn(tx, personId);
      if (
        !currentPerson ||
        !currentPerson.active ||
        currentPerson.side !== (portal === "agent" ? "staff" : "customer") ||
        (portal === "customer" &&
          currentPerson.organisationId !== currentConnection.organisationId)
      )
        throw new APIError("UNAUTHORIZED", {
          message: "Identity sign-in failed",
        });

      const roleScope = portal === "agent" ? "workspace" : "organisation";
      const roleScopeId =
        portal === "agent"
          ? currentConnection.defaultWorkspaceId
          : currentConnection.organisationId;
      const projectionKeys: Array<{
        personId: string;
        scope: "workspace" | "organisation";
        scopeId: string;
      }> = [];
      const activeSources = await listActiveOidcGrantsForSignIn(tx, {
        personId,
        connectionId: connection.id,
        externalIdentityId,
      });

      const mappings =
        invitationAccepted || staffInvitationAccepted
          ? []
          : await listOidcMappingsForReconciliation(tx, connection.id);
      const validMappings = [] as typeof mappings;
      const eligibleMappings = [] as typeof mappings;
      const groupIds = new Set(
        identity.groupObjectIds.kind === "complete"
          ? identity.groupObjectIds.objectIds
          : [],
      );
      for (const mapping of mappings) {
        if (
          !mapping.enabled ||
          !canonicalEntraGroupObjectId(mapping.externalGroupId) ||
          (mapping.scope !== "workspace" && mapping.scope !== "organisation")
        )
          continue;
        const valid = await validateOidcMappingRole(tx, {
          providerType: currentConnection.providerType,
          portalScope: currentConnection.portalScope,
          organisationId: currentConnection.organisationId,
          maxRoleRank: currentConnection.maxRoleRank,
          scope: mapping.scope,
          scopeId: mapping.scopeId,
          roleId: mapping.roleId,
        });
        if (!valid) continue;
        eligibleMappings.push(mapping);
        const mappingGroupId = canonicalEntraGroupObjectId(
          mapping.externalGroupId,
        );
        if (mappingGroupId && groupIds.has(mappingGroupId))
          validMappings.push(mapping);
      }
      const allowedMappingIds = new Set(
        validMappings.map((mapping) => mapping.id),
      );
      const eligibleMappingIds = new Set(
        eligibleMappings.map((mapping) => mapping.id),
      );
      const wantedJit =
        !invitationAccepted &&
        !staffInvitationAccepted &&
        currentJit.value.enabled &&
        Boolean(roleScopeId);
      const [jitRole] = wantedJit
        ? await lockOidcDefaultRole(tx, currentJit.value.default_role_id ?? "")
        : [];
      const validJit = Boolean(
        jitRole &&
          roleScopeId &&
          (await validateOidcMappingRole(tx, {
            providerType: currentConnection.providerType,
            portalScope: currentConnection.portalScope,
            organisationId: currentConnection.organisationId,
            maxRoleRank: currentConnection.maxRoleRank,
            scope: roleScope,
            scopeId: roleScopeId,
            roleId: jitRole.id,
          })),
      );
      const keptMappingIds = new Set<string>();
      let keptJit = false;
      const retirementReasons: Partial<
        Record<OidcGrantRetirementReason, number>
      > = {};
      for (const grant of activeSources) {
        const matchedMapping = grant.oidcGroupMappingId
          ? validMappings.find(
              (mapping) => mapping.id === grant.oidcGroupMappingId,
            )
          : undefined;
        const keep =
          grant.sourceKind === "jit_default"
            ? validJit &&
              !keptJit &&
              jitRole?.id === grant.roleId &&
              grant.scope === roleScope &&
              grant.scopeId === roleScopeId
            : Boolean(
                matchedMapping &&
                  matchedMapping.roleId === grant.roleId &&
                  matchedMapping.scope === grant.scope &&
                  matchedMapping.scopeId === grant.scopeId &&
                  allowedMappingIds.has(matchedMapping.id) &&
                  !keptMappingIds.has(matchedMapping.id),
              );
        if (keep) {
          await tx
            .update(schema.membershipGrantTable)
            .set({
              updatedAt: now,
              lastConfirmedAt: now,
            })
            .where(eq(schema.membershipGrantTable.id, grant.id));
          if (grant.sourceKind === "jit_default") keptJit = true;
          else if (grant.oidcGroupMappingId)
            keptMappingIds.add(grant.oidcGroupMappingId);
          continue;
        }
        const retirementReason =
          grant.sourceKind === "jit_default"
            ? "mapping_changed"
            : classifyOidcGrantRetirementReason({
                evidence: identity.groupObjectIds,
                grant,
                mapping: mappings.find(
                  (candidate) => candidate.id === grant.oidcGroupMappingId,
                ),
                eligibleMappingIds,
              });
        retirementReasons[retirementReason] =
          (retirementReasons[retirementReason] ?? 0) + 1;
        await tx
          .update(schema.membershipGrantTable)
          .set({
            revokedAt: now,
            revocationReason: retirementReason,
            updatedAt: now,
            membershipId: null,
          })
          .where(eq(schema.membershipGrantTable.id, grant.id));
        projectionKeys.push({
          personId,
          scope: grant.scope as "workspace" | "organisation",
          scopeId: grant.scopeId,
        });
        await tx.insert(schema.provisioningEventTable).values({
          identityConnectionId: connection.id,
          externalIdentityId,
          kind: "group.member_removed",
          outcome: "success",
          detail: {
            source: grant.sourceKind,
            reason: retirementReason,
            scope: grant.scope,
            scopeId: grant.scopeId,
          },
          actorType: "oidc",
          createdAt: now,
        });
      }
      if (validJit && !keptJit && jitRole && roleScopeId) {
        await tx.insert(schema.membershipGrantTable).values({
          personId,
          scope: roleScope,
          scopeId: roleScopeId,
          roleId: jitRole.id,
          sourceKind: "jit_default",
          externalIdentityId,
          identityConnectionId: connection.id,
          seesAll: false,
          createdAt: now,
          updatedAt: now,
          lastConfirmedAt: now,
        });
        projectionKeys.push({
          personId,
          scope: roleScope,
          scopeId: roleScopeId,
        });
        await tx.insert(schema.provisioningEventTable).values({
          identityConnectionId: connection.id,
          externalIdentityId,
          kind: "group.member_added",
          outcome: "success",
          detail: {
            source: "jit_default",
            scope: roleScope,
            scopeId: roleScopeId,
          },
          actorType: "oidc",
          createdAt: now,
        });
      }
      for (const mapping of validMappings) {
        if (keptMappingIds.has(mapping.id)) continue;
        await tx.insert(schema.membershipGrantTable).values({
          personId,
          scope: mapping.scope,
          scopeId: mapping.scopeId,
          roleId: mapping.roleId,
          sourceKind: "oidc_group",
          externalIdentityId,
          identityConnectionId: connection.id,
          oidcGroupMappingId: mapping.id,
          seesAll: false,
          createdAt: now,
          updatedAt: now,
          lastConfirmedAt: now,
        });
        projectionKeys.push({
          personId,
          scope: mapping.scope as "workspace" | "organisation",
          scopeId: mapping.scopeId,
        });
        await tx.insert(schema.provisioningEventTable).values({
          identityConnectionId: connection.id,
          externalIdentityId,
          kind: "group.member_added",
          outcome: "success",
          detail: {
            source: "oidc_group",
            mappingId: mapping.id,
            scope: mapping.scope,
            scopeId: mapping.scopeId,
          },
          actorType: "oidc",
          createdAt: now,
        });
      }
      await projectMembershipKeys(tx, projectionKeys);
      const pendingActionAuditFailures =
        await invalidateWorkspaceDeletionAccessLosses(tx, pendingActionAccess);
      if (projectionKeys.length) {
        try {
          await tx.transaction(async (auditTx) =>
            appendAuditLog(auditTx, {
              action: "membership.changed",
              actorId: null,
              actorType: "system",
              organisationId: currentPerson.organisationId,
              workspaceId: null,
              entityType: "membership",
              entityId: personId,
              after: {
                source: "oidc",
                grantChanges: projectionKeys.length,
                revocationReasons: retirementReasons,
                scopes: [
                  ...new Set(
                    projectionKeys.map((key) => `${key.scope}:${key.scopeId}`),
                  ),
                ],
              },
            }),
          );
        } catch {
          logTaskDesk({
            module: "auth",
            message: "auth.failure",
            level: "warn",
            result: "failed",
          });
        }
      }
      return {
        denied:
          !invitationAccepted &&
          currentConnection.portalScope === "customer" &&
          currentJit.value.enabled &&
          !validJit,
        userId,
        changed: projectionKeys.length > 0 || staffInvitationAccepted,
        workspaceIds: [
          ...new Set([
            ...projectionKeys
              .filter((key) => key.scope === "workspace")
              .map((key) => key.scopeId),
            ...acceptedStaffWorkspaceIds,
          ]),
        ],
        pendingActionAuditFailures,
        invitationAccepted,
        staffInvitationAccepted,
        staffInvitationAuditFailed,
        acceptedDeliveries,
      };
    }),
  );
  if (result.acceptedDeliveries.length)
    finalizeCustomerInvitationAcceptance(result.acceptedDeliveries);
  await reportPendingActionAuditFailures(result.pendingActionAuditFailures);
  if (result.staffInvitationAuditFailed) {
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  }
  if (result.denied) {
    if (result.changed) {
      if (result.userId)
        await invalidateNativeAuthorization({ userId: result.userId });
      for (const workspaceId of result.workspaceIds)
        await invalidateNativeAuthorization({ workspaceId });
    }
    return { kind: "denied" as const };
  }
  if (result.changed) {
    await invalidateNativeAuthorization({ userId: result.userId });
    for (const workspaceId of result.workspaceIds)
      await invalidateNativeAuthorization({ workspaceId });
  }
  const user = await ctx.context.internalAdapter.findUserById(result.userId);
  if (!user)
    throw new APIError("UNAUTHORIZED", { message: "Identity sign-in failed" });
  const [factorState] = await getOidcUserFactorState(user.id);
  // The agent-only /auth/two-factor challenge never applies to a customer portal session
  // (customers are exempt from the local-factor policy, P3-R1-04).
  if (portal === "agent" && factorState?.enabled) {
    const maxAge = 600;
    const cookie = ctx.context.createAuthCookie("two_factor", { maxAge });
    const identifier = `2fa-${randomBytes(20).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + maxAge * 1000);
    await ctx.context.internalAdapter.createVerificationValue({
      identifier,
      value: user.id,
      expiresAt,
    });
    await ctx.context.internalAdapter.createVerificationValue({
      identifier: `2fa-attempts-${identifier}`,
      value: "0",
      expiresAt,
    });
    await ctx.context.internalAdapter.createVerificationValue({
      identifier: `${OIDC_SESSION_SOURCE_PREFIX}${digest(identifier)}`,
      value: JSON.stringify({
        connectionId: connection.id,
        portal,
        userId: user.id,
      }),
      expiresAt,
    });
    await ctx.setSignedCookie(
      cookie.name,
      identifier,
      ctx.context.secret,
      cookie.attributes,
    );
    const sourceCookie = ctx.context.createAuthCookie(
      OIDC_PENDING_SESSION_COOKIE,
      { maxAge },
    );
    await ctx.setSignedCookie(
      sourceCookie.name,
      identifier,
      ctx.context.secret,
      sourceCookie.attributes,
    );
    return { kind: "two_factor" as const };
  }
  const activeOrganizationId =
    portal === "agent"
      ? await getFirstActiveUserWorkspaceMembership(
          user.id,
          result.workspaceIds,
        )
      : null;
  const session = await ctx.context.internalAdapter.createSession(
    user.id,
    false,
    {
      portal,
      ...(activeOrganizationId ? { activeOrganizationId } : {}),
    },
  );
  if (
    !session ||
    !(await bindOidcSessionProvenance({
      sessionId: session.id,
      userId: user.id,
      connectionId: connection.id,
      portal,
    }))
  ) {
    if (session) await ctx.context.internalAdapter.deleteSession(session.token);
    return safeFailure(ctx, portal, {
      connectionId: connection.id,
      kind: "request.denied",
      reason: "connection_unavailable",
    });
  }
  return {
    kind: "session" as const,
    session,
    user,
    invitationAccepted: result.invitationAccepted,
    staffInvitationAccepted: result.staffInvitationAccepted,
  };
}
