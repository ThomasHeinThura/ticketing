import type { Context } from "hono";

/**
 * The request-scoped flag that lets an in-process MCP tool call authenticate as its grant key.
 * It travels in `c.env` under a module-private symbol, so a client can never set it: headers
 * and bodies cannot reach a symbol key, and `makeInProcessFetch` is the only writer. A `tdo_`
 * bearer is never accepted anywhere else (`authenticateApiRequest` refuses it on the raw path).
 */
const TRANSPORT = Symbol("taskdesk.mcp.transport-principal");

export type McpTransportPrincipal = {
  keyId: string;
  grantId: string;
  clientId: string;
  /** The outer request's trusted client address, so allow-lists and per-IP counters see it. */
  clientIp: string | null;
};

/** The `env` to pass to `app.fetch` for one in-process call. */
export function markMcpTransport(principal: McpTransportPrincipal): object {
  return { [TRANSPORT]: principal };
}

export function mcpTransportPrincipalOf(
  c: Context,
): McpTransportPrincipal | null {
  const env = c.env as Record<symbol, unknown> | undefined;
  const value = env?.[TRANSPORT];
  return value ? (value as McpTransportPrincipal) : null;
}
