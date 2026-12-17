import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  findActiveProjectRecord,
  type ProjectReader,
} from "./active-project.repository";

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
  const project = await findActiveProjectRecord(id, workspaceId, options);

  if (!project) {
    throw new HTTPException(404, { message: "Project not found" });
  }
  if (!options?.allowArchived && project.archivedAt !== null) {
    throw new HTTPException(409, { message: "Project is archived" });
  }
}

/** Cached writes still require a project that exists in the caller's workspace. */
export function requireLiveProjectOnReplay(
  parameter: "id" | "projectId" = "id",
): MiddlewareHandler<{ Variables: { workspaceId: string } }> {
  return async (c, next) => {
    await next();
    if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed"))
      return;
    const projectId = c.req.param(parameter);
    if (!projectId)
      throw new HTTPException(404, { message: "Project not found" });
    await requireActiveProject(projectId, c.get("workspaceId"), {
      allowArchived: true,
    });
  };
}
