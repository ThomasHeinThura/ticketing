import { and, desc, eq, gt, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { Executor } from "../database/executor";
import {
  apikeyTable,
  notificationTable,
  oauthAccessTokenTable,
  oauthAuthCodeTable,
  oauthAuthorizationRequestTable,
  oauthClientTable,
  oauthGrantTable,
  oauthRefreshTokenTable,
  oauthStepUpTable,
  personTable,
  userTable,
} from "../database/schema";

export type AuthCodeRow = typeof oauthAuthCodeTable.$inferSelect;
export type GrantRow = typeof oauthGrantTable.$inferSelect;
export type GrantRevokeReason = NonNullable<GrantRow["revokedReason"]>;

/* ------------------------------ authorization codes ------------------------------ */

/**
 * Marks the request used, only for the user it is bound to and only while it is fresh and
 * unused. Null means the request cannot be turned into a code.
 */
export async function consumeAuthorizationRequest(
  executor: Executor,
  input: { requestId: string; userId: string; now: Date },
) {
  const T = oauthAuthorizationRequestTable;
  const [row] = await executor
    .update(T)
    .set({ consumedAt: input.now })
    .where(
      and(
        eq(T.id, input.requestId),
        eq(T.boundUserId, input.userId),
        isNull(T.consumedAt),
        gt(T.expiresAt, input.now),
      ),
    )
    .returning();
  return row ?? null;
}

export async function insertAuthCode(
  executor: Executor,
  row: typeof oauthAuthCodeTable.$inferInsert,
): Promise<void> {
  await executor.insert(oauthAuthCodeTable).values(row);
}

/** Deleting is the redemption: a code can never be presented twice, right or wrong. */
export async function deleteAuthCode(
  executor: Executor,
  codeHash: string,
): Promise<AuthCodeRow | null> {
  const [row] = await executor
    .delete(oauthAuthCodeTable)
    .where(eq(oauthAuthCodeTable.codeHash, codeHash))
    .returning();
  return row ?? null;
}

/** A write-consent proof, already spent: one row per approval, bound to person, client and set. */
export async function insertUsedStepUp(
  executor: Executor,
  row: {
    personId: string;
    clientId: string;
    capabilitiesHash: string;
    now: Date;
    expiresAt: Date;
  },
): Promise<string> {
  const [created] = await executor
    .insert(oauthStepUpTable)
    .values({
      personId: row.personId,
      clientId: row.clientId,
      capabilitiesHash: row.capabilitiesHash,
      expiresAt: row.expiresAt,
      usedAt: row.now,
    })
    .returning({ id: oauthStepUpTable.id });
  if (!created) throw new Error("oauth step-up insert returned no row");
  return created.id;
}

/** True only for a spent, unexpired step-up recorded for exactly this person, client and set. */
export async function stepUpMatches(
  executor: Executor,
  input: {
    id: string;
    personId: string;
    clientId: string;
    capabilitiesHash: string;
    now: Date;
  },
): Promise<boolean> {
  const [row] = await executor
    .select({ id: oauthStepUpTable.id })
    .from(oauthStepUpTable)
    .where(
      and(
        eq(oauthStepUpTable.id, input.id),
        eq(oauthStepUpTable.personId, input.personId),
        eq(oauthStepUpTable.clientId, input.clientId),
        eq(oauthStepUpTable.capabilitiesHash, input.capabilitiesHash),
        isNotNull(oauthStepUpTable.usedAt),
        gt(oauthStepUpTable.expiresAt, input.now),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/* ---------------------------------- grants ---------------------------------- */

export async function insertGrant(
  executor: Executor,
  row: typeof oauthGrantTable.$inferInsert,
): Promise<void> {
  await executor.insert(oauthGrantTable).values(row);
}

export async function insertRefreshToken(
  executor: Executor,
  row: typeof oauthRefreshTokenTable.$inferInsert,
): Promise<void> {
  await executor.insert(oauthRefreshTokenTable).values(row);
}

export async function insertAccessToken(
  executor: Executor,
  row: typeof oauthAccessTokenTable.$inferInsert,
): Promise<void> {
  await executor.insert(oauthAccessTokenTable).values(row);
}

export async function pruneExpiredAccessTokens(
  executor: Executor,
  grantId: string,
  now: Date,
): Promise<void> {
  await executor
    .delete(oauthAccessTokenTable)
    .where(
      and(
        eq(oauthAccessTokenTable.grantId, grantId),
        lt(oauthAccessTokenTable.expiresAt, now),
      ),
    );
}

export type RefreshLookup = {
  tokenConsumedAt: Date | null;
  grant: GrantRow;
  ownerUserId: string | null;
  keyEnabled: boolean | null;
  keyExpiresAt: Date | null;
};

/** The presented refresh token's row with its grant, owner user and key state. */
export async function findRefreshWithGrant(
  executor: Executor,
  hash: string,
): Promise<RefreshLookup | null> {
  const [row] = await executor
    .select({
      tokenConsumedAt: oauthRefreshTokenTable.consumedAt,
      grant: oauthGrantTable,
      ownerUserId: personTable.userId,
      keyEnabled: apikeyTable.enabled,
      keyExpiresAt: apikeyTable.expiresAt,
    })
    .from(oauthRefreshTokenTable)
    .innerJoin(
      oauthGrantTable,
      eq(oauthGrantTable.id, oauthRefreshTokenTable.grantId),
    )
    .innerJoin(personTable, eq(personTable.id, oauthGrantTable.personId))
    .innerJoin(apikeyTable, eq(apikeyTable.id, oauthGrantTable.apiKeyId))
    .where(eq(oauthRefreshTokenTable.hash, hash))
    .limit(1);
  return row ?? null;
}

/**
 * One atomic statement: only an unconsumed token is marked consumed. A concurrent second use
 * (or any replay) updates zero rows, which the caller treats as reuse.
 */
export async function consumeRefreshToken(
  executor: Executor,
  hash: string,
  now: Date,
): Promise<boolean> {
  const rows = await executor
    .update(oauthRefreshTokenTable)
    .set({ consumedAt: now })
    .where(
      and(
        eq(oauthRefreshTokenTable.hash, hash),
        isNull(oauthRefreshTokenTable.consumedAt),
      ),
    )
    .returning({ hash: oauthRefreshTokenTable.hash });
  return rows.length > 0;
}

export async function touchGrant(
  executor: Executor,
  grantId: string,
  input: { idleExpiresAt: Date; now: Date },
): Promise<void> {
  await executor
    .update(oauthGrantTable)
    .set({
      refreshIdleExpiresAt: input.idleExpiresAt,
      lastUsedAt: input.now,
    })
    .where(eq(oauthGrantTable.id, grantId));
}

/** Revokes once; null when the grant was already revoked or does not exist. */
export async function markGrantRevoked(
  executor: Executor,
  grantId: string,
  reason: GrantRevokeReason,
  now: Date,
) {
  const [row] = await executor
    .update(oauthGrantTable)
    .set({ revokedAt: now, revokedReason: reason })
    .where(
      and(eq(oauthGrantTable.id, grantId), isNull(oauthGrantTable.revokedAt)),
    )
    .returning();
  return row ?? null;
}

export async function deleteAccessTokensForGrant(
  executor: Executor,
  grantId: string,
): Promise<void> {
  await executor
    .delete(oauthAccessTokenTable)
    .where(eq(oauthAccessTokenTable.grantId, grantId));
}

/** The grant a presented access or refresh token belongs to (RFC 7009 revocation). */
export async function findGrantByTokenHash(
  executor: Executor,
  kind: "access" | "refresh",
  hash: string,
): Promise<GrantRow | null> {
  const [row] =
    kind === "access"
      ? await executor
          .select({ grant: oauthGrantTable })
          .from(oauthAccessTokenTable)
          .innerJoin(
            oauthGrantTable,
            eq(oauthGrantTable.id, oauthAccessTokenTable.grantId),
          )
          .where(eq(oauthAccessTokenTable.hash, hash))
          .limit(1)
      : await executor
          .select({ grant: oauthGrantTable })
          .from(oauthRefreshTokenTable)
          .innerJoin(
            oauthGrantTable,
            eq(oauthGrantTable.id, oauthRefreshTokenTable.grantId),
          )
          .where(eq(oauthRefreshTokenTable.hash, hash))
          .limit(1);
  return row?.grant ?? null;
}

export async function listActiveGrantIdsForClient(
  executor: Executor,
  clientId: string,
): Promise<string[]> {
  const rows = await executor
    .select({ id: oauthGrantTable.id })
    .from(oauthGrantTable)
    .where(
      and(
        eq(oauthGrantTable.clientId, clientId),
        isNull(oauthGrantTable.revokedAt),
      ),
    );
  return rows.map((row) => row.id);
}

/** The grant a hidden OAuth key belongs to, or null for any other key. */
export async function findGrantIdByApiKey(
  executor: Executor,
  apiKeyId: string,
): Promise<string | null> {
  const [row] = await executor
    .select({ id: oauthGrantTable.id })
    .from(oauthGrantTable)
    .where(eq(oauthGrantTable.apiKeyId, apiKeyId))
    .limit(1);
  return row?.id ?? null;
}

export async function findGrant(
  executor: Executor,
  grantId: string,
): Promise<GrantRow | null> {
  const [row] = await executor
    .select()
    .from(oauthGrantTable)
    .where(eq(oauthGrantTable.id, grantId))
    .limit(1);
  return row ?? null;
}

/* ------------------------------ reuse notification ------------------------------ */

/** The owner of a person row and every active staff administrator, as notification targets. */
export async function listReuseNotificationTargets(
  executor: Executor,
  ownerPersonId: string,
): Promise<Array<{ userId: string; personId: string; owner: boolean }>> {
  const [owner] = await executor
    .select({ userId: personTable.userId, personId: personTable.id })
    .from(personTable)
    .where(eq(personTable.id, ownerPersonId))
    .limit(1);
  const admins = await executor
    .selectDistinct({ userId: userTable.id, personId: personTable.id })
    .from(userTable)
    .innerJoin(
      personTable,
      and(
        eq(personTable.userId, userTable.id),
        eq(personTable.side, "staff"),
        eq(personTable.active, true),
      ),
    )
    .where(eq(userTable.role, "admin"));
  const targets = new Map<
    string,
    { userId: string; personId: string; owner: boolean }
  >();
  for (const admin of admins)
    targets.set(admin.personId, { ...admin, owner: false });
  if (owner?.userId)
    targets.set(owner.personId, {
      userId: owner.userId,
      personId: owner.personId,
      owner: true,
    });
  return [...targets.values()];
}

export async function insertReuseNotifications(
  executor: Executor,
  input: {
    targets: Array<{ userId: string; personId: string; owner: boolean }>;
    grantId: string;
    clientName: string;
    now: Date;
  },
): Promise<void> {
  if (input.targets.length === 0) return;
  // Existing private-notice shapes the inbox already authorises: the owner gets a person
  // notice, every other administrator an instance alert (resource "singleton").
  await executor
    .insert(notificationTable)
    .values(
      input.targets.map(({ userId, personId, owner }) => ({
        userId,
        personId,
        eventId: `mcp-oauth-reuse:${input.grantId}`,
        title: "A connected app was signed out",
        content: `A refresh token for "${input.clientName}" was used twice, so its access was revoked.`,
        type: "security_alert",
        eventData: {
          kind: "mcp_oauth_refresh_reuse",
          grantId: input.grantId,
          clientName: input.clientName,
        },
        resourceId: owner ? personId : "singleton",
        resourceType: owner ? "person" : "instance",
        createdAt: input.now,
        updatedAt: input.now,
      })),
    )
    .onConflictDoNothing();
}

/** A person's live grants with the client name and the key's stored capability statements. */
export async function listLiveGrantsForPerson(
  executor: Executor,
  personId: string,
  now: Date,
  caps: { absoluteSec: number; refreshIdleSec: number },
) {
  return executor
    .select({
      id: oauthGrantTable.id,
      clientName: oauthClientTable.clientName,
      permissions: apikeyTable.permissions,
      lastUsedAt: oauthGrantTable.lastUsedAt,
      createdAt: oauthGrantTable.createdAt,
    })
    .from(oauthGrantTable)
    .innerJoin(
      oauthClientTable,
      eq(oauthClientTable.id, oauthGrantTable.clientId),
    )
    .innerJoin(apikeyTable, eq(apikeyTable.id, oauthGrantTable.apiKeyId))
    .where(
      and(
        eq(oauthGrantTable.personId, personId),
        isNull(oauthGrantTable.revokedAt),
        gt(oauthGrantTable.absoluteExpiresAt, now),
        gt(oauthGrantTable.refreshIdleExpiresAt, now),
        eq(apikeyTable.enabled, true),
        // Instance caps an owner has lowered since issue apply to live grants too.
        gt(
          oauthGrantTable.createdAt,
          new Date(now.getTime() - caps.absoluteSec * 1000),
        ),
        gt(
          sql`coalesce(${oauthGrantTable.lastUsedAt}, ${oauthGrantTable.createdAt})`,
          new Date(now.getTime() - caps.refreshIdleSec * 1000),
        ),
      ),
    )
    .orderBy(desc(oauthGrantTable.createdAt));
}
