import { HTTPException } from "hono/http-exception";
import { loadApiKeyKind } from "../api-key/repository";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import {
  assertCallerHasCapability,
  capabilityCredential,
} from "../utils/require-workspace-capability";
import { listMemberWorkspaces } from "./workspaces.repository";

const workspacesSchema = z
  .object({
    workspaces: z.array(
      z.object({ id: z.string(), name: z.string() }).strict(),
    ),
  })
  .strict()
  .openapi("McpWorkspaces");

const route = createRoute({
  method: "get",
  operationId: "listMcpWorkspaces",
  path: "/mcp/workspaces",
  tags: ["MCP"],
  summary: "List the workspaces the caller can reach (id and name only)",
  description:
    "Workspace discovery for personal and OAuth MCP keys, whose browser-only workspace list stays closed. Returns exactly id and name of each workspace the person behind the credential is a member of and holds workspace:read in right now (their own RBAC), narrowed by the key's capabilities. A workspace outside that reach is never listed. No members, settings or counts.",
  responses: {
    200: jsonResponse("Reachable workspaces", workspacesSchema),
    401: errorResponse("Authentication required"),
    403: errorResponse("A personal staff credential is required"),
  },
});

export default apiRouter().openapi(route, async (c) => {
  c.header("Cache-Control", "no-store");
  setShadowLegacyAuthorization(c, "denied");
  const apiKey = c.get("apiKey");
  if (apiKey) {
    const kind = await loadApiKeyKind(apiKey.id);
    // A service key has no person behind it, and a plain API key is outside the contract: MCP keys only.
    if (
      kind.kind !== "personal" ||
      !kind.isMcp ||
      kind.disabledAt ||
      !apiKey.enabled
    )
      throw new HTTPException(403, {
        message: "A personal staff credential is required",
      });
  }
  const userId = c.get("userId");
  if (!userId) throw new HTTPException(401, { message: "Unauthorized" });

  const member = await listMemberWorkspaces(userId);

  const credential = capabilityCredential(apiKey);
  const reachable: { id: string; name: string }[] = [];
  for (const workspace of member) {
    try {
      // Live role capability ∩ the key's frozen subset, the AK-3 rule every key route uses.
      await assertCallerHasCapability(
        workspace.id,
        userId,
        "workspace:read",
        credential,
      );
      reachable.push({ id: workspace.id, name: workspace.name });
    } catch (error) {
      if (!(error instanceof HTTPException && error.status === 403))
        throw error;
    }
  }
  setShadowLegacyAuthorization(c, "allowed");
  return c.json({ workspaces: reachable }, 200);
});
