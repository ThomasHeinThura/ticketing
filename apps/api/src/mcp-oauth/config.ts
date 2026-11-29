/** Defaults and maxima for the remote MCP OAuth lifetimes (spec 6.3). Owners may only lower them. */
export const MCP_OAUTH_DEFAULTS = {
  accessTtlSec: 900,
  refreshIdleSec: 604_800,
  absoluteSec: 2_592_000,
} as const;

export const MCP_OAUTH_SCOPE = "mcp";
export const AUTH_CODE_TTL_MS = 60_000;
export const AUTH_REQUEST_TTL_MS = 600_000;

/**
 * The instance's public agent URL without a trailing slash. Metadata, the issuer and the MCP
 * resource derive from this configured value, never from the Host header.
 */
export function agentUrl(): string {
  return (process.env.TASKDESK_AGENT_URL || "http://localhost:5173").replace(
    /\/+$/u,
    "",
  );
}

/** The one resource a token may be bound to (RFC 8707). */
export function mcpResourceUrl(): string {
  return `${agentUrl()}/api/mcp`;
}
