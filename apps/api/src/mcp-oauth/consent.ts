import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { MCP_OAUTH_WRITE_CONSENT_OPERATION } from "../auth/step-up-ext";
import { runWithStepUp, stepUpTokenHeader } from "../auth/step-up-spend";
import db from "../database";
import { isSecurityConfirmationRequiredForWorkspaces } from "../feature-flag/enforce";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import { requireSessionOnly } from "../utils/require-session-only";
import { auditMcpOAuth, notifyAuditFailure, personActor } from "./audit";
import { bindRequestToUser, loadRequest } from "./authorize";
import { findClient } from "./client.repository";
import {
  assertGrantableCapabilities,
  issueAuthCode,
  OAuthFlowError,
  requiresWriteStepUp,
} from "./code";
import {
  allHeld,
  canonicalConsentCapabilities,
  capabilitiesHash,
  loadConsentIdentity,
  offeredCapabilities,
} from "./consent-binding";
import { mcpOAuthEnabledGuard } from "./enabled-guard";
import {
  consumeAuthorizationRequest,
  insertUsedStepUp,
} from "./grant.repository";

const STEP_UP_ROW_TTL_MS = 10 * 60_000;

/** The approve response carries a one-time code; it is never stored or replayed. */
async function refuseIdempotencyKey(c: Context, next: Next) {
  if (c.req.header("Idempotency-Key") !== undefined)
    throw new HTTPException(400, {
      message:
        "idempotency_key_not_accepted: this response carries a one-time authorization code",
    });
  await next();
}

async function noStore(c: Context, next: Next) {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
}

const idParam = z.object({ id: z.string().uuid() });

const consentSchema = z.object({
  clientId: z.string(),
  clientName: z.string(),
  redirectHost: z.string(),
  signedInAs: z.object({ name: z.string(), email: z.string() }),
  offeredCapabilities: z.array(z.string()),
  defaultCapabilities: z.array(z.string()),
  writeRequiresStepUp: z.boolean(),
});

const decisionBody = z
  .object({
    decision: z.enum(["approve", "deny"]),
    capabilities: z.array(z.string().min(1).max(64)).max(256).default([]),
  })
  .strict();

const getConsentRoute = createRoute({
  method: "get",
  path: "/consent/{id}",
  operationId: "getMcpOAuthConsent",
  tags: ["MCP OAuth"],
  summary: "Read an authorization request for the consent screen",
  description:
    "Session-only. Binds the request to the signed-in person (a second account is refused) and offers only the workspace capabilities that person holds right now.",
  middleware: [mcpOAuthEnabledGuard, requireSessionOnly(), noStore] as const,
  request: { params: idParam },
  responses: {
    200: jsonResponse("Consent details", consentSchema),
    401: errorResponse("Authentication required"),
    403: errorResponse(
      "Not an active staff account, or the request belongs to another account",
    ),
    404: errorResponse(
      "Remote MCP is off, or the request is unknown or expired",
    ),
  },
});

const decideConsentRoute = createRoute({
  method: "post",
  path: "/consent/{id}",
  operationId: "decideMcpOAuthConsent",
  tags: ["MCP OAuth"],
  summary: "Approve or deny an authorization request",
  description:
    "Session-only. Approval needs capabilities the person holds now; a write capability also spends a one-use step-up proof (`mcp_oauth_write_consent`, header `X-TaskDesk-Step-Up-Token`) bound to the client and the exact capability set.",
  middleware: [
    mcpOAuthEnabledGuard,
    refuseIdempotencyKey,
    requireSessionOnly(),
    noStore,
  ] as const,
  request: {
    headers: stepUpTokenHeader,
    params: idParam,
    body: {
      required: true,
      content: { "application/json": { schema: decisionBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "Where to send the browser",
      z.object({ redirectTo: z.string() }),
    ),
    400: errorResponse("Invalid capability set"),
    401: errorResponse("Authentication required"),
    403: errorResponse(
      "A capability beyond the person's role, another account's request, or the step-up proof is missing or unusable",
    ),
    404: errorResponse(
      "Remote MCP is off, or the request is unknown or expired",
    ),
    409: errorResponse("The request was already used or expired"),
  },
});

function redirectTarget(
  redirectUri: string,
  state: string | null,
  params: Record<string, string>,
) {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params))
    target.searchParams.set(key, value);
  if (state) target.searchParams.set("state", state);
  return target.toString();
}

/** Loads the request and binds it to the caller, refusing a second account (RF1). */
async function bindOrRefuse(id: string, userId: string) {
  const request = await loadRequest(id);
  if (!request) throw new HTTPException(404, { message: "Not Found" });
  const bound = await bindRequestToUser(id, userId);
  if (bound === "not_found")
    throw new HTTPException(404, { message: "Not Found" });
  if (bound === "already_bound_other_user")
    throw new HTTPException(403, {
      message:
        "wrong_account: this request belongs to another account; start the connection again",
    });
  return request;
}

