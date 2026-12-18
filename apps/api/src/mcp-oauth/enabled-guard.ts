import type { Context, MiddlewareHandler, Next } from "hono";
import { mcpOAuthAvailable } from "./settings";

/** The exact missing-route answer for unavailable remote MCP OAuth. */
export function mcpOAuthDisabledResponse(c: Context) {
  return c.json({ message: "Not Found" }, 404);
}

/**
 * Every remote MCP OAuth route answers 404 unless `feature.mcp` and the remote setting are on,
 * and always on the portal host (fingerprinting: an off instance looks like it has no such
 * routes). `appOrigin` is set by the host-routing guard from the configured origins, never
 * from a client-controlled header.
 */
export const mcpOAuthEnabledGuard: MiddlewareHandler = async (
  c: Context,
  next: Next,
) => {
  if (c.get("appOrigin") !== "agent" || !(await mcpOAuthAvailable()))
    return mcpOAuthDisabledResponse(c);
  await next();
};
