import { apiRouter, createRoute, jsonResponse, z } from "../openapi";
import { handleAuthorize } from "./authorize";
import { mcpOAuthEnabledGuard } from "./enabled-guard";
import { handleRevoke, handleToken } from "./endpoints";
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
} from "./metadata";
import { oauthDcrIpRateLimit, oauthIpRateLimit } from "./rate-limit";
import { dynamicRegisterSchema, handleDynamicRegister } from "./register";

/**
 * The public authorization-server routes of remote MCP (spec 6.2): discovery metadata,
 * authorize, token and revoke. Mounted above the app-wide auth guard in `index.ts`: the
 * credentials here are the OAuth parameters themselves, and none of these routes accepts a
 * session or key. `apps/api/src/oauth/` (the SSO id-token route) is a different router.
 */
const oauthErrorSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});
const notFoundSchema = z.object({ message: z.string() });

const optionalText = (max: number) => z.string().max(max).optional();

const authorizeRoute = createRoute({
  method: "get",
  path: "/authorize",
  operationId: "mcpOAuthAuthorize",
  tags: ["MCP OAuth"],
  summary: "Start an OAuth authorization request for remote MCP",
  description:
    "Validates the pre-registered client, exact redirect URI, S256 challenge and the MCP resource, stores the request server-side and redirects the browser to the consent screen with only the request id.",
  security: [],
  middleware: [mcpOAuthEnabledGuard, oauthIpRateLimit] as const,
  request: {
    query: z.object({
      response_type: optionalText(32),
      client_id: optionalText(128),
      redirect_uri: optionalText(2048),
      code_challenge: optionalText(128),
      code_challenge_method: optionalText(16),
      resource: optionalText(2048),
      scope: optionalText(64),
      state: optionalText(1024),
    }),
  },
  responses: {
    302: {
      description: "Redirect to the consent screen or back to the client",
    },
    400: jsonResponse("Invalid client or redirect URI", oauthErrorSchema),
    404: jsonResponse("Remote MCP is off", notFoundSchema),
    429: jsonResponse("Rate limited", notFoundSchema),
  },
});

const tokenForm = z.object({
  grant_type: optionalText(64),
  code: optionalText(512),
  redirect_uri: optionalText(2048),
  code_verifier: optionalText(256),
  client_id: optionalText(128),
  client_secret: optionalText(512),
  refresh_token: optionalText(512),
  resource: optionalText(2048),
  scope: optionalText(64),
});

const tokenRoute = createRoute({
  method: "post",
  path: "/token",
  operationId: "mcpOAuthToken",
  tags: ["MCP OAuth"],
  summary: "Exchange an authorization code or refresh token",
  security: [],
  middleware: [mcpOAuthEnabledGuard, oauthIpRateLimit] as const,
  request: {
    body: {
      content: { "application/x-www-form-urlencoded": { schema: tokenForm } },
    },
  },
  responses: {
    200: jsonResponse(
      "Access and refresh token",
      z.object({
        access_token: z.string(),
        token_type: z.literal("Bearer"),
        expires_in: z.number().int(),
        refresh_token: z.string(),
        scope: z.literal("mcp"),
      }),
    ),
    400: jsonResponse("OAuth error", oauthErrorSchema),
    401: jsonResponse("Client authentication failed", oauthErrorSchema),
    404: jsonResponse("Remote MCP is off", notFoundSchema),
    429: jsonResponse("Rate limited", notFoundSchema),
  },
});

const revokeForm = z.object({
  token: optionalText(512),
  token_type_hint: optionalText(32),
  client_id: optionalText(128),
  client_secret: optionalText(512),
});

const revokeRoute = createRoute({
  method: "post",
  path: "/revoke",
  operationId: "mcpOAuthRevoke",
  tags: ["MCP OAuth"],
  summary: "Revoke a grant by one of its tokens (RFC 7009)",
  security: [],
  middleware: [mcpOAuthEnabledGuard, oauthIpRateLimit] as const,
  request: {
    body: {
      content: { "application/x-www-form-urlencoded": { schema: revokeForm } },
    },
  },
  responses: {
    200: { description: "Revoked, or nothing to revoke" },
    400: jsonResponse("OAuth error", oauthErrorSchema),
    401: jsonResponse("Client authentication failed", oauthErrorSchema),
    404: jsonResponse("Remote MCP is off", notFoundSchema),
    429: jsonResponse("Rate limited", notFoundSchema),
  },
});

