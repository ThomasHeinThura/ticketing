import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

export const isPersonalSettingsPath = (path: string): boolean =>
  path === "/api/me/settings" ||
  path === "/api/me/settings/" ||
  path.startsWith("/api/me/settings/workspaces/");

export const withPrivateNoStore = (response: Response): Response => {
  try {
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  const cloned = new Response(response.body, response);
  cloned.headers.set("Cache-Control", "private, no-store");
  return cloned;
};

type CacheControlNext = () => Promise<unknown>;

/** Personal settings must never be shared across browser or workspace-state changes. The
 * middleware is first in each settings route so validation and denial responses receive the
 * same directive as success responses. `c.header` clones a finalized response when needed. */
export const privateNoStoreCacheControl = async (
  c: Context,
  next: CacheControlNext,
): Promise<Response | undefined> => {
  try {
    const res = await next();
    if (res instanceof Response) return withPrivateNoStore(res);
  } catch (err) {
    // Compose-level error handlers can be outside this router in a single-handler match. For
    // public HTTP errors the server error handler is exactly `err.getResponse()`, so returning
    // the same response here preserves that contract while adding the cache directive.
    if (err instanceof HTTPException && err.status < 500) {
      return withPrivateNoStore(err.getResponse());
    }
    throw err;
  }
  c.header("Cache-Control", "private, no-store");
};
