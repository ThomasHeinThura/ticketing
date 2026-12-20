import type { Context, MiddlewareHandler } from "hono";

/**
 * Post-processes a parked idempotent `200` after the route's guards and strict terminal step.
 *
 * Register this before the route's ordinary reach/capability middleware. It calls `next()`
 * first, so the terminal strict-policy step is what consumes and serves the parked replay;
 * this middleware then revalidates the stored receipt against live authority and immutable
 * persisted evidence on the way back out. A refusal replaces the replay with the thrown error,
 * so the cached body is never disclosed after access narrowed. Leaving `c.res` untouched is
 * what preserves byte identity for a still-authorized exact retry.
 */
export type Parked200ReplayRevalidator = (
  c: Context,
  receipt: unknown,
) => Promise<void>;

export function revalidateParked200Replay(
  revalidate: Parked200ReplayRevalidator,
): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed"))
      return;

    try {
      const receipt = await c.res
        .clone()
        .json()
        .catch(() => undefined);
      await revalidate(c, receipt);
    } catch (error) {
      // Hono keeps the current response's headers when replacing `c.res` through the error
      // handler. Removing the marker by name keeps even a malformed-receipt refusal from
      // looking like a successful replay.
      c.header("idempotent-replayed");
      throw error;
    }
  };
}
