import { and, count, desc, eq, sql } from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import { oauthClientTable } from "../database/schema";

export type OauthClient = typeof oauthClientTable.$inferSelect;

export async function findClient(id: string): Promise<OauthClient | null> {
  const [row] = await db
    .select()
    .from(oauthClientTable)
    .where(eq(oauthClientTable.id, id))
    .limit(1);
  return row ?? null;
}

/**
 * Row lock that serialises grant issuance (shared) against client deletion (exclusive), so a
 * grant can never commit after deletion has enumerated its grants. Null when the client is gone.
 */
export async function lockClient(
  executor: Executor,
  id: string,
  mode: "share" | "update",
): Promise<OauthClient | null> {
  const [row] = await executor
    .select()
    .from(oauthClientTable)
    .where(eq(oauthClientTable.id, id))
    .for(mode)
    .limit(1);
  return row ?? null;
}

export async function insertClient(
  input: {
    clientName: string;
    redirectUris: string[];
    isPublic: boolean;
    secretHash: string | null;
    createdVia?: "admin" | "dcr";
  },
  executor: Executor = db,
): Promise<OauthClient> {
  const [row] = await executor
    .insert(oauthClientTable)
    .values(input)
    .returning();
  if (!row) throw new Error("oauth client insert returned no row");
  return row;
}

/** Finds an existing enabled DCR client with the exact same name and redirect URIs. */
export async function findReusableDcrClient(
  executor: Executor,
  clientName: string,
  redirectUris: string[],
): Promise<OauthClient | null> {
  const [row] = await executor
    .select()
    .from(oauthClientTable)
    .where(
      and(
        eq(oauthClientTable.createdVia, "dcr"),
        eq(oauthClientTable.enabled, true),
        eq(oauthClientTable.clientName, clientName),
        eq(oauthClientTable.redirectUris, redirectUris),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Counts active + disabled DCR clients to bound table growth. */
export async function countDcrClients(executor: Executor): Promise<number> {
  const [row] = await executor
    .select({ value: count() })
    .from(oauthClientTable)
    .where(eq(oauthClientTable.createdVia, "dcr"));
  return Number(row?.value ?? 0);
}

/** Serializes concurrent DCR registrations so MAX_DCR_CLIENTS and reuse hold under READ COMMITTED. */
export async function lockDcrRegistration(
  executor: Executor = db,
): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('mcp_oauth_dcr_register'))`,
  );
}

export async function listClients(): Promise<OauthClient[]> {
  return db
    .select()
    .from(oauthClientTable)
    .orderBy(desc(oauthClientTable.createdAt));
}

export async function setClientEnabled(
  id: string,
  enabled: boolean,
): Promise<OauthClient | null> {
  const [row] = await db
    .update(oauthClientTable)
    .set({ enabled })
    .where(eq(oauthClientTable.id, id))
    .returning();
  return row ?? null;
}

/** Deleting a client cascades its grants, tokens, requests and codes. */
export async function deleteClient(
  id: string,
  executor: Executor = db,
): Promise<boolean> {
  const rows = await executor
    .delete(oauthClientTable)
    .where(eq(oauthClientTable.id, id))
    .returning({ id: oauthClientTable.id });
  return rows.length > 0;
}

export async function touchClient(id: string): Promise<void> {
  await db
    .update(oauthClientTable)
    .set({ lastUsedAt: new Date() })
    .where(eq(oauthClientTable.id, id));
}