async function requireActiveStaff(userId: string) {
  const who = await loadConsentIdentity(userId);
  if (!who)
    throw new HTTPException(403, {
      message: "only active staff may connect an app",
    });
  return who;
}

async function requireEnabledClient(clientId: string) {
  const client = await findClient(clientId);
  if (!client?.enabled) throw new HTTPException(404, { message: "Not Found" });
  return client;
}

async function handleGet(c: Context, id: string) {
  const userId = c.get("userId") as string;
  const who = await requireActiveStaff(userId);
  const request = await bindOrRefuse(id, userId);
  const client = await requireEnabledClient(request.clientId);
  const { offered, defaults } = offeredCapabilities(who.held);
  const user = c.get("user") as { name: string; email: string };
  return c.json(
    {
      clientId: client.id,
      clientName: client.clientName,
      redirectHost: new URL(request.redirectUri).host,
      signedInAs: { name: user.name, email: user.email },
      offeredCapabilities: offered,
      defaultCapabilities: defaults,
      writeRequiresStepUp:
        offered.length > defaults.length &&
        (await isSecurityConfirmationRequiredForWorkspaces(who.workspaceIds)),
    },
    200,
  );
}

async function handleDeny(c: Context, id: string, userId: string) {
  await requireActiveStaff(userId);
  const request = await bindOrRefuse(id, userId);
  await requireEnabledClient(request.clientId);
  const failed = await db.transaction(async (tx) => {
    const consumed = await consumeAuthorizationRequest(tx, {
      requestId: id,
      userId,
      clientId: request.clientId,
      now: new Date(),
    });
    if (!consumed) return null;
    return auditMcpOAuth(tx, "authorize_denied", {
      actor: personActor(userId),
      entityType: "oauth_request",
      entityId: id,
      after: { requestId: id, clientId: request.clientId },
    });
  });
  if (failed === null)
    throw new HTTPException(409, { message: "request_already_used" });
  await notifyAuditFailure(failed);
  return c.json(
    {
      redirectTo: redirectTarget(request.redirectUri, request.state, {
        error: "access_denied",
        error_description: "The user denied the request",
      }),
    },
    200,
  );
}

async function handleApprove(
  c: Context,
  id: string,
  userId: string,
  requested: string[],
) {
  const who = await requireActiveStaff(userId);
  const request = await bindOrRefuse(id, userId);
  await requireEnabledClient(request.clientId);
  let capabilities: string[];
  try {
    capabilities = assertGrantableCapabilities(
      canonicalConsentCapabilities(requested),
    );
  } catch {
    throw new HTTPException(400, { message: "invalid_capabilities" });
  }
  // Consent can never grant more than the person's live role holds.
  if (!allHeld(who.held, capabilities))
    throw new HTTPException(403, {
      message: "beyond_role: a capability is not held by this account",
    });
  const needsWriteStepUp =
    requiresWriteStepUp(capabilities) &&
    (await isSecurityConfirmationRequiredForWorkspaces(who.workspaceIds));
  const issue = (
    spendStepUp?: Parameters<typeof issueAuthCode>[0]["spendStepUp"],
  ) =>
    issueAuthCode({
      requestId: id,
      userId,
      capabilities,
      stepUpId: null,
      spendStepUp,
      requireWriteStepUp: needsWriteStepUp,
    });
  try {
    const { code } = needsWriteStepUp
      ? await runWithStepUp(
          c,
          {
            operation: MCP_OAUTH_WRITE_CONSENT_OPERATION,
            // The client comes from the stored request, never from the body.
            clientId: request.clientId,
            capabilities,
          },
          (spend) =>
            issue(async (tx, row) => {
              await spend(tx as never);
              const now = new Date();
              return insertUsedStepUp(tx, {
                personId: who.personId,
                clientId: row.clientId,
                capabilitiesHash: capabilitiesHash(capabilities),
                now,
                expiresAt: new Date(now.getTime() + STEP_UP_ROW_TTL_MS),
              });
            }),
        )
      : await issue();
    return c.json(
      {
        redirectTo: redirectTarget(request.redirectUri, request.state, {
          code,
        }),
      },
      200,
    );
  } catch (error) {
    if (error instanceof OAuthFlowError)
      throw new HTTPException(error.error === "access_denied" ? 403 : 409, {
        message: error.message,
      });
    throw error;
  }
}

/** Mounted on `api` at `/oauth`, behind `authGuard` (session only, CSRF protected). */
export const mcpOAuthConsentApi = apiRouter()
  .openapi(getConsentRoute, (c) => handleGet(c, c.req.valid("param").id))
  .openapi(decideConsentRoute, (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const userId = c.get("userId") as string;
    return body.decision === "deny"
      ? handleDeny(c, id, userId)
      : handleApprove(c, id, userId, body.capabilities);
  });
