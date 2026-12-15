import { CLOSED_STATE_GROUPS } from "@taskdesk/domain";
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  sql,
} from "drizzle-orm";
import type db from "../database";
import {
  membershipTable,
  personTable,
  projectTable,
  roleTable,
  stateTable,
  stateTemplateTable,
  userTable,
  workItemTable,
} from "../database/schema";
import { projectNotDeletedClause } from "./assert-work-item-live";
import { rosterWhere } from "./assignee-eligibility";

export type DbOrTx =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Load an active, non-deleted work item whose enclosing project is also live. */
export async function findActiveWorkItemForAssign(
  executor: DbOrTx,
  key: string,
) {
  const [item] = await executor
    .select({
      id: workItemTable.id,
      key: workItemTable.key,
      workspaceId: workItemTable.workspaceId,
      projectId: workItemTable.projectId,
      assigneeId: workItemTable.assigneeId,
      version: workItemTable.version,
    })
    .from(workItemTable)
    .innerJoin(projectTable, eq(workItemTable.projectId, projectTable.id))
    .where(
      and(
        eq(workItemTable.key, key),
        isNull(workItemTable.archivedAt),
        isNull(workItemTable.deletedAt),
        isNull(projectTable.archivedAt),
        isNull(projectTable.deletedAt),
      ),
    )
    .limit(1);
  return item;
}

/** Load an active, non-deleted work item for clearing its assignee. */
export async function findActiveWorkItemForUnassign(
  executor: DbOrTx,
  key: string,
) {
  return executor.query.workItemTable.findFirst({
    where: and(
      eq(workItemTable.key, key),
      isNull(workItemTable.archivedAt),
      isNull(workItemTable.deletedAt),
    ),
  });
}

/** Re-read current assignee and scope after a conditional CAS update matches zero rows. */
export async function findWorkItemAssignmentScopeById(
  executor: DbOrTx,
  id: string,
) {
  const [current] = await executor
    .select({
      assigneeId: workItemTable.assigneeId,
      projectId: workItemTable.projectId,
      workspaceId: workItemTable.workspaceId,
    })
    .from(workItemTable)
    .where(eq(workItemTable.id, id))
    .limit(1);
  return current;
}

/** Atomically assign or clear `work_item.assignee_id` only if the expected holder, liveness, and project constraints still match. */
export async function updateWorkItemAssigneeIfMatch(
  tx: DbOrTx,
  input: {
    id: string;
    workspaceId: string;
    projectId: string;
    expectedAssigneeId: string | null;
    expectedVersion?: number;
    nextAssigneeId: string | null;
    now: Date;
  },
) {
  const [updated] = await tx
    .update(workItemTable)
    .set({
      assigneeId: input.nextAssigneeId,
      // Atomic increment avoids lost-update version regressions across concurrent writers.
      version: sql`${workItemTable.version} + 1`,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(workItemTable.id, input.id),
        eq(workItemTable.workspaceId, input.workspaceId),
        eq(workItemTable.projectId, input.projectId),
        input.expectedAssigneeId === null
          ? isNull(workItemTable.assigneeId)
          : eq(workItemTable.assigneeId, input.expectedAssigneeId),
        input.expectedVersion !== undefined
          ? eq(workItemTable.version, input.expectedVersion)
          : undefined,
        isNull(workItemTable.deletedAt),
        isNull(workItemTable.archivedAt),
        projectNotDeletedClause,
      ),
    )
    .returning({
      key: workItemTable.key,
      version: workItemTable.version,
    });
  return updated;
}

/** Load active staff candidates on the project roster (including ancestor projects). */
export async function listActiveProjectRosterCandidates(
  executor: DbOrTx,
  rosterProjectIds: string[],
) {
  return executor
    .select({
      scopeId: membershipTable.scopeId,
      personId: membershipTable.personId,
      roleName: roleTable.name,
      roleRank: roleTable.rank,
      name: userTable.name,
    })
    .from(membershipTable)
    .innerJoin(personTable, eq(personTable.id, membershipTable.personId))
    .innerJoin(roleTable, eq(roleTable.id, membershipTable.roleId))
    .leftJoin(userTable, eq(userTable.id, personTable.userId))
    .where(and(rosterWhere(rosterProjectIds), eq(personTable.active, true)));
}

/** Count open assigned work items per person across the caller's readable projects in the workspace. */
export async function countOpenAssignedWorkItemsByPerson(
  executor: DbOrTx,
  input: {
    workspaceId: string;
    assigneeIds: readonly string[];
    readableProjectIds?: readonly string[];
  },
) {
  if (
    input.assigneeIds.length === 0 ||
    (input.readableProjectIds !== undefined &&
      input.readableProjectIds.length === 0)
  ) {
    return [];
  }

  return executor
    .select({ assigneeId: workItemTable.assigneeId, open: count() })
    .from(workItemTable)
    .innerJoin(stateTable, eq(stateTable.id, workItemTable.stateId))
    .innerJoin(
      stateTemplateTable,
      eq(stateTemplateTable.id, stateTable.stateTemplateId),
    )
    .where(
      and(
        isNotNull(workItemTable.assigneeId),
        inArray(workItemTable.assigneeId, [...input.assigneeIds]),
        eq(workItemTable.workspaceId, input.workspaceId),
        ...(input.readableProjectIds !== undefined
          ? [inArray(workItemTable.projectId, [...input.readableProjectIds])]
          : []),
        isNull(workItemTable.archivedAt),
        isNull(workItemTable.deletedAt),
        notInArray(stateTemplateTable.group, [...CLOSED_STATE_GROUPS]),
      ),
    )
    .groupBy(workItemTable.assigneeId);
}
