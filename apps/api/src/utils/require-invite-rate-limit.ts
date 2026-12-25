import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { consumeSharedAuthRateLimit } from "../auth/rate-limit-storage";

/**
 * The staff invitation limit, applied to
 * `POST /api/workspace/{id}/invitations` (retrofit plan §3, S6a row; R1).
 *
 * Uses the same Valkey-backed shared auth rate-limit coordinator as `auth.ts`
 * (`apps/api/src/auth/rate-limit-storage.ts`), falling back to bounded
 * per-replica memory when Valkey is unavailable, keyed by the signed-in user.
 */
const INVITE_RATE_RULE = { window: 60, max: 10 } as const;

export async function assertInviteRateLimitForUser(
  userId: string,
  options: { format?: "text" | "json" } = {},
) {
  if (!userId) throw new HTTPException(401, { message: "Unauthorized" });
  const decision = await consumeSharedAuthRateLimit(
    "invite",
    userId,
    INVITE_RATE_RULE,
  );
  if (!decision.allowed) {
    const retryAfter = String(decision.retryAfter ?? 60);
    if (options.format === "json") {
      throw new HTTPException(429, {
        res: new Response(
          JSON.stringify({
            code: "invitation_rate_limited",
            message: "Too many requests. Please try again later.",
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": retryAfter,
            },
          },
        ),
      });
    }
    throw new HTTPException(429, {
      res: new Response("Too many requests. Please try again later.", {
        status: 429,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Retry-After": retryAfter,
        },
      }),
    });
  }
}

export function requireInviteRateLimit() {
  return async (c: Context, next: Next) => {
    const key = c.get("userId") as string | undefined;
    if (!key) throw new HTTPException(401, { message: "Unauthorized" });
    await assertInviteRateLimitForUser(key);
    return next();
  };
}
