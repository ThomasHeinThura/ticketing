import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import { projectTable } from "../database/schema";
import { callerReach } from "../utils/caller-reach";
import {
  assertCallerHasCapability,
  capabilityCredential,
} from "../utils/require-workspace-capability";

export type AuthorisedMoveProject = {
  id: string;
  workspaceId: string;
  organisationId: string | null;
};

export type AuthorisedMoveTarget = AuthorisedMoveProject;

async function authoriseMoveProject(
  c: Context,
  userId: string,
  workspaceId: string,
  projectId: string,
  capabilities: readonly ("work_item:create" | "work_item:update")[],
  notFoundMessage: string,
): Promise<AuthorisedMoveProject> {
  const [project] = await db
    .select({
      id: projectTable.id,
      workspaceId: projectTable.workspaceId,
      organisationId: projectTable.organisationId,
    })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
      ),
    )
    .limit(1);
  const notFound = new HTTPException(404, { message: notFoundMessage });
  if (!project) throw notFound;
  const reach = await callerReach(c, userId);
  const reachRow = {
    projectId: project.id,
    workspaceId: project.workspaceId,
    organisationId: project.organisationId,
  };
  if (!(await reach.reaches(reachRow))) throw notFound;
  for (const capability of capabilities) {
    if (!(await reach.can(capability, reachRow)))
      throw new HTTPException(403, { message: "Insufficient permissions" });
    await assertCallerHasCapability(
      workspaceId,
      userId,
      capability,
      capabilityCredential(c.get("apiKey")),
    );
  }
  return project;
}

/**
 * Decides whether the caller may move work INTO `targetProjectId` (`RH-12`: reach and capability
 * on BOTH projects; the source side is decided by `requireWorkItemReach` +
 * `requireWorkspaceCapability("work_item:update")` on the route).
 *
 * Answers, in order:
 * - a missing, deleted, archived, other-workspace or unreachable target is one and the same 404
 *   ("Target project not found"), so the route is no oracle for another tenant's or a hidden
 *   project's existence;
 * - a reachable target where the caller lacks `work_item:create` or `work_item:update` is 403;
 * - an API key must also hold the capability in its stored scope.
 */
export function authoriseMoveTarget(
  c: Context,
  userId: string,
  workspaceId: string,
  targetProjectId: string,
): Promise<AuthorisedMoveTarget> {
  return authoriseMoveProject(
    c,
    userId,
    workspaceId,
    targetProjectId,
    ["work_item:create", "work_item:update"],
    "Target project not found",
  );
}

/**
 * The source half of the same authority decision, for a parked replay whose keyed item has already
 * moved away. Reach remains a hidden-project 404 and the missing `work_item:update` grant a 403,
 * exactly as the original route-level source decision answered.
 */
export function authoriseMoveSourceOnReplay(
  c: Context,
  userId: string,
  workspaceId: string,
  sourceProjectId: string,
): Promise<AuthorisedMoveProject> {
  return authoriseMoveProject(
    c,
    userId,
    workspaceId,
    sourceProjectId,
    ["work_item:update"],
    "Source project not found",
  );
}
