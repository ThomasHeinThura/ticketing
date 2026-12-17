import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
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

export async function findAuthorizationRequestClientId(
  executor: Executor,
  input: { requestId: string; userId: string },
): Promise<string | null> {
  const [row] = await executor
    .select({ clientId: oauthAuthorizationRequestTable.clientId })
    .from(oauthAuthorizationRequestTable)
    .where(
      and(
        eq(oauthAuthorizationRequestTable.id, input.requestId),
        eq(oauthAuthorizationRequestTable.boundUserId, input.userId),
      ),
    )
    .limit(1);
  return row?.clientId ?? null;
}

/**
 * Marks the request used, only for the user and client it is bound to and only while it is
 * fresh and unused. Null means the request cannot be turned into a code.
 */
export async function consumeAuthorizationRequest(
  executor: Executor,
  input: { requestId: string; userId: string; clientId: string; now: Date },
) {
  const T = oauthAuthorizationRequestTable;
  const [row] = await executor
    .update(T)
    .set({ consumedAt: input.now })
    .where(
      and(
        eq(T.id, input.requestId),
        eq(T.boundUserId, input.userId),
        eq(T.clientId, input.clientId),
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

/** Reads the owner of a code without locking or consuming it. */
export async function findAuthCodeUserId(
  executor: Executor,
  codeHash: string,
): Promise<string | null> {
  const [row] = await executor
    .select({ userId: oauthAuthCodeTable.userId })
    .from(oauthAuthCodeTable)
    .where(eq(oauthAuthCodeTable.codeHash, codeHash))
    .limit(1);
  return row?.userId ?? null;
}

/** Share-locks the user and person rows; see the lock-order note in `exchangeAuthCode`. */
export async function lockOwnerShared(
  executor: Executor,
  userId: string,
): Promise<void> {
  await executor
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .for("share");
  await executor
    .select({ id: personTable.id })
    .from(personTable)
    .where(eq(personTable.userId, userId))
    .orderBy(asc(personTable.id))
    .for("share");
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

/**
 * Drops a user's unredeemed codes and open authorization requests. A code minted before a
 * password reset or sign-out-everywhere must not become a fresh grant after it.
 */
export async function deletePendingAuthorizationsForUser(
  executor: Executor,
  userId: string,
): Promise<void> {
  // Requests first: the DELETE waits on an in-flight issuer's row lock, so the code DELETE
  // after it sees that issuer's committed code. A later issuer finds no request to consume.
  await executor
    .delete(oauthAuthorizationRequestTable)
    .where(eq(oauthAuthorizationRequestTable.boundUserId, userId));
  await executor
    .delete(oauthAuthCodeTable)
    .where(eq(oauthAuthCodeTable.userId, userId));
}

/** Instance-wide variant for the kill switch and revoke-all: no code or open request survives. */
export async function deleteAllPendingAuthorizations(
  executor: Executor,
): Promise<void> {
  // Same order as the per-user delete: requests first, so a later issuer finds none to consume.
  await executor.delete(oauthAuthorizationRequestTable);
  await executor.delete(oauthAuthCodeTable);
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
    .where(
      and(eq(oauthGrantTable.id, grantId), isNull(oauthGrantTable.revokedAt)),
    );
}

/** Row lock on a grant; take it after the grant's api key lock (key before grant everywhere). */
export async function lockGrant(
  executor: Executor,
  grantId: string,
): Promise<GrantRow | null> {
  const [row] = await executor
    .select()
    .from(oauthGrantTable)
    .where(eq(oauthGrantTable.id, grantId))
    .for("update");
  return row ?? null;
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
    )
    .orderBy(oauthGrantTable.id);
  return rows.map((row) => row.id);
}

export async function listActiveGrantIdsForPerson(
  executor: Executor,
  personId: string,
): Promise<string[]> {
  const rows = await executor
    .select({ id: oauthGrantTable.id })
    .from(oauthGrantTable)
    .where(
      and(
        eq(oauthGrantTable.personId, personId),
        isNull(oauthGrantTable.revokedAt),
      ),
    )
    .orderBy(oauthGrantTable.id);
  return rows.map((row) => row.id);
}

export async function findUserIdForPerson(
  executor: Executor,
  personId: string,
): Promise<string | null> {
  const [row] = await executor
    .select({ userId: personTable.userId })
    .from(personTable)
    .where(eq(personTable.id, personId))
    .limit(1);
  return row?.userId ?? null;
}

export async function listPersonIdsForUser(
  executor: Executor,
  userId: string,
): Promise<string[]> {
  const rows = await executor
    .select({ id: personTable.id })
    .from(personTable)
    .where(eq(personTable.userId, userId));
  return rows.map((row) => row.id);
}

export async function listActiveGrantIds(
  executor: Executor,
): Promise<string[]> {
  const rows = await executor
    .select({ id: oauthGrantTable.id })
    .from(oauthGrantTable)
    .where(isNull(oauthGrantTable.revokedAt))
    .orderBy(oauthGrantTable.id);
  return rows.map((row) => row.id);
}

/**
 * Active grants for the admin list: client and person names, never a token or key. A cap the
 * owner lowered applies to grants that already exist, so the expiry shown is the effective one.
 */
export async function listActiveGrantsForAdmin(
  executor: Executor,
  caps: { absoluteSec: number; refreshIdleSec: number },
) {
  const now = new Date();
  const absoluteAt = sql`least(${oauthGrantTable.absoluteExpiresAt}, ${oauthGrantTable.createdAt} + ${caps.absoluteSec} * interval '1 second')`;
  const idleAt = sql`coalesce(${oauthGrantTable.lastUsedAt}, ${oauthGrantTable.createdAt}) + ${caps.refreshIdleSec} * interval '1 second'`;
  return executor
    .select({
      id: oauthGrantTable.id,
      clientName: oauthClientTable.clientName,
      personName: userTable.name,
      personEmail: userTable.email,
      createdAt: oauthGrantTable.createdAt,
      lastUsedAt: oauthGrantTable.lastUsedAt,
      absoluteExpiresAt: absoluteAt.mapWith(oauthGrantTable.absoluteExpiresAt),
    })
    .from(oauthGrantTable)
    .innerJoin(
      oauthClientTable,
      eq(oauthClientTable.id, oauthGrantTable.clientId),
    )
    .innerJoin(personTable, eq(personTable.id, oauthGrantTable.personId))
    .leftJoin(userTable, eq(userTable.id, personTable.userId))
    .where(
      and(
        isNull(oauthGrantTable.revokedAt),
        sql`${absoluteAt} > ${now}`,
        gt(oauthGrantTable.refreshIdleExpiresAt, now),
        sql`${idleAt} > ${now}`,
      ),
    )
    .orderBy(desc(oauthGrantTable.createdAt))
    .limit(200);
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
