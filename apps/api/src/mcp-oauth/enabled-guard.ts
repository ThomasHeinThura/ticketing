import type { Context, MiddlewareHandler, Next } from "hono";
import { mcpOAuthAvailable } from "./settings";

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
    return c.json({ message: "Not Found" }, 404);
  await next();
};
