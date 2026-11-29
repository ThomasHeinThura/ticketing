import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { portalForHost } from "../auth";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import { consumeHomeRealmRateLimit } from "./home-realm-rate-limit";
import { isOidcStartConfigurationValid } from "./oidc-login";
import { listAgentSignInConnections } from "./repository";

async function agentHostOnly(c: Context, next: Next) {
  if (portalForHost(c.req.header("host")) !== "agent")
    throw new HTTPException(404, { message: "Not found" });
  await next();
}

const connectionsSchema = z
  .object({
    connections: z.array(
      z.object({ id: z.string(), displayName: z.string(), kind: z.string() }),
    ),
  })
  .openapi("AgentSignInConnections");

const route = createRoute({
  method: "get",
  path: "/identity/sign-in-connections",
  operationId: "listAgentSignInConnections",
  security: [],
  tags: ["Identity"],
  summary: "List enabled staff identity connections for the sign-in page",
  description:
    "Agent-host-only and anonymous-rate-limited. Returns only id, display name and kind; a limiter or lookup failure answers an empty list.",
  middleware: [agentHostOnly] as const,
  responses: {
    200: jsonResponse("Enabled staff connections", connectionsSchema),
    404: errorResponse("Not served on this host (portal or unknown host)"),
  },
});

export function createAgentSignInConnectionsApi(
  options: {
    consumeRateLimit?: typeof consumeHomeRealmRateLimit;
    list?: typeof listAgentSignInConnections;
  } = {},
) {
  const rateLimit = options.consumeRateLimit ?? consumeHomeRealmRateLimit;
  const list = options.list ?? listAgentSignInConnections;
  return apiRouter().openapi(route, async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      if (!(await rateLimit(c))) return c.json({ connections: [] }, 200);
      const rows = await list();
      // Same local checks as the by-id start route, so a listed button can start.
      const connections = rows
        .filter((row) => isOidcStartConfigurationValid(row, "agent"))
        .map(({ id, displayName, kind }) => ({ id, displayName, kind }));
      return c.json({ connections }, 200);
    } catch {
      return c.json({ connections: [] }, 200);
    }
  });
}
