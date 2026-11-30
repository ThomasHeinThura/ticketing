import { createHmac } from "node:crypto";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { hitFixedWindow } from "../mcp-oauth/rate-limit.repository";
import { resolveAuthSecret } from "../utils/require-auth-secret";

/**
 * Cookie-session write ceiling (audit B2, #1323): 300 state-changing requests per session per
 * minute. API keys get 100 total requests per minute (DEFAULT_KEY_RATE_LIMIT_PER_MINUTE); a
 * person using the UI never sustains 5 writes a second, so this is 3x that and only stops a
 * runaway script or a stolen cookie. Reads are never counted.
 */
export const SESSION_WRITE_LIMIT = { windowMs: 60_000, max: 300 } as const;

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
export async function enforceSessionWriteLimit(c: Context): Promise<void> {
  const sessionId = (c.get("session") as { id?: string } | null)?.id;
  if (c.get("apiKey") || !sessionId || SAFE_METHODS.has(c.req.method)) return;
  const decision = await hitFixedWindow(
    "session_write",
    digest(sessionId),
    SESSION_WRITE_LIMIT.windowMs,
    SESSION_WRITE_LIMIT.max,
  ).catch(() => {
    throw new HTTPException(503, { message: "rate_limit_unavailable" });
  });
  if (decision.allowed) return;
  c.header("Retry-After", String(decision.retryAfterSeconds));
  throw new HTTPException(429, {
    message: `rate_limited: this session may make ${SESSION_WRITE_LIMIT.max} write requests per minute; retry in ${decision.retryAfterSeconds}s`,
  });
}
