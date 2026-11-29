import { desc, eq } from "drizzle-orm";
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

export async function insertClient(input: {
  clientName: string;
  redirectUris: string[];
  isPublic: boolean;
  secretHash: string | null;
}): Promise<OauthClient> {
  const [row] = await db.insert(oauthClientTable).values(input).returning();
  if (!row) throw new Error("oauth client insert returned no row");
  return row;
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