const registerResponseSchema = z.object({
  client_id: z.string(),
  client_name: z.string(),
  redirect_uris: z.array(z.string()),
  grant_types: z.array(z.string()),
  response_types: z.array(z.string()),
  token_endpoint_auth_method: z.literal("none"),
  client_id_issued_at: z.number().int(),
});

const registerRoute = createRoute({
  method: "post",
  path: "/register",
  operationId: "mcpOAuthRegister",
  tags: ["MCP OAuth"],
  summary: "Register a public PKCE remote MCP OAuth client (RFC 7591)",
  security: [],
  middleware: [mcpOAuthEnabledGuard, oauthDcrIpRateLimit] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: dynamicRegisterSchema } },
    },
  },
  responses: {
    201: jsonResponse("Registered public client", registerResponseSchema),
    400: jsonResponse("OAuth registration error", oauthErrorSchema),
    404: jsonResponse("Remote MCP is off", notFoundSchema),
    429: jsonResponse("Rate limited", notFoundSchema),
    503: jsonResponse("Registration limit reached", oauthErrorSchema),
  },
});

/** Mounted on `api` at `/oauth`, above `authGuard`. */
export const mcpOAuthPublicApi = apiRouter()
  .openapi(authorizeRoute, (c) => handleAuthorize(c, c.req.valid("query")))
  .openapi(tokenRoute, (c) => handleToken(c, c.req.valid("form")))
  .openapi(revokeRoute, (c) => handleRevoke(c, c.req.valid("form")))
  .openapi(registerRoute, (c) => handleDynamicRegister(c, c.req.valid("json")));

const protectedResourceRootRoute = createRoute({
  method: "get",
  path: "/.well-known/oauth-protected-resource",
  operationId: "mcpOAuthProtectedResourceRootMetadata",
  tags: ["MCP OAuth"],
  summary: "OAuth protected resource metadata root alias (RFC 9728)",
  security: [],
  middleware: [mcpOAuthEnabledGuard] as const,
  responses: {
    200: jsonResponse("Metadata", z.record(z.string(), z.unknown())),
    404: jsonResponse("Remote MCP is off", notFoundSchema),
  },
});

const protectedResourceRoute = createRoute({
  method: "get",
  path: "/.well-known/oauth-protected-resource/api/mcp",
  operationId: "mcpOAuthProtectedResourceMetadata",
  tags: ["MCP OAuth"],
  summary: "OAuth protected resource metadata (RFC 9728)",
  security: [],
  middleware: [mcpOAuthEnabledGuard] as const,
  responses: {
    200: jsonResponse("Metadata", z.record(z.string(), z.unknown())),
    404: jsonResponse("Remote MCP is off", notFoundSchema),
  },
});

const authorizationServerRoute = createRoute({
  method: "get",
  path: "/.well-known/oauth-authorization-server",
  operationId: "mcpOAuthAuthorizationServerMetadata",
  tags: ["MCP OAuth"],
  summary: "OAuth authorization server metadata (RFC 8414)",
  security: [],
  middleware: [mcpOAuthEnabledGuard] as const,
  responses: {
    200: jsonResponse("Metadata", z.record(z.string(), z.unknown())),
    404: jsonResponse("Remote MCP is off", notFoundSchema),
  },
});

/** Mounted on `app` at `/`, after the host-routing guard and before the SPA fallback. */
export const mcpOAuthWellKnownApi = apiRouter()
  .openapi(protectedResourceRootRoute, (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(buildProtectedResourceMetadata(), 200);
  })
  .openapi(protectedResourceRoute, (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(buildProtectedResourceMetadata(), 200);
  })
  .openapi(authorizationServerRoute, (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(buildAuthorizationServerMetadata(), 200);
  });
