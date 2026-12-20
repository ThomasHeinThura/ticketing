import { and, eq, sql } from "drizzle-orm";
import db from "../database";
import {
  auditLogTable,
  customerProjectAccessTable,
  documentLinkTable,
  personTable,
  projectTable,
  stakeholderTable,
} from "../database/schema";

export type ProjectReplayRow = typeof projectTable.$inferSelect;
export type StakeholderReplayRow = typeof stakeholderTable.$inferSelect;
export type DocumentLinkReplayRow = typeof documentLinkTable.$inferSelect;
export type CustomerProjectAccessReplayRow =
  typeof customerProjectAccessTable.$inferSelect;
export type CustomerAccessTargetReplayRow = {
  organisationId: string | null;
};
export type ProjectMemberReplayPerson = {
  id: string;
  userId: string | null;
  side: string;
  active: boolean;
  organisationId: string;
};

export async function findProjectReplayRow(
  workspaceId: string,
  projectId: string,
): Promise<ProjectReplayRow | undefined> {
  const [row] = await db
    .select()
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return row;
}

/** Read the target person's current staff/workspace eligibility facts without taking a write lock. */
export async function findProjectMemberReplayPerson(
  personId: string,
): Promise<ProjectMemberReplayPerson | undefined> {
  const [row] = await db
    .select({
      id: personTable.id,
      userId: personTable.userId,
      side: personTable.side,
      active: personTable.active,
      organisationId: personTable.organisationId,
    })
    .from(personTable)
    .where(eq(personTable.id, personId))
    .limit(1);
  return row;
}

export async function findStakeholderReplayRow(
  projectId: string,
  stakeholderId: string,
): Promise<StakeholderReplayRow | undefined> {
  const [row] = await db
    .select()
    .from(stakeholderTable)
    .where(
      and(
        eq(stakeholderTable.id, stakeholderId),
        eq(stakeholderTable.projectId, projectId),
      ),
    )
    .limit(1);
  return row;
}

export async function findDocumentLinkReplayRow(
  projectId: string,
  documentLinkId: string,
): Promise<DocumentLinkReplayRow | undefined> {
  const [row] = await db
    .select()
    .from(documentLinkTable)
    .where(
      and(
        eq(documentLinkTable.id, documentLinkId),
        eq(documentLinkTable.projectId, projectId),
      ),
    )
    .limit(1);
  return row;
}

export async function findCustomerProjectAccessReplayRow(
  projectId: string,
  personId: string,
): Promise<CustomerProjectAccessReplayRow | undefined> {
  const [row] = await db
    .select()
    .from(customerProjectAccessTable)
    .where(
      and(
        eq(customerProjectAccessTable.projectId, projectId),
        eq(customerProjectAccessTable.personId, personId),
      ),
    )
    .limit(1);
  return row;
}

/** The live customer/project pair a customer-access write may target. */
export async function findCustomerAccessTargetReplayRow(
  workspaceId: string,
  projectId: string,
  personId: string,
): Promise<CustomerAccessTargetReplayRow | undefined> {
  const [row] = await db
    .select({ organisationId: projectTable.organisationId })
    .from(projectTable)
    .innerJoin(
      personTable,
      eq(personTable.organisationId, projectTable.organisationId),
    )
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
        eq(personTable.id, personId),
        eq(personTable.side, "customer"),
        eq(personTable.active, true),
        eq(personTable.isPlaceholder, false),
        sql`${projectTable.deletedAt} is null`,
        sql`${projectTable.archivedAt} is null`,
      ),
    )
    .limit(1);
  return row;
}

