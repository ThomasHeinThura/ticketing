import type { PolicyMap } from "@taskdesk/permissions";

const clientAdminPolicy = {
  capability: "instance:admin",
  scope: "instance",
  scopeSource: "instance",
  reach: {
    exempt: "no_single_resource",
    reason:
      "instance-wide registry of pre-registered remote MCP OAuth clients; a client grants no access until a signed-in staff member approves a consent screen",
  },
  elevated: false,
  elevationExemptionReason:
    "registering or disabling a client changes no one's authority; every change is audited and a confidential secret is shown once",
  sessionOnly: true,
} as const;

const selfNoPersonParam = {
  exempt: "no_person_parameter",
  reason:
    "acts only on the authenticated person's own authorization request or grants",
} as const;

const mcpTransportPolicy = {
  public: true,
  reason:
    "remote MCP transport; mounted above the auth guard because its credential is a short-lived tdo_ access token the handler verifies itself (grant, key, owner state and lowered caps) and that is never accepted on any other route. Every tool call is then dispatched in process through the normal guard, so each route's own policy, reach, capability intersection, rate limit and audit apply. 404 while remote MCP is off and on the portal host",
} as const;

/**
 * Remote MCP OAuth (`docs/superpowers/specs/2026-11-29-mcp-oauth-design.md` 6.2). The public
 * routes carry no session or key by design: the OAuth parameters (PKCE, exact redirect URI,
 * client authentication) are the credential. All of them answer 404 unless `feature.mcp` and
 * the remote setting are on, and on the portal host.
 */
export const mcpOAuthPolicies = {
  "GET /.well-known/oauth-protected-resource": {
    public: true,
    reason:
      "RFC 9728 discovery document (root alias), derived from configured TASKDESK_AGENT_URL only; reveals nothing but public endpoint URLs and is 404 while remote MCP is off",
  },
  "GET /.well-known/oauth-protected-resource/api/mcp": {
    public: true,
    reason:
      "RFC 9728 discovery document, derived from configured TASKDESK_AGENT_URL only; reveals nothing but public endpoint URLs and is 404 while remote MCP is off",
  },
  "GET /.well-known/oauth-authorization-server": {
    public: true,
    reason:
      "RFC 8414 discovery document, derived from configured TASKDESK_AGENT_URL only; reveals nothing but public endpoint URLs and is 404 while remote MCP is off",
  },
  "POST /api/oauth/register": {
    public: true,
    reason:
      "RFC 7591 dynamic client registration for public PKCE-only MCP clients; gated by Remote MCP enabled, admin-editable redirect host allowlist, strict per-IP hourly limit, and client count cap. Grants zero authority until a user signs in and approves consent",
  },
  "GET /api/oauth/authorize": {
    public: true,
    reason:
      "starts an OAuth authorization request; validates a pre-registered client and exact redirect URI, stores parameters server-side and sends the browser to sign-in and consent. Issues nothing itself, rate limited per address",
  },
  "POST /api/oauth/token": {
    public: true,
    reason:
      "OAuth token endpoint; authenticated by a single-use PKCE-bound code or a rotating refresh token plus client authentication, rate limited per address and per client",
  },
  "POST /api/oauth/revoke": {
    public: true,
    reason:
      "RFC 7009 revocation; the caller must be the authenticated client the token was issued to, otherwise nothing happens, rate limited per address and per client",
  },
  "GET /api/instance/mcp/oauth-settings": {
    ...clientAdminPolicy,
    elevationExemptionReason:
      "read-only; values are the public caps, allowed origins and the on/off switch",
  },
  "PATCH /api/instance/mcp/oauth-settings": {
    ...clientAdminPolicy,
    elevationExemptionReason:
      "switches remote MCP, its allowed origins or lowers its lifetime caps; turning it off only ends access, caps can never be raised, and every change is audited",
  },
  "GET /api/instance/mcp/grants": {
    ...clientAdminPolicy,
    elevationExemptionReason:
      "read-only list of connected apps (client, person, dates); no token or key is returned",
  },
  "POST /api/instance/mcp/revoke-all": {
    ...clientAdminPolicy,
    elevationExemptionReason:
      "only ends connected-app access (people reconnect and consent again); no customer data is touched and the action is audited",
  },
  // Consent: the signed-in person approves a request bound to them. What they may approve is
  // bounded in the handler by the capabilities they hold now; a write set also spends a one-use
  // `mcp_oauth_write_consent` step-up proof (ELEVATED_ENFORCEMENT).
  "GET /api/oauth/consent/{id}": {
    authenticated: true,
    self: true,
    personParam: selfNoPersonParam,
    sessionOnly: true,
  },
  "POST /api/oauth/consent/{id}": {
    authenticated: true,
    self: true,
    personParam: selfNoPersonParam,
    elevated: true,
    sessionOnly: true,
  },
  "GET /api/me/connected-apps": {
    authenticated: true,
    self: true,
    personParam: selfNoPersonParam,
    sessionOnly: true,
  },
  // Revoking removes authority, the safe direction (PA-1), so no step-up.
  "POST /api/me/connected-apps/{id}/revoke": {
    authenticated: true,
    self: true,
    personParam: selfNoPersonParam,
    sessionOnly: true,
  },
  "POST /api/mcp": mcpTransportPolicy,
  "GET /api/mcp": mcpTransportPolicy,
  "DELETE /api/mcp": mcpTransportPolicy,
  "GET /api/mcp/workspaces": {
    authenticated: true,
    self: true,
    personParam: {
      exempt: "no_person_parameter",
      reason:
        "returns only id and name of the workspaces the authenticated person is a member of and holds workspace:read in, narrowed by the key's own capabilities",
    },
  },
  "POST /api/instance/mcp/oauth-clients": clientAdminPolicy,
  "GET /api/instance/mcp/oauth-clients": {
    ...clientAdminPolicy,
    elevationExemptionReason: "read-only list; no secret is ever returned",
  },
  "PATCH /api/instance/mcp/oauth-clients/{id}": clientAdminPolicy,
  "DELETE /api/instance/mcp/oauth-clients/{id}": {
    ...clientAdminPolicy,
    elevationExemptionReason:
      "removes only a client registration and revokes its own grants; no customer data is touched and the change is audited",
  },
} as const satisfies PolicyMap;
