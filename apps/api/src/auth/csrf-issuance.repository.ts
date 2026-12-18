import { randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { dbNowUtc } from "../utils/db-time";

const ISSUE_WINDOW_MS = 30_000;
const ISSUE_ROW_RETENTION_MS = 60_000;
const CSRF_ISSUE_LOCK_NAMESPACE = 0x43535246;

export async function getOrCreateCsrfIssuanceSeed(
  identifier: string,
): Promise<{ seed: string; issuedAt: number; now: number }> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '750ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '3s'`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(
        ${CSRF_ISSUE_LOCK_NAMESPACE}, hashtext(${identifier})
      )`);
      const clock = await tx.execute(sql`SELECT clock_timestamp() AS now`);
      const databaseNow = clock.rows[0]?.now;
      if (!(databaseNow instanceof Date) && typeof databaseNow !== "string")
        throw new Error("CSRF issuer clock unavailable");
      const now = new Date(databaseNow).getTime();
      const existing = await tx
        .select({ value: schema.verificationTable.value })
        .from(schema.verificationTable)
        .where(
          and(
            eq(schema.verificationTable.identifier, identifier),
            gt(schema.verificationTable.expiresAt, new Date(now)),
          ),
        )
        .limit(1);
      const existingIssuedAt = Number(existing[0]?.value.split(".")[0]);
      if (
        existing[0] &&
        now - existingIssuedAt >= 0 &&
        now - existingIssuedAt < ISSUE_WINDOW_MS
      )
        return { seed: existing[0].value, issuedAt: existingIssuedAt, now };
      await tx
        .delete(schema.verificationTable)
        .where(eq(schema.verificationTable.identifier, identifier));
      const seed = `${now}.${randomBytes(16).toString("base64url")}`;
      await tx.insert(schema.verificationTable).values({
        identifier,
        value: seed,
        expiresAt: new Date(now + ISSUE_ROW_RETENTION_MS),
      });
      return { seed, issuedAt: now, now };
    });
  } catch {
    throw new HTTPException(503, { message: "CSRF issuer unavailable" });
  }
}

export async function hasActiveCsrfSession(
  sessionId: string,
  userId: string,
  audience: "agent" | "customer",
): Promise<boolean> {
  const [active] = await db
    .select({ id: schema.sessionTable.id })
    .from(schema.sessionTable)
    .where(
      and(
        eq(schema.sessionTable.id, sessionId),
        eq(schema.sessionTable.userId, userId),
        eq(schema.sessionTable.portal, audience),
        gt(schema.sessionTable.expiresAt, dbNowUtc()),
        isNull(schema.sessionTable.impersonatedBy),
      ),
    )
    .limit(1);
  return active !== undefined;
}
