import { and, eq, sql } from "drizzle-orm";
import type { Transaction } from "../../database/executor";
import { importSourceConnectionTable } from "../../database/schema-imports";

export async function loadSourceCreateReplayConnection(
  tx: Transaction,
  sourceId: string,
  workspaceId: string,
) {
  const [row] = await tx
    .select({
      id: importSourceConnectionTable.id,
      workspaceId: importSourceConnectionTable.workspaceId,
      pluginId: importSourceConnectionTable.pluginId,
      name: importSourceConnectionTable.name,
      configJson: sql<string>`${importSourceConnectionTable.config}::text`,
      hasCredential: sql<boolean>`${importSourceConnectionTable.credentialCiphertext} IS NOT NULL`,
      readOnly: importSourceConnectionTable.readOnly,
      createdAt: importSourceConnectionTable.createdAt,
    })
    .from(importSourceConnectionTable)
    .where(
      and(
        eq(importSourceConnectionTable.id, sourceId),
        eq(importSourceConnectionTable.workspaceId, workspaceId),
      ),
    )
    .for("share")
    .limit(1);
  return row ?? null;
}
