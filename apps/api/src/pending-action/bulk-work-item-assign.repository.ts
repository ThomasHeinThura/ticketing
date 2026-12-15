import { and, eq, isNull } from "drizzle-orm";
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
