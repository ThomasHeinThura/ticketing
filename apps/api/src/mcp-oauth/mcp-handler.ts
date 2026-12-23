import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createRemoteMcpServer, TaskDeskClient } from "@taskdesk/mcp/registrar";
import type { Context } from "hono";
import { clientIpForContext } from "../api-key/enforce";
import { isClientIpAllowed } from "../api-key/ip-allowlist";
import { recordServerToolInvocation } from "../mcp-telemetry/repository";
import { MCP_TOOL_NAMES, type McpToolName } from "../mcp-telemetry/tool-names";
import { apiRouter, createRoute, jsonResponse, z } from "../openapi";
import { agentUrl } from "./config";
import { mcpOAuthEnabledGuard } from "./enabled-guard";
import { makeInProcessFetch } from "./in-process-fetch";
import { liveKeyToolAccess } from "./live-capabilities";
import { isAllowedMcpOrigin } from "./origin";
import { digest, MCP_TRANSPORT_LIMIT } from "./rate-limit";
import { hitFixedWindow } from "./rate-limit.repository";
import { getMcpOAuthSettings } from "./settings";
import { allowsToolCatalogVersion } from "./tool-catalog";
import {
  resolveGrantKeyPrincipal,
  verifyAccessToken,
} from "./verify-access-token";

export type AppLike = {
  // Method syntax on purpose: Hono's `fetch` types its `env` narrowly, and method parameters
  // are checked bivariantly.
  fetch(request: Request, env?: object): Response | Promise<Response>;
};

const KNOWN_TOOLS: ReadonlySet<string> = new Set(MCP_TOOL_NAMES);
const LEGACY_PROJECT_UPDATE_TOOLS = new Set([
  "update_project_summary",
  "update_project_health",
  "create_milestone",
  "update_milestone",
  "create_project_prerequisite",
  "update_project_prerequisite",
  "create_project_document_link",
  "update_project_document_link",
  "delete_project_document_link",
  "delete_project_prerequisite",
  "delete_milestone",
  "add_project_stakeholder",
  "update_project_stakeholder",
  "stand_down_project_stakeholder",
  "archive_project",
  "unarchive_project",
  "restore_project",
  "reorder_projects",
]);
const BEARER = /^Bearer\s+(\S+)$/iu;

