import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import db from "../database";
import { oauthAuthorizationRequestTable } from "../database/schema";
import { AUTH_REQUEST_TTL_MS } from "./config";
import { lockMcpOAuthSettings } from "./settings";
import { CURRENT_MCP_TOOL_CATALOG_VERSION } from "./tool-catalog";

export type AuthorizationRequest =
  typeof oauthAuthorizationRequestTable.$inferSelect;

const T = oauthAuthorizationRequestTable;

type InsertAuthorizationRequestInput = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  state: string | null;
  now?: Date;
};

/**
 * Inserts under the settings row's shared lock: the kill switch either commits first, so
 * this returns null, or waits for this insert and deletes the pending request before consent.
 * `feature.mcp` remains the enabled guard's endpoint gate; it is not the settings lock's
 * serialization point.
 */
export async function insertEnabledAuthorizationRequest(
  input: InsertAuthorizationRequestInput,
): Promise<{ id: string } | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const settings = await lockMcpOAuthSettings(tx, "share");
    if (!settings.enabled) return null;
    const [row] = await tx
      .insert(T)
      .values({
        clientId: input.clientId,
        redirectUri: input.redirectUri,
        codeChallenge: input.codeChallenge,
        resource: input.resource,
        toolCatalogVersion: CURRENT_MCP_TOOL_CATALOG_VERSION,
        state: input.state,
        expiresAt: new Date(now.getTime() + AUTH_REQUEST_TTL_MS),
      })
      .returning({ id: T.id });
    if (!row) throw new Error("authorization request insert returned no row");
    return row;
  });
}

/** Null when unknown, expired or already used. */
export async function findAuthorizationRequest(
  id: string,
  now: Date = new Date(),
): Promise<AuthorizationRequest | null> {
  const [row] = await db
    .select()
    .from(T)
    .where(and(eq(T.id, id), isNull(T.consumedAt), gt(T.expiresAt, now)))
    .limit(1);
  return row ?? null;
}

/**
 * Binds the request to the first signed-in user in one conditional update; the same user may
 * bind again, any other user is refused (two tabs, two accounts, one request id).
 */
export async function bindAuthorizationRequest(
  id: string,
  userId: string,
  now: Date = new Date(),
): Promise<"bound" | "already_bound_other_user" | "not_found"> {
  const rows = await db
    .update(T)
    .set({ boundUserId: sql`COALESCE(${T.boundUserId}, ${userId})` })
    .where(
      and(
        eq(T.id, id),
        isNull(T.consumedAt),
        gt(T.expiresAt, now),
        or(isNull(T.boundUserId), eq(T.boundUserId, userId)),
      ),
    )
    .returning({ id: T.id });
  if (rows.length > 0) return "bound";
  return (await findAuthorizationRequest(id, now))
    ? "already_bound_other_user"
    : "not_found";
}
