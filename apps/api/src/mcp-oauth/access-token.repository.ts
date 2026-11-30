import { eq } from "drizzle-orm";
import db from "../database";
import {
  apiKeyExtensionTable,
  apikeyTable,
  oauthAccessTokenTable,
  oauthGrantTable,
  personTable,
  userTable,
} from "../database/schema";

/** One joined read: access token, its grant, the grant key and the owner's current state. */
export async function findAccessTokenContext(hash: string) {
  const [row] = await db
    .select({
      tokenExpiresAt: oauthAccessTokenTable.expiresAt,
      grant: oauthGrantTable,
      keyEnabled: apikeyTable.enabled,
      keyExpiresAt: apikeyTable.expiresAt,
      keyDisabledAt: apiKeyExtensionTable.disabledAt,
      ownerUserId: personTable.userId,
      personActive: personTable.active,
      personSide: personTable.side,
      banned: userTable.banned,
    })
    .from(oauthAccessTokenTable)
    .innerJoin(
      oauthGrantTable,
      eq(oauthGrantTable.id, oauthAccessTokenTable.grantId),
    )
    .innerJoin(apikeyTable, eq(apikeyTable.id, oauthGrantTable.apiKeyId))
    .leftJoin(
      apiKeyExtensionTable,
      eq(apiKeyExtensionTable.apikeyId, apikeyTable.id),
    )
    .innerJoin(personTable, eq(personTable.id, oauthGrantTable.personId))
    .leftJoin(userTable, eq(userTable.id, personTable.userId))
    .where(eq(oauthAccessTokenTable.hash, hash))
    .limit(1);
  return row;
}

/** The grant key's own row (state and frozen capability subset). */
export async function findKeyRow(keyId: string) {
  const [key] = await db
    .select()
    .from(apikeyTable)
    .where(eq(apikeyTable.id, keyId))
    .limit(1);
  return key;
}
