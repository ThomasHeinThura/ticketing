import { agentUrl, MCP_OAUTH_SCOPE } from "./config";

/** RFC 9728 protected resource metadata for `<agent-url>/api/mcp`. */
export function buildProtectedResourceMetadata(base: string = agentUrl()) {
  return {
    resource: `${base}/api/mcp`,
    authorization_servers: [base],
    scopes_supported: [MCP_OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
  };
}

/** RFC 8414 authorization server metadata with RFC 7591 registration endpoint. */
export function buildAuthorizationServerMetadata(base: string = agentUrl()) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/api/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    revocation_endpoint: `${base}/api/oauth/revoke`,
    registration_endpoint: `${base}/api/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [
      "none",
      "client_secret_basic",
      "client_secret_post",
    ],
    revocation_endpoint_auth_methods_supported: [
      "none",
      "client_secret_basic",
      "client_secret_post",
    ],
    scopes_supported: [MCP_OAUTH_SCOPE],
  };
}
