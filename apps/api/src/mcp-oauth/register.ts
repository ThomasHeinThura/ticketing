import { sql } from "drizzle-orm";
import type { Context } from "hono";
import { clientIpForContext } from "../api-key/enforce";
import db from "../database";
import { z } from "../openapi";
import { auditMcpOAuth, notifyAuditFailure } from "./audit";
import {
  countDcrClients,
  findReusableDcrClient,
  insertClient,
  type OauthClient,
} from "./client.repository";
import {
  hasControlCharacters,
  isRedirectUriAllowedByHosts,
} from "./redirect-uri";
import { lockMcpOAuthSettings } from "./settings";

export const MAX_DCR_CLIENTS = 200;

const SUPPORTED_GRANT_TYPES = new Set(["authorization_code", "refresh_token"]);
const SUPPORTED_RESPONSE_TYPES = new Set(["code"]);

/**
 * RFC 7591 client registration request body. Unknown metadata fields (`software_id`,
 * `client_uri`, `logo_uri`, `scope`, etc.) are accepted without failing validation because
 * real-world AI clients send them during discovery.
 */
export const dynamicRegisterSchema = z
  .object({
    redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(5),
    client_name: z
      .string()
      .max(100)
      .refine((v) => !hasControlCharacters(v), {
        message: "client_name must not contain control characters",
      })
      .optional(),
    token_endpoint_auth_method: z.string().max(64).optional(),
    grant_types: z.array(z.string().max(64)).min(1).max(10).optional(),
    response_types: z.array(z.string().max(64)).min(1).max(10).optional(),
  })
  .passthrough();

export type DynamicRegisterBody = z.infer<typeof dynamicRegisterSchema>;

function noStore(c: Context) {
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
}

function registerError(
  c: Context,
  error: "invalid_redirect_uri" | "invalid_client_metadata",
  description: string,
) {
  return c.json({ error, error_description: description }, 400);
}

function toRegisterResponse(client: OauthClient) {
  return {
    client_id: client.id,
    client_name: client.clientName,
    redirect_uris: client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none" as const,
    client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
  };
}

/**
 * `POST /api/oauth/register` (RFC 7591): registers a public, PKCE `S256`-only MCP OAuth
 * client when Remote MCP is active and every redirect URI matches `dcrAllowedHosts`.
 */
export async function handleDynamicRegister(
  c: Context,
  body: DynamicRegisterBody,
) {
  noStore(c);

  if (
    body.token_endpoint_auth_method !== undefined &&
    body.token_endpoint_auth_method !== "none"
  ) {
    return registerError(
      c,
      "invalid_client_metadata",
      "only public PKCE clients (token_endpoint_auth_method=none) are supported",
    );
  }
  if (
    body.grant_types !== undefined &&
    (!body.grant_types.includes("authorization_code") ||
      body.grant_types.some((g) => !SUPPORTED_GRANT_TYPES.has(g)))
  ) {
    return registerError(
      c,
      "invalid_client_metadata",
      "grant_types must be authorization_code (with optional refresh_token)",
    );
  }
  if (
    body.response_types !== undefined &&
    (!body.response_types.includes("code") ||
      body.response_types.some((r) => !SUPPORTED_RESPONSE_TYPES.has(r)))
  ) {
    return registerError(
      c,
      "invalid_client_metadata",
      "response_types must be code",
    );
  }

  const redirectUris = Array.from(new Set(body.redirect_uris));
  const rawName = body.client_name?.trim() ?? "";
  let fallbackHost = "MCP client";
  try {
    fallbackHost = new URL(redirectUris[0] ?? "").hostname || fallbackHost;
  } catch {
    return registerError(
      c,
      "invalid_redirect_uri",
      "redirect_uri is not a valid URL",
    );
  }
  const clientName = (rawName.length > 0 ? rawName : fallbackHost).slice(
    0,
    100,
  );

  let auditFailed = false;
  const result = await db.transaction(async (tx) => {
    const settings = await lockMcpOAuthSettings(tx, "share");
    if (!settings.enabled) return { kind: "disabled" as const };

    if (
      !redirectUris.every((uri) =>
        isRedirectUriAllowedByHosts(uri, settings.dcrAllowedHosts),
      )
    ) {
      return { kind: "invalid_redirect" as const };
    }

    // Serialize concurrent DCR inserts so MAX_DCR_CLIENTS and idempotent reuse hold under READ COMMITTED.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('mcp_oauth_dcr_register'))`,
    );

    const existing = await findReusableDcrClient(tx, clientName, redirectUris);
    if (existing) return { kind: "ok" as const, client: existing };

    if ((await countDcrClients(tx)) >= MAX_DCR_CLIENTS) {
      return { kind: "cap" as const };
    }

    const created = await insertClient(
      {
        clientName,
        redirectUris,
        isPublic: true,
        secretHash: null,
        createdVia: "dcr",
      },
      tx,
    );
    auditFailed = await auditMcpOAuth(tx, "client_registered", {
      actor: {
        actorId: null,
        actorType: "system",
        actorIp: clientIpForContext(c) ?? undefined,
      },
      entityType: "oauth_client",
      entityId: created.id,
      after: {
        createdVia: "dcr",
        clientName: created.clientName,
        redirectUris: created.redirectUris,
      },
    });
    return { kind: "ok" as const, client: created };
  });

  if (auditFailed) await notifyAuditFailure(auditFailed);

  if (result.kind === "disabled") return c.json({ message: "Not found" }, 404);
  if (result.kind === "invalid_redirect") {
    return registerError(
      c,
      "invalid_redirect_uri",
      "redirect_uri host is not allowed for dynamic registration",
    );
  }
  if (result.kind === "cap") {
    return c.json(
      {
        error: "temporarily_unavailable",
        error_description: "dynamic client registration limit reached",
      },
      503,
    );
  }
  return c.json(toRegisterResponse(result.client), 201);
}
