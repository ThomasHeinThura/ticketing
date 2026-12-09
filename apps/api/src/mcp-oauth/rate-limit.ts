import { createHmac } from "node:crypto";
import type { Context, MiddlewareHandler, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { clientIpForContext } from "../api-key/enforce";
import { rateLimitClientAddress } from "../identity/home-realm-rate-limit";
import { resolveAuthSecret } from "../utils/require-auth-secret";
import { hitFixedWindow } from "./rate-limit.repository";

/** The 10 per minute per address class every OAuth endpoint shares. */
export const OAUTH_IP_LIMIT = { windowMs: 60_000, max: 10 } as const;
/** Strict per-hour per-address bound on RFC 7591 dynamic client registration. */
export const OAUTH_DCR_IP_LIMIT = { windowMs: 3_600_000, max: 10 } as const;
/** The remote endpoint's own bound per access-token grant; charges no key read or write budget. */
export const MCP_TRANSPORT_LIMIT = { windowMs: 60_000, max: 600 } as const;
/** A client id is unauthenticated input, so this is only a coarse second bound. */
export const OAUTH_CLIENT_LIMIT = { windowMs: 60_000, max: 60 } as const;

export function digest(bucket: string, value: string): string {
  const secret = resolveAuthSecret(process.env.TASKDESK_AUTH_SECRET);
  if (!secret.ok) throw new Error("MCP OAuth limiter unavailable");
  return createHmac("sha256", secret.secret)
    .update(bucket)
    .update("\0")
    .update(value)
    .digest("hex");
}

function refuse(c: Context, retryAfterSeconds: number): never {
  c.header("Retry-After", String(retryAfterSeconds));
  throw new HTTPException(429, { message: "Too many requests" });
}

/**
 * Per-address limit for authorize, token and revoke. Without a trusted client address nothing
 * is charged: one shared "unknown address" bucket would let any caller lock everyone out.
 */
export const oauthIpRateLimit: MiddlewareHandler = async (
  c: Context,
  next: Next,
) => {
  const ip = clientIpForContext(c);
  if (ip) {
    const decision = await hitFixedWindow(
      "mcp_oauth_ip",
      digest("mcp_oauth_ip", rateLimitClientAddress(ip)),
      OAUTH_IP_LIMIT.windowMs,
      OAUTH_IP_LIMIT.max,
    ).catch(() => {
      throw new HTTPException(503, { message: "Service unavailable" });
    });
    if (!decision.allowed) refuse(c, decision.retryAfterSeconds);
  }
  await next();
};

/** Per-address limit for dynamic client registration (10/hour/IP, with shared fallback when IP is unknown). */
export const oauthDcrIpRateLimit: MiddlewareHandler = async (
  c: Context,
  next: Next,
) => {
  const ip = clientIpForContext(c);
  const key = ip ? rateLimitClientAddress(ip) : "unknown";
  const decision = await hitFixedWindow(
    "mcp_oauth_ip",
    digest("mcp_oauth_dcr_ip", key),
    OAUTH_DCR_IP_LIMIT.windowMs,
    OAUTH_DCR_IP_LIMIT.max,
  ).catch(() => {
    throw new HTTPException(503, { message: "Service unavailable" });
  });
  if (!decision.allowed) refuse(c, decision.retryAfterSeconds);
  await next();
};

/** Per-client bound for the token and revoke endpoints, charged once the client id is known. */
export async function chargeClientRateLimit(
  c: Context,
  clientId: string,
): Promise<void> {
  const decision = await hitFixedWindow(
    "mcp_oauth_client",
    digest("mcp_oauth_client", clientId),
    OAUTH_CLIENT_LIMIT.windowMs,
    OAUTH_CLIENT_LIMIT.max,
  ).catch(() => {
    throw new HTTPException(503, { message: "Service unavailable" });
  });
  if (!decision.allowed) refuse(c, decision.retryAfterSeconds);
}
