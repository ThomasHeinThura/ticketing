import { createHmac } from "node:crypto";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { hitFixedWindow } from "../mcp-oauth/rate-limit.repository";
import { resolveAuthSecret } from "../utils/require-auth-secret";

/**
 * Cookie-session write ceiling (audit B2, #1323), per session per minute, matching the retained
 * contract in safety-and-runtime.md: portal writes 60, agent (staff) writes 300. Only stops a
 * runaway script or a stolen cookie. Every POST/PUT/PATCH/DELETE is counted (POST searches
 * included); GET/HEAD/OPTIONS are not.
 */
export const SESSION_WRITE_LIMIT = { windowMs: 60_000, max: 300 } as const;
export const PORTAL_SESSION_WRITE_LIMIT = {
  windowMs: 60_000,
  max: 60,
} as const;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function digest(sessionId: string): string {
  const secret = resolveAuthSecret(process.env.TASKDESK_AUTH_SECRET);
  if (!secret.ok) throw new Error("Session write limiter unavailable");
  return createHmac("sha256", secret.secret)
    .update("session_write\0")
    .update(sessionId)
    .digest("hex");
}

/** Charges one write against the caller's session; API-key requests are limited elsewhere. */
export async function enforceSessionWriteLimit(
  c: Context,
  portal = false,
): Promise<void> {
  const sessionId = (c.get("session") as { id?: string } | null)?.id;
  if (c.get("apiKey") || !sessionId || SAFE_METHODS.has(c.req.method)) return;
  const limit = portal ? PORTAL_SESSION_WRITE_LIMIT : SESSION_WRITE_LIMIT;
  const decision = await Promise.resolve()
    .then(() =>
      hitFixedWindow(
        "session_write",
        digest(sessionId),
        limit.windowMs,
        limit.max,
      ),
    )
    .catch(() => {
      throw new HTTPException(503, { message: "rate_limit_unavailable" });
    });
  if (decision.allowed) return;
  c.header("Retry-After", String(decision.retryAfterSeconds));
  throw new HTTPException(429, {
    message: `rate_limited: this session may make ${limit.max} write requests per minute; retry in ${decision.retryAfterSeconds}s`,
  });
}
