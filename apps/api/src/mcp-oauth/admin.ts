import { HTTPException } from "hono/http-exception";
import { requestAuditActor } from "../audit/controllers/audit-read-common";
import { portalForHost } from "../auth";
import db from "../database";
import { requireCurrentInstanceAdmin } from "../instance/require-instance-admin";
import { apiRouter, createRoute, jsonResponse, z } from "../openapi";
import { reportPendingActionAuditFailures } from "../pending-action/lifecycle-invalidation";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import { auditMcpOAuth, notifyAuditFailure } from "./audit";
import {
  deleteClient,
  listClients,
  lockClient,
  type OauthClient,
  setClientEnabled,
} from "./client.repository";
import { ClientInputError, createClient } from "./client-auth";
import { listActiveGrantIdsForClient } from "./grant.repository";
import { revokeGrantIn } from "./revoke";

const BASE = "/api/instance/mcp/oauth-clients";

const errorSchema = z.object({ message: z.string() });
const clientSchema = z.object({
  id: z.string(),
  clientName: z.string(),
  redirectUris: z.array(z.string()),
  isPublic: z.boolean(),
  enabled: z.boolean(),
  createdAt: z.string().datetime(),
  lastUsedAt: z.string().datetime().nullable(),
});
const idParam = z.object({ id: z.string().min(1).max(128) });

/** Never includes the secret hash. */
function toDto(client: OauthClient) {
  return {
    id: client.id,
    clientName: client.clientName,
    redirectUris: client.redirectUris,
    isPublic: client.isPublic,
    enabled: client.enabled,
    createdAt: client.createdAt.toISOString(),
    lastUsedAt: client.lastUsedAt?.toISOString() ?? null,
  };
}

export async function requireAdmin(
  c: Parameters<typeof requireCurrentInstanceAdmin>[0],
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
) {
  if (portalForHost(c.req.header("host")) !== "agent")
    throw new HTTPException(403, { message: "Forbidden" });
  await requireCurrentInstanceAdmin(c, method, path);
  c.header("Cache-Control", "no-store");
  setShadowLegacyAuthorization(c, "allowed");
}

const createRouteDef = createRoute({
  method: "post",
  path: "/",
  operationId: "createMcpOAuthClient",
  tags: ["Instance"],
  summary: "Pre-register a remote MCP OAuth client",
  description:
    "A confidential client's secret is returned once and never listed again. Redirect URIs must be https or loopback http.",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              clientName: z.string().trim().min(1).max(100),
              redirectUris: z.array(z.string().max(2048)).min(1).max(20),
              isPublic: z.boolean(),
            })
            .strict(),
        },
      },
    },
  },
  responses: {
    201: jsonResponse(
      "Registered client",
      z.object({ client: clientSchema, secret: z.string().optional() }),
    ),
    400: jsonResponse("Invalid client", errorSchema),
    403: jsonResponse("Forbidden", errorSchema),
  },
});

const listRouteDef = createRoute({
  method: "get",
  path: "/",
  operationId: "listMcpOAuthClients",
  tags: ["Instance"],
  summary: "List pre-registered remote MCP OAuth clients",
  responses: {
    200: jsonResponse("Clients", z.object({ clients: z.array(clientSchema) })),
    403: jsonResponse("Forbidden", errorSchema),
  },
});

const patchRouteDef = createRoute({
  method: "patch",
  path: "/{id}",
  operationId: "updateMcpOAuthClient",
  tags: ["Instance"],
  summary: "Enable or disable a remote MCP OAuth client",
  description:
    "A disabled client cannot sign anyone in, and its existing grants stop refreshing.",
  request: {
    params: idParam,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({ enabled: z.boolean() }).strict(),
        },
      },
    },
  },
  responses: {
    200: jsonResponse("Updated client", clientSchema),
    403: jsonResponse("Forbidden", errorSchema),
    404: jsonResponse("Unknown client", errorSchema),
  },
});

const deleteRouteDef = createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "deleteMcpOAuthClient",
  tags: ["Instance"],
  summary: "Delete a remote MCP OAuth client and revoke its grants",
  request: { params: idParam },
  responses: {
    204: { description: "Deleted" },
    403: jsonResponse("Forbidden", errorSchema),
    404: jsonResponse("Unknown client", errorSchema),
  },
});

export const mcpOAuthAdminApi = apiRouter()
  .openapi(createRouteDef, async (c) => {
    await requireAdmin(c, "POST", BASE);
    const body = c.req.valid("json");
    let created: Awaited<ReturnType<typeof createClient>>;
    try {
      created = await createClient(body);
    } catch (error) {
      if (error instanceof ClientInputError)
        throw new HTTPException(400, { message: error.message });
      throw error;
    }
    await notifyAuditFailure(
      await auditMcpOAuth(db, "client_registered", {
        actor: requestAuditActor(c),
        entityType: "oauth_client",
        entityId: created.client.id,
        after: {
          clientName: created.client.clientName,
          redirectUris: created.client.redirectUris,
          isPublic: created.client.isPublic,
        },
      }),
    );
    return c.json(
      {
        client: toDto(created.client),
        ...(created.secret ? { secret: created.secret } : {}),
      },
      201,
    );
  })
  .openapi(listRouteDef, async (c) => {
    await requireAdmin(c, "GET", BASE);
    return c.json({ clients: (await listClients()).map(toDto) }, 200);
  })
  .openapi(patchRouteDef, async (c) => {
    await requireAdmin(c, "PATCH", `${BASE}/{id}`);
    const { id } = c.req.valid("param");
    const client = await setClientEnabled(id, c.req.valid("json").enabled);
    if (!client) throw new HTTPException(404, { message: "Not Found" });
    await notifyAuditFailure(
      await auditMcpOAuth(db, "client_updated", {
        actor: requestAuditActor(c),
        entityType: "oauth_client",
        entityId: id,
        after: { enabled: client.enabled },
      }),
    );
    return c.json(toDto(client), 200);
  })
  .openapi(deleteRouteDef, async (c) => {
    await requireAdmin(c, "DELETE", `${BASE}/{id}`);
    const { id } = c.req.valid("param");
    const actor = requestAuditActor(c);
    // One transaction under the client's exclusive row lock: issuance takes the shared lock, so
    // no grant can commit between this listing and the delete (it would orphan an enabled key).
    const result = await db.transaction(async (tx) => {
      if (!(await lockClient(tx, id, "update"))) return null;
      let auditFailed = false;
      let pendingActionAuditFailures = 0;
      for (const grantId of await listActiveGrantIdsForClient(tx, id)) {
        const r = await revokeGrantIn(tx, grantId, "admin", actor);
        auditFailed = auditFailed || r.auditFailed;
        pendingActionAuditFailures += r.pendingActionAuditFailures;
      }
      await deleteClient(id, tx);
      return { auditFailed, pendingActionAuditFailures };
    });
    if (!result) throw new HTTPException(404, { message: "Not Found" });
    await notifyAuditFailure(result.auditFailed);
    await reportPendingActionAuditFailures(result.pendingActionAuditFailures);
    await notifyAuditFailure(
      await auditMcpOAuth(db, "client_deleted", {
        actor,
        entityType: "oauth_client",
        entityId: id,
        after: { clientId: id },
      }),
    );
    return c.body(null, 204);
  });
