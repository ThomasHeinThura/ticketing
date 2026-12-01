import { isCapability } from "@taskdesk/permissions";
import { HTTPException } from "hono/http-exception";
import { findPersonIdForUser } from "../api-key/repository";
import db from "../database";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import { requireSessionOnly } from "../utils/require-session-only";
import { personActor } from "./audit";
import { findGrant, listLiveGrantsForPerson } from "./grant.repository";
import { revokeGrant } from "./revoke";
import { getMcpOAuthSettings } from "./settings";

const connectedAppSchema = z.object({
  id: z.string(),
  clientName: z.string(),
  capabilities: z.array(z.string()),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
});

/** `{ resource: [action] }` statements back to `resource:action`, known capabilities only. */
function capabilitiesOf(permissions: string | null): string[] {
  if (!permissions) return [];
  try {
    const parsed: unknown = JSON.parse(permissions);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return [];
    const out = new Set<string>();
    for (const [resource, actions] of Object.entries(parsed))
      if (Array.isArray(actions))
        for (const action of actions)
          if (
            typeof action === "string" &&
            isCapability(`${resource}:${action}`)
          )
            out.add(`${resource}:${action}`);
    return [...out].sort();
  } catch {
    return [];
  }
}

const listRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "listMyConnectedApps",
  tags: ["MCP OAuth"],
  summary: "List the apps I have connected to remote MCP",
  description:
    "Only the caller's own live grants. Ordinary sign-out does not end a grant; revoking it here does.",
  middleware: [requireSessionOnly()] as const,
  responses: {
    200: jsonResponse(
      "Connected apps",
      z.object({ connectedApps: z.array(connectedAppSchema) }),
    ),
    401: errorResponse("Authentication required"),
    403: errorResponse("A browser session by a staff account is required"),
  },
});

const revokeRoute = createRoute({
  method: "post",
  path: "/{id}/revoke",
  operationId: "revokeMyConnectedApp",
  tags: ["MCP OAuth"],
  summary: "Revoke one of my connected apps",
  description:
    "Ends the grant now: its access and refresh tokens stop working and its hidden key is disabled.",
  middleware: [requireSessionOnly()] as const,
  request: { params: z.object({ id: z.string().uuid() }) },
  responses: {
    200: jsonResponse("Revoked", z.object({ revoked: z.literal(true) })),
    401: errorResponse("Authentication required"),
    403: errorResponse("A browser session is required"),
    404: errorResponse("Connected app not found"),
  },
});

async function personIdOrRefuse(userId: string) {
  const personId = await findPersonIdForUser(userId);
  if (!personId) throw new HTTPException(401, { message: "Unauthorized" });
  return personId;
}

/** Mounted on `api` at `/me/connected-apps`, behind `authGuard`. */
export const mcpOAuthMyGrantsApi = apiRouter()
  .openapi(listRoute, async (c) => {
    const personId = await personIdOrRefuse(c.get("userId") as string);
    const rows = await listLiveGrantsForPerson(
      db,
      personId,
      new Date(),
      await getMcpOAuthSettings(),
    );
    return c.json(
      {
        connectedApps: rows.map((row) => ({
          id: row.id,
          clientName: row.clientName,
          capabilities: capabilitiesOf(row.permissions),
          lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        })),
      },
      200,
    );
  })
  .openapi(revokeRoute, async (c) => {
    const userId = c.get("userId") as string;
    const personId = await personIdOrRefuse(userId);
    const grant = await findGrant(db, c.req.valid("param").id);
    // Another person's grant looks exactly like a missing one.
    if (!grant || grant.personId !== personId)
      throw new HTTPException(404, { message: "Connected app not found" });
    await revokeGrant(grant.id, "user", personActor(userId));
    return c.json({ revoked: true as const }, 200);
  });
