import { and, eq, isNull } from "drizzle-orm";
import db from "../database";
import { projectTable } from "../database/schema";

export type ProjectReader = Pick<typeof db, "select">;

export async function findActiveProjectRecord(
  id: string,
  workspaceId: string,
  options?: {
    tx?: ProjectReader;
    lock?: "share" | "update";
  },
) {
  const reader = options?.tx ?? db;
  const query = reader
    .select({
      id: projectTable.id,
      archivedAt: projectTable.archivedAt,
    })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, id),
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.deletedAt),
      ),
    );
  const [project] = await (options?.lock
    ? query.for(options.lock)
    : query
  ).limit(1);
  return project;
}
