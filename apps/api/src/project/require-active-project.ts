import { and, eq, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import { projectTable } from "../database/schema";

type ProjectReader = Pick<typeof db, "select">;

/**
 * Shared existence check for issue #25's project sub-resource routes (stakeholders,
 * milestones, prerequisites, document links). `workspaceAccess.fromProject()`
 * (`utils/workspace-access-middleware.ts`) only resolves reach -- its own `"project"`
 * lookup case carries no `isNull(deletedAt)` filter, so a soft-deleted project is still
 * reachable through it. Every existing project mutation controller (`archive-project.ts`,
 * `update-project.ts`, `delete-project.ts`) re-checks existence and excludes a
 * soft-deleted row itself; this is that same check, shared so ~16 new sub-resource
 * controllers don't each reimplement it.
 */
export async function requireActiveProject(
  id: string,
  workspaceId: string,
  options?: {
    allowArchived?: boolean;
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

  if (!project) {
    throw new HTTPException(404, { message: "Project not found" });
  }
  if (!options?.allowArchived && project.archivedAt !== null) {
    throw new HTTPException(409, { message: "Project is archived" });
  }
}
