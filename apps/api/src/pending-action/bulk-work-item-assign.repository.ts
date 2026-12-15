import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type db from "../database";
import { schema } from "../database";
import {
  loadProjectAncestorIds,
  lockProjectHierarchy,
} from "../project/hierarchy.repository";
import { rosterWhere } from "../work-item/assignee-eligibility";
import { WORK_ITEM_HIERARCHY_LOCK_NAMESPACE } from "../work-item/hierarchy-lock";
import type { PendingActionTransaction } from "./service";

export type BulkAssignTarget = {
  id: string;
  key: string;
  title: string;
  workspaceId: string;
  projectId: string;
  projectName: string;
  projectOrganisationId: string | null;
  version: number;
};

export async function findBulkAssignTarget(
  executor: typeof db | PendingActionTransaction,
  workspaceId: string,
  key: string,
  options?: { lock?: boolean },
): Promise<BulkAssignTarget | undefined> {
  const query = executor
    .select({
      id: schema.workItemTable.id,
      key: schema.workItemTable.key,
      title: schema.workItemTable.title,
      workspaceId: schema.workItemTable.workspaceId,
      projectId: schema.workItemTable.projectId,
      projectName: schema.projectTable.name,
      projectOrganisationId: schema.projectTable.organisationId,
      version: schema.workItemTable.version,
    })
    .from(schema.workItemTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.projectTable.id, schema.workItemTable.projectId),
    )
    .where(
      and(
        eq(schema.workItemTable.key, key),
        eq(schema.workItemTable.workspaceId, workspaceId),
        isNull(schema.workItemTable.deletedAt),
        isNull(schema.workItemTable.archivedAt),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.projectTable.archivedAt),
      ),
    );
  const [row] = await (options?.lock
    ? query.for("update", { of: schema.workItemTable })
    : query
  ).limit(1);
  return row;
}

export type BulkAssignReadTarget = {
  id: string;
  key: string;
  workspaceId: string;
  projectId: string;
  organisationId: string | null;
};

/** Live targets behind a stored bulk-assign summary; the read-path reach guard compares
 * this count against the stored key list (a deleted/archived target shrinks the result
 * and the caller redacts rather than naming what is gone). */
export async function findBulkAssignReadTargets(
  executor: typeof db | PendingActionTransaction,
  keys: readonly string[],
): Promise<BulkAssignReadTarget[]> {
  if (!keys.length) return [];
  return executor
    .select({
      id: schema.workItemTable.id,
      key: schema.workItemTable.key,
      workspaceId: schema.workItemTable.workspaceId,
      projectId: schema.workItemTable.projectId,
      organisationId: schema.projectTable.organisationId,
    })
    .from(schema.workItemTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.projectTable.id, schema.workItemTable.projectId),
    )
    .where(
      and(
        inArray(schema.workItemTable.key, keys as string[]),
        isNull(schema.workItemTable.deletedAt),
        isNull(schema.workItemTable.archivedAt),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.projectTable.archivedAt),
      ),
    );
}

/**
 * Acquire project-level locks before any `work_item` row lock (matching `move-work-item.ts`'s
 * project-before-item lock order) and serialize against workspace project reparenting
 * (`lockProjectHierarchy`) and work-item hierarchy moves (`WORK_ITEM_HIERARCHY_LOCK_NAMESPACE`)
 * so inherited project-lead authority and subtree moves cannot race or deadlock with approval.
 */
export async function lockBulkAssignProjects(
  tx: PendingActionTransaction,
  workspaceId: string,
  projectIds: readonly string[],
) {
  await lockProjectHierarchy(tx, workspaceId);
  const uniqueIds = [...new Set(projectIds)].sort();
  if (uniqueIds.length === 0) return;
  for (const projectId of uniqueIds) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${WORK_ITEM_HIERARCHY_LOCK_NAMESPACE}, hashtext(${projectId}))`,
    );
  }
  await tx
    .select({ id: schema.projectTable.id })
    .from(schema.projectTable)
    .where(
      and(
        eq(schema.projectTable.workspaceId, workspaceId),
        inArray(schema.projectTable.id, uniqueIds),
      ),
    )
    .orderBy(asc(schema.projectTable.id))
    .for("share");
}

export async function hasActiveWorkspaceMembership(
  executor: typeof db | PendingActionTransaction,
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: schema.workspaceUserTable.id })
    .from(schema.workspaceUserTable)
    .where(
      and(
        eq(schema.workspaceUserTable.userId, userId),
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export async function findWorkspaceOrganisationId(
  executor: typeof db | PendingActionTransaction,
  workspaceId: string,
): Promise<string | undefined> {
  const [row] = await executor
    .select({ organisationId: schema.workspaceTable.organisationId })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, workspaceId));
  return row?.organisationId;
}

export async function findPersonUser(
  executor: typeof db | PendingActionTransaction,
  personId: string,
): Promise<{ userId: string | null; name: string } | undefined> {
  const [row] = await executor
    .select({
      userId: schema.personTable.userId,
      name: schema.userTable.name,
    })
    .from(schema.personTable)
    .innerJoin(
      schema.userTable,
      eq(schema.userTable.id, schema.personTable.userId),
    )
    .where(eq(schema.personTable.id, personId))
    .limit(1);
  return row;
}

/**
 * `findPersonUser` plus the target-project roster gate: the person must be an assignable
 * staff member on at least one of the batch's target projects (or their ancestor projects).
 * `undefined` means "unknown or off-roster" -- the caller then records/renders `name: null`.
 */
export async function findRosteredPersonUser(
  executor: typeof db | PendingActionTransaction,
  personId: string,
  workspaceId: string,
  projectIds: readonly string[],
): Promise<{ userId: string | null; name: string } | undefined> {
  const uniqueProjectIds = [...new Set(projectIds)];
  if (uniqueProjectIds.length === 0) return undefined;
  const ancestorLists = await Promise.all(
    uniqueProjectIds.map((projectId) =>
      loadProjectAncestorIds(executor, workspaceId, projectId),
    ),
  );
  const rosterProjectIds = [
    ...new Set([...uniqueProjectIds, ...ancestorLists.flat()]),
  ];
  const [row] = await executor
    .select({
      userId: schema.personTable.userId,
      name: schema.userTable.name,
    })
    .from(schema.personTable)
    .innerJoin(
      schema.userTable,
      eq(schema.userTable.id, schema.personTable.userId),
    )
    .innerJoin(
      schema.membershipTable,
      eq(schema.membershipTable.personId, schema.personTable.id),
    )
    .where(
      and(rosterWhere(rosterProjectIds), eq(schema.personTable.id, personId)),
    )
    .limit(1);
  return row;
}

export async function lockPendingActionRequester(
  tx: PendingActionTransaction,
  requesterPersonId: string,
) {
  const [requester] = await tx
    .select({
      userId: schema.personTable.userId,
      active: schema.personTable.active,
      actorName: schema.userTable.name,
      banned: schema.userTable.banned,
      role: schema.userTable.role,
      side: schema.personTable.side,
    })
    .from(schema.personTable)
    .innerJoin(
      schema.userTable,
      eq(schema.userTable.id, schema.personTable.userId),
    )
    .where(eq(schema.personTable.id, requesterPersonId))
    .for("update")
    .limit(1);
  return requester;
}
