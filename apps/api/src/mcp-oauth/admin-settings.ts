import { HTTPException } from "hono/http-exception";
import { requestAuditActor } from "../audit/controllers/audit-read-common";
import db from "../database";
import { apiRouter, createRoute, jsonResponse, z } from "../openapi";
import {
  lockPendingActionLifecycle,
  reportPendingActionAuditFailures,
} from "../pending-action/lifecycle-invalidation";
import { mcpFeatureEnabled } from "../utils/mcp-feature-enabled";
import { retryDatabaseDeadlock } from "../utils/retry-database-deadlock";
import { requireAdmin } from "./admin";
import { auditMcpOAuth, notifyAuditFailure } from "./audit";
import { MCP_OAUTH_DEFAULTS } from "./config";
import { listActiveGrantsForAdmin } from "./grant.repository";
import { normalizeDcrHostPattern } from "./redirect-uri";
import { revokeAllGrantsForInstanceIn } from "./revoke-all";
import { lockMcpOAuthSettings, readMcpOAuthSettings } from "./settings";
import { updateMcpOAuthSettingsRow } from "./settings.repository";

const BASE = "/api/instance/mcp";

const errorSchema = z.object({ message: z.string() });
const settingsSchema = z.object({
  enabled: z.boolean(),
  allowedOrigins: z.array(z.string()),
  dcrAllowedHosts: z.array(z.string()),
  accessTtlSec: z.number().int(),
  refreshIdleSec: z.number().int(),
  absoluteSec: z.number().int(),
  featureMcpEnabled: z.boolean(),
  maxima: z.object({
    accessTtlSec: z.number().int(),
    refreshIdleSec: z.number().int(),
    absoluteSec: z.number().int(),
  }),
});
const grantSchema = z.object({
  id: z.string(),
  clientName: z.string(),
  personName: z.string().nullable(),
  personEmail: z.string().nullable(),
  createdAt: z.string().datetime(),
  lastUsedAt: z.string().datetime().nullable(),
  absoluteExpiresAt: z.string().datetime(),
});

/** An unreadable row is a 503, never fabricated defaults the form could save over real values. */
async function readSettingsOr503() {
  try {
    return await readMcpOAuthSettings();
  } catch {
    throw new HTTPException(503, { message: "Settings unavailable" });
  }
}

async function settingsDto() {
  return {
    ...(await readSettingsOr503()),
    featureMcpEnabled: await mcpFeatureEnabled(),
    maxima: { ...MCP_OAUTH_DEFAULTS },
  };
}

/** An https origin only: no path, query, fragment or userinfo. Returns null when not one. */
function httpsOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

const getSettingsRoute = createRoute({
  method: "get",
  path: "/oauth-settings",
  operationId: "getMcpOAuthSettings",
  tags: ["Instance"],
  summary: "Read the remote MCP OAuth settings",
  responses: {
    200: jsonResponse("Settings", settingsSchema),
    403: jsonResponse("Forbidden", errorSchema),
    503: jsonResponse("Settings unavailable", errorSchema),
  },
});

const patchSettingsRoute = createRoute({
  method: "patch",
  path: "/oauth-settings",
  operationId: "updateMcpOAuthSettings",
  tags: ["Instance"],
  summary: "Update the remote MCP OAuth settings",
  description:
    "Turning remote MCP off revokes every grant in the same transaction. Lifetime caps may be lowered, never raised above the defaults (422). Allowed origins must be https origins (422).",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              enabled: z.boolean(),
              allowedOrigins: z.array(z.string().max(2048)).max(50),
              dcrAllowedHosts: z.array(z.string().max(253)).max(50),
              accessTtlSec: z.number().int().min(1),
              refreshIdleSec: z.number().int().min(1),
              absoluteSec: z.number().int().min(1),
            })
            .partial()
            .strict(),
        },
      },
    },
  },
  responses: {
    200: jsonResponse("Updated settings", settingsSchema),
    403: jsonResponse("Forbidden", errorSchema),
    409: jsonResponse("feature.mcp is off", errorSchema),
    422: jsonResponse("A cap or origin is not allowed", errorSchema),
    503: jsonResponse("Settings unavailable", errorSchema),
  },
});

const listGrantsRoute = createRoute({
  method: "get",
  path: "/grants",
  operationId: "listMcpOAuthGrants",
  tags: ["Instance"],
  summary: "List active remote MCP connected apps",
  responses: {
    200: jsonResponse("Grants", z.object({ grants: z.array(grantSchema) })),
    403: jsonResponse("Forbidden", errorSchema),
    503: jsonResponse("Settings unavailable", errorSchema),
  },
});

const revokeAllRoute = createRoute({
  method: "post",
  path: "/revoke-all",
  operationId: "revokeAllMcpOAuthGrants",
  tags: ["Instance"],
  summary: "Revoke every connected app on the instance",
  responses: {
    200: jsonResponse("Revoked", z.object({ revoked: z.number().int() })),
    403: jsonResponse("Forbidden", errorSchema),
  },
});

