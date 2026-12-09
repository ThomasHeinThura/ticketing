import { cors } from "hono/cors";
import { getMcpOAuthSettings } from "./settings";

/**
 * DNS-rebinding and cross-site defence for `/api/mcp` (spec 6.9). A non-browser client sends no
 * `Origin` and is allowed; a browser page's `Origin` must be in the instance allow-list.
 */
export function isAllowedMcpOrigin(
  origin: string | null,
  allowed: readonly string[],
): boolean {
  return origin === null || allowed.includes(origin);
}

/** The paths that get the narrow, credential-less CORS block instead of the closed default. */
export function isMcpCorsPath(path: string): boolean {
  return (
    path === "/api/mcp" ||
    path === "/api/oauth/token" ||
    path === "/api/oauth/register" ||
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource/api/mcp" ||
    path === "/.well-known/oauth-authorization-server"
  );
}

/**
 * Only an origin in the instance allow-list is echoed, never with credentials: the bearer
 * token is the only credential and cookies are never involved. Nothing is allowed while
 * remote MCP is off.
 */
export const mcpCors = cors({
  credentials: false,
  origin: async (origin) => {
    const settings = await getMcpOAuthSettings();
    return settings.enabled && settings.allowedOrigins.includes(origin)
      ? origin
      : null;
  },
  allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowHeaders: [
    "Authorization",
    "Content-Type",
    "Idempotency-Key",
    "Mcp-Protocol-Version",
    "Mcp-Session-Id",
  ],
  exposeHeaders: ["WWW-Authenticate"],
});
