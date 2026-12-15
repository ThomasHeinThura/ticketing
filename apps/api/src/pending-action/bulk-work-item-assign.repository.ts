import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type db from "../database";
import { schema } from "../database";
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
): Promise<BulkAssignTarget | undefined> {
  const [row] = await executor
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
      ),
    )
    .limit(1);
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
 * `findPersonUser` plus the tenant gate the bulk-assign request summary needs: the person
 * must hold a membership on the workspace, its organisation, or one of the workspace's
 * projects. Without it a cross-tenant `assigneeId` would resolve anyway and the stored
 * summary would carry a name the requester has no reach to. `undefined` means "unknown or
 * out of scope" -- the caller then records the id without a name.
 */
export async function findScopedPersonUser(
  executor: typeof db | PendingActionTransaction,
  personId: string,
  scope: { workspaceId: string; organisationId: string },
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
    .innerJoin(
      schema.membershipTable,
      eq(schema.membershipTable.personId, schema.personTable.id),
    )
    .leftJoin(
      schema.projectTable,
      and(
        eq(schema.projectTable.id, schema.membershipTable.scopeId),
        eq(schema.projectTable.workspaceId, scope.workspaceId),
      ),
    )
    .where(
      and(
        eq(schema.personTable.id, personId),
        or(
          and(
            eq(schema.membershipTable.scope, "workspace"),
            eq(schema.membershipTable.scopeId, scope.workspaceId),
          ),
          and(
            eq(schema.membershipTable.scope, "organisation"),
            eq(schema.membershipTable.scopeId, scope.organisationId),
          ),
          and(
            eq(schema.membershipTable.scope, "project"),
            isNotNull(schema.projectTable.id),
          ),
        ),
      ),
    )
    .limit(1);
  return row;
}
