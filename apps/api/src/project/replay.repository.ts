import { and, eq, isNull, sql } from "drizzle-orm";
import db from "../database";
import {
  auditLogTable,
  customerProjectAccessTable,
  documentLinkTable,
  membershipGrantTable,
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

export type ProjectMemberAuditReplayEvidence = {
  id: string;
  actorId: string | null;
  actorType: string;
  change: string | null;
  beforeRole: string | null;
  afterRole: string | null;
  granted: string | null;
};

/** Exact operation-bound audit evidence for one attributed roster write. */
export async function findProjectMemberAuditReplayEvidenceById(input: {
  auditId: string;
  workspaceId: string;
  projectId: string;
  personId: string;
}): Promise<ProjectMemberAuditReplayEvidence | undefined> {
  const [row] = await db
    .select({
      id: auditLogTable.id,
      actorId: auditLogTable.actorId,
      actorType: auditLogTable.actorType,
      change: sql<string | null>`${auditLogTable.after}->>'change'`,
      beforeRole: sql<string | null>`${auditLogTable.before}->>'role'`,
      afterRole: sql<string | null>`${auditLogTable.after}->>'role'`,
      granted: sql<string | null>`${auditLogTable.after}->>'granted'`,
    })
    .from(auditLogTable)
    .where(
      and(
        eq(auditLogTable.id, input.auditId),
        eq(auditLogTable.workspaceId, input.workspaceId),
        eq(auditLogTable.projectId, input.projectId),
        eq(auditLogTable.action, "membership.changed"),
        eq(auditLogTable.entityType, "membership"),
        eq(auditLogTable.entityId, input.personId),
        sql`(${auditLogTable.after}->>'scopeId') = ${input.projectId}`,
      ),
    )
    .limit(1);
  return row;
}

/** Read-only replay check for the direct grant a roster write committed. */
export async function findActiveDirectGrantForReplay(
  personId: string,
  projectId: string,
) {
  const [row] = await db
    .select()
    .from(membershipGrantTable)
    .where(
      and(
        eq(membershipGrantTable.personId, personId),
        eq(membershipGrantTable.scope, "project"),
        eq(membershipGrantTable.scopeId, projectId),
        eq(membershipGrantTable.sourceKind, "direct"),
        isNull(membershipGrantTable.revokedAt),
      ),
    )
    .limit(1);
  return row;
}
