import {
  and,
  eq,
  inArray,
  isNull,
  lte,
  notInArray,
  or,
  type SQL,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import db from "../database";
import {
  oauthAccessTokenTable,
  oauthAuthCodeTable,
  oauthAuthorizationRequestTable,
  oauthClientTable,
  oauthGrantTable,
  oauthRefreshTokenTable,
  oauthStepUpTable,
} from "../database/schema";

const BATCH = 5000;
const MAX_BATCHES = 20;

/** Deletes rows matching `where` in bounded batches keyed on `key`; returns the count. */
async function deleteInBatches(
  table: Parameters<typeof db.delete>[0],
  key: PgColumn,
  where: SQL | undefined,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const ids = db.select({ id: key }).from(table).where(where).limit(BATCH);
    const rows = await db
      .delete(table)
      .where(inArray(key, ids))
      .returning({ id: key });
    total += rows.length;
    if (rows.length < BATCH) break;
  }
  return total;
}

/**
 * Removes transient OAuth state that can never be used again: expired authorization requests,
 * codes, step-ups and access tokens, and the refresh tokens of grants past their idle or
 * absolute expiry. A consumed refresh hash stays until its grant can no longer refresh, so
 * replay detection keeps working for the grant's whole life. Grants themselves are kept (they
 * are the connected-apps record).
 */
export async function purgeExpiredOAuthState(
  now: Date = new Date(),
): Promise<number> {
  const R = oauthRefreshTokenTable;
  const G = oauthGrantTable;
  const deadGrant = inArray(
    R.grantId,
    db
      .select({ id: G.id })
      .from(G)
      .where(
        or(lte(G.absoluteExpiresAt, now), lte(G.refreshIdleExpiresAt, now)),
      ),
  );
  const staleDcrCutoff = new Date(now.getTime() - 24 * 60 * 60_000);
  const clientsWithGrants = db.select({ clientId: G.clientId }).from(G);
  return (
    (await deleteInBatches(
      oauthAuthorizationRequestTable,
      oauthAuthorizationRequestTable.id,
      lte(oauthAuthorizationRequestTable.expiresAt, now),
    )) +
    (await deleteInBatches(
      oauthAuthCodeTable,
      oauthAuthCodeTable.codeHash,
      lte(oauthAuthCodeTable.expiresAt, now),
    )) +
    (await deleteInBatches(
      oauthStepUpTable,
      oauthStepUpTable.id,
      lte(oauthStepUpTable.expiresAt, now),
    )) +
    (await deleteInBatches(
      oauthAccessTokenTable,
      oauthAccessTokenTable.hash,
      lte(oauthAccessTokenTable.expiresAt, now),
    )) +
    (await deleteInBatches(R, R.hash, deadGrant)) +
    (await deleteInBatches(
      oauthClientTable,
      oauthClientTable.id,
      and(
        eq(oauthClientTable.createdVia, "dcr"),
        isNull(oauthClientTable.lastUsedAt),
        lte(oauthClientTable.createdAt, staleDcrCutoff),
        notInArray(oauthClientTable.id, clientsWithGrants),
      ),
    ))
  );
}