async function hasMembershipAuditTombstone(input: {
  workspaceId: string;
  projectId: string;
  personId: string;
  beforeGranted: boolean;
}): Promise<boolean> {
  const [row] = await db
    .select({ id: auditLogTable.id })
    .from(auditLogTable)
    .where(
      and(
        eq(auditLogTable.workspaceId, input.workspaceId),
        eq(auditLogTable.projectId, input.projectId),
        eq(auditLogTable.action, "membership.changed"),
        eq(auditLogTable.entityType, "membership"),
        eq(auditLogTable.entityId, input.personId),
        sql`(${auditLogTable.before}->>'granted') = ${input.beforeGranted ? "true" : "false"}`,
        sql`(${auditLogTable.after}->>'granted') = ${input.beforeGranted ? "false" : "true"}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

export function hasCustomerAccessAuditTombstone(input: {
  workspaceId: string;
  projectId: string;
  personId: string;
}): Promise<boolean> {
  return hasMembershipAuditTombstone({ ...input, beforeGranted: true });
}

export async function hasProjectMemberAuditTombstone(input: {
  workspaceId: string;
  projectId: string;
  personId: string;
}): Promise<boolean> {
  const [row] = await db
    .select({ id: auditLogTable.id })
    .from(auditLogTable)
    .where(
      and(
        eq(auditLogTable.workspaceId, input.workspaceId),
        eq(auditLogTable.projectId, input.projectId),
        eq(auditLogTable.action, "membership.changed"),
        eq(auditLogTable.entityType, "membership"),
        eq(auditLogTable.entityId, input.personId),
        sql`(${auditLogTable.after}->>'change') = 'removed'`,
        sql`(${auditLogTable.after}->>'granted') = 'false'`,
        sql`(${auditLogTable.after}->>'scopeId') = ${input.projectId}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

export type ProjectMemberAdditionReplayEvidence = {
  actorId: string | null;
  actorType: string;
};

/** Newest operation-bound evidence for a direct project-member join/addition. */
export async function findProjectMemberAdditionReplayEvidence(input: {
  workspaceId: string;
  projectId: string;
  personId: string;
}): Promise<ProjectMemberAdditionReplayEvidence | undefined> {
  const [row] = await db
    .select({
      actorId: auditLogTable.actorId,
      actorType: auditLogTable.actorType,
    })
    .from(auditLogTable)
    .where(
      and(
        eq(auditLogTable.workspaceId, input.workspaceId),
        eq(auditLogTable.projectId, input.projectId),
        eq(auditLogTable.action, "membership.changed"),
        eq(auditLogTable.entityType, "membership"),
        eq(auditLogTable.entityId, input.personId),
        sql`(${auditLogTable.after}->>'change') = 'added'`,
        sql`(${auditLogTable.after}->>'granted') = 'true'`,
        sql`(${auditLogTable.after}->>'scopeId') = ${input.projectId}`,
        sql`(${auditLogTable.after}->>'role') = 'project-member'`,
      ),
    )
    .orderBy(sql`${auditLogTable.seq} desc`)
    .limit(1);
  return row;
}

export type ProjectMemberRemovalReplayEvidence = {
  actorId: string | null;
  actorType: string;
  beforeRole: string | null;
};

/** Newest operation-bound removal evidence for one direct project membership. */
export async function findProjectMemberRemovalReplayEvidence(input: {
  workspaceId: string;
  projectId: string;
  personId: string;
}): Promise<ProjectMemberRemovalReplayEvidence | undefined> {
  const [row] = await db
    .select({
      actorId: auditLogTable.actorId,
      actorType: auditLogTable.actorType,
      beforeRole: sql<string | null>`${auditLogTable.before}->>'role'`,
    })
    .from(auditLogTable)
    .where(
      and(
        eq(auditLogTable.workspaceId, input.workspaceId),
        eq(auditLogTable.projectId, input.projectId),
        eq(auditLogTable.action, "membership.changed"),
        eq(auditLogTable.entityType, "membership"),
        eq(auditLogTable.entityId, input.personId),
        sql`(${auditLogTable.after}->>'change') = 'removed'`,
        sql`(${auditLogTable.after}->>'granted') = 'false'`,
        sql`(${auditLogTable.after}->>'scopeId') = ${input.projectId}`,
      ),
    )
    .orderBy(sql`${auditLogTable.seq} desc`)
    .limit(1);
  return row;
}