function json(
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** RFC 9728: a 401 points the client at the protected-resource metadata so it can sign in. */
function unauthorized(invalidToken: boolean) {
  const metadata = `${agentUrl()}/.well-known/oauth-protected-resource/api/mcp`;
  return json(
    401,
    { message: "Unauthorized" },
    {
      "www-authenticate": `Bearer resource_metadata="${metadata}"${invalidToken ? ', error="invalid_token"' : ""}`,
      "cache-control": "no-store",
    },
  );
}

/**
 * `/api/mcp`: a stateless MCP server per request over the SDK's Fetch Streamable HTTP
 * transport. The outer request needs only transport admission (a valid `tdo_` token, the
 * grant key's IP allow-list, an allowed Origin, a per-token bound) and charges no key read or
 * write budget. Every tool call then goes through `app.fetch` as an ordinary API request, so
 * the key limiter, policies, reach, audit, pending actions and idempotency run once per call.
 */
export function createMcpHandler(app: AppLike) {
  return async (c: Context): Promise<Response> => {
    const settings = await getMcpOAuthSettings();
    if (
      !isAllowedMcpOrigin(
        c.req.header("origin") ?? null,
        settings.allowedOrigins,
      )
    )
      return json(403, { message: "Origin not allowed" });
    // No long-lived stream and no session to end: only POST is served.
    if (c.req.method !== "POST")
      return json(405, { message: "Method not allowed" }, { allow: "POST" });

    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1];
    if (!token) return unauthorized(false);
    const verified = await verifyAccessToken(token);
    if (!verified.ok) return unauthorized(true);
    const grantKey = await resolveGrantKeyPrincipal(verified.keyId);
    if (!grantKey) return unauthorized(true);

    const clientIp = clientIpForContext(c);
    if (!isClientIpAllowed(grantKey.kind.ipAllowlist, clientIp))
      return json(403, { message: "ip_not_allowed" });
    const decision = await hitFixedWindow(
      "mcp_transport",
      digest("mcp_transport", verified.grantId),
      MCP_TRANSPORT_LIMIT.windowMs,
      MCP_TRANSPORT_LIMIT.max,
    ).catch(() => null);
    if (!decision)
      return json(
        503,
        { message: "Service unavailable" },
        { "cache-control": "no-store" },
      );
    if (!decision.allowed)
      return json(
        429,
        { message: "rate_limited" },
        { "retry-after": String(decision.retryAfterSeconds) },
      );

    const client = new TaskDeskClient({
      baseUrl: agentUrl(),
      auth: { getAccessToken: async () => "in-process", usingApiKey: false },
      fetch: makeInProcessFetch(app, {
        keyId: verified.keyId,
        grantId: verified.grantId,
        clientId: verified.clientId,
        clientIp,
      }),
    });
    // Telemetry writes are settled before the response returns so teardown cannot drop them.
    const pendingTelemetry: Promise<unknown>[] = [];
    const toolAccess = await liveKeyToolAccess(grantKey.key);
    const server = createRemoteMcpServer({
      client,
      capabilities: toolAccess.capabilities,
      allowTool: (name) =>
        allowsToolCatalogVersion(verified.toolCatalogVersion, name) &&
        (toolAccess.allowsLegacyProjectUpdate ||
          !LEGACY_PROJECT_UPDATE_TOOLS.has(name)),
      telemetry: (invocation) => {
        if (!KNOWN_TOOLS.has(invocation.toolName)) return;
        pendingTelemetry.push(
          recordServerToolInvocation({
            apiKeyId: verified.keyId,
            invocationId: invocation.invocationId,
            toolName: invocation.toolName as McpToolName,
            outcome: invocation.outcome,
            durationMs: invocation.durationMs,
          }).catch(() => undefined),
        );
      },
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(c.req.raw);
      await Promise.all(pendingTelemetry);
      response.headers.set("cache-control", "no-store");
      return response;
    } finally {
      await server.close().catch(() => undefined);
      await Promise.all(pendingTelemetry);
    }
  };
}

const transportResponses = {
  200: { description: "JSON-RPC response" },
  202: { description: "Notification accepted" },
  401: jsonResponse(
    "Missing or invalid access token",
    z.object({ message: z.string() }),
  ),
  403: jsonResponse(
    "Origin or address not allowed",
    z.object({ message: z.string() }),
  ),
  404: jsonResponse("Remote MCP is off", z.object({ message: z.string() })),
  405: jsonResponse("Only POST is served", z.object({ message: z.string() })),
  429: jsonResponse("Rate limited", z.object({ message: z.string() })),
  503: jsonResponse("Service unavailable", z.object({ message: z.string() })),
} as const;

/** Mounted on `api` at `/`, above `authGuard`: the handler verifies its own `tdo_` bearer. */
export function createMcpTransportApi(app: AppLike) {
  const handler = createMcpHandler(app);
  const route = (method: "post" | "get" | "delete") =>
    createRoute({
      method,
      path: "/mcp",
      operationId: `mcpTransport${method.charAt(0).toUpperCase()}${method.slice(1)}`,
      tags: ["MCP"],
      summary: "Remote MCP endpoint (Streamable HTTP, stateless)",
      description:
        "Bearer: a tdo_ access token from the MCP OAuth flow. POST carries one JSON-RPC message; GET and DELETE answer 405. Remote OAuth tools run in process through the normal API guard; the six reviewed workspace-administration tools are specific to this transport and are not registered on stdio.",
      security: [],
      middleware: [mcpOAuthEnabledGuard] as const,
      responses: transportResponses,
    });
  return apiRouter()
    .openapi(route("post"), (c) => handler(c) as never)
    .openapi(route("get"), (c) => handler(c) as never)
    .openapi(route("delete"), (c) => handler(c) as never);
}