export const mcpOAuthSettingsApi = apiRouter()
  .openapi(getSettingsRoute, async (c) => {
    await requireAdmin(c, "GET", `${BASE}/oauth-settings`);
    return c.json(await settingsDto(), 200);
  })
  .openapi(patchSettingsRoute, async (c) => {
    await requireAdmin(c, "PATCH", `${BASE}/oauth-settings`);
    const body = c.req.valid("json");
    if (Object.keys(body).length === 0)
      throw new HTTPException(422, { message: "Nothing to update" });
    for (const key of [
      "accessTtlSec",
      "refreshIdleSec",
      "absoluteSec",
    ] as const) {
      const value = body[key];
      if (value !== undefined && value > MCP_OAUTH_DEFAULTS[key])
        throw new HTTPException(422, {
          message: `${key} cannot exceed ${MCP_OAUTH_DEFAULTS[key]}`,
        });
    }
    let allowedOrigins: string[] | undefined;
    if (body.allowedOrigins) {
      allowedOrigins = [];
      for (const value of body.allowedOrigins) {
        const origin = httpsOrigin(value);
        if (!origin)
          throw new HTTPException(422, {
            message: "Allowed origins must be https origins without a path",
          });
        if (!allowedOrigins.includes(origin)) allowedOrigins.push(origin);
      }
    }
    let dcrAllowedHosts: string[] | undefined;
    if (body.dcrAllowedHosts) {
      dcrAllowedHosts = [];
      for (const value of body.dcrAllowedHosts) {
        const host = normalizeDcrHostPattern(value);
        if (!host)
          throw new HTTPException(422, {
            message:
              "Allowed redirect domains must be valid hostnames, *.domain.tld wildcards, or loopback hosts",
          });
        if (!dcrAllowedHosts.includes(host)) dcrAllowedHosts.push(host);
      }
    }
    if (body.enabled === true && !(await mcpFeatureEnabled()))
      throw new HTTPException(409, { message: "feature.mcp is off" });
    const actor = requestAuditActor(c);
    // The setting and the kill-switch revocation commit together, so switching back on can
    // never revive a grant that was live when it was switched off.
    const result = await retryDatabaseDeadlock(() =>
      db.transaction(async (tx) => {
        // Read under the exclusive lock so the audit before-snapshot cannot be stale.
        const previous = await lockMcpOAuthSettings(tx, "update");
        if (
          (body.refreshIdleSec !== undefined &&
            body.refreshIdleSec !== previous.refreshIdleSec) ||
          (body.absoluteSec !== undefined &&
            body.absoluteSec !== previous.absoluteSec)
        )
          await lockPendingActionLifecycle(tx);
        await updateMcpOAuthSettingsRow(tx, {
          ...body,
          allowedOrigins,
          dcrAllowedHosts,
        });
        const revoked =
          body.enabled === false
            ? await revokeAllGrantsForInstanceIn(tx, "kill_switch", actor)
            : {
                count: 0,
                auditFailures: 0,
                pendingActionAuditFailures: 0,
              };
        const auditFailed = await auditMcpOAuth(tx, "settings_updated", {
          actor,
          entityType: "oauth_settings",
          entityId: "singleton",
          after: {
            previous,
            changes: {
              ...body,
              ...(allowedOrigins ? { allowedOrigins } : {}),
              ...(dcrAllowedHosts ? { dcrAllowedHosts } : {}),
            },
            grantsRevoked: revoked.count,
          },
        });
        return {
          auditFailures: revoked.auditFailures,
          pendingActionAuditFailures: revoked.pendingActionAuditFailures,
          auditFailed,
        };
      }),
    );
    await notifyAuditFailure(result.auditFailures > 0 || result.auditFailed);
    await reportPendingActionAuditFailures(result.pendingActionAuditFailures);
    return c.json(await settingsDto(), 200);
  })
  .openapi(listGrantsRoute, async (c) => {
    await requireAdmin(c, "GET", `${BASE}/grants`);
    const rows = await listActiveGrantsForAdmin(db, await readSettingsOr503());
    return c.json(
      {
        grants: rows.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
          lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
          absoluteExpiresAt: row.absoluteExpiresAt.toISOString(),
        })),
      },
      200,
    );
  })
  .openapi(revokeAllRoute, async (c) => {
    await requireAdmin(c, "POST", `${BASE}/revoke-all`);
    const actor = requestAuditActor(c);
    const result = await db.transaction(async (tx) => {
      const revoked = await revokeAllGrantsForInstanceIn(tx, "admin", actor);
      const auditFailed = await auditMcpOAuth(tx, "grants_revoked_all", {
        actor,
        entityType: "oauth_settings",
        entityId: "singleton",
        after: { revoked: revoked.count },
      });
      return { ...revoked, auditFailed };
    });
    await notifyAuditFailure(result.auditFailures > 0 || result.auditFailed);
    await reportPendingActionAuditFailures(result.pendingActionAuditFailures);
    return c.json({ revoked: result.count }, 200);
  });
