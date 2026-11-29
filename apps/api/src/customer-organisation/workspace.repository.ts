import {
  and,
  count,
  countDistinct,
  eq,
  inArray,
  isNull,
  sql,
} from "drizzle-orm";
import db, { schema } from "../database";
import type { Executor } from "../database/executor";
import { readOrganisationProfiles } from "../instance/organisation-lifecycle";
import { dbClockUtc } from "../utils/db-time";
import {
  reachedByWorkspace,
  sharedWithOtherWorkspace,
} from "./reach.repository";

const organisation = schema.organisationTable;
const project = schema.projectTable;

/**
 * Serialises organisation creation for one workspace so the cap check and the insert cannot
 * interleave with a concurrent create. Held until the transaction ends.
 */
export async function lockWorkspaceOrganisationCreates(
  executor: Executor,
  workspaceId: string,
) {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('taskdesk:workspace-organisation-create'), hashtext(${workspaceId}))`,
  );
}

/** Every row the workspace created, soft-deleted ones included: only an admin purges them. */
export async function countOrganisationsCreatedBy(
  executor: Executor,
  workspaceId: string,
): Promise<number> {
  const [row] = await executor
    .select({ value: count() })
    .from(organisation)
    .where(eq(organisation.createdByWorkspaceId, workspaceId));
  return row?.value ?? 0;
}

/** Organisations the workspace created since the window start (the create rate limit). */
export async function countRecentOrganisationCreates(
  executor: Executor,
  workspaceId: string,
  windowMinutes: number,
): Promise<number> {
  const [row] = await executor
    .select({ value: count() })
    .from(organisation)
    .where(
      and(
        eq(organisation.createdByWorkspaceId, workspaceId),
        sql`${organisation.createdAt} > ${dbClockUtc()} - make_interval(mins => ${windowMinutes}::int)`,
      ),
    );
  return row?.value ?? 0;
}

/** Live profiles (with ETags) of every organisation the workspace reaches, suspended ones included. */
export function readReachedOrganisationProfiles(workspaceId: string) {
  return readOrganisationProfiles(db, reachedByWorkspace(workspaceId));
}

export type OrganisationManagementFacts = {
  createdByWorkspace: boolean;
  shared: boolean;
  identityManaged: boolean;
  projectCount: number;
  customerCount: number;
};

/**
 * What the management page shows beside a profile, for organisations the workspace already
 * reaches. Counts cover this workspace's live projects and the active customers with access to
 * them, never another workspace's. `shared` is not leaked beyond a boolean.
 */
export async function readOrganisationManagementFacts(
  executor: Executor,
  workspaceId: string,
  organisationIds: string[],
): Promise<Map<string, OrganisationManagementFacts>> {
  const facts = new Map<string, OrganisationManagementFacts>();
  if (organisationIds.length === 0) return facts;
  const owned = await executor
    .select({
      id: organisation.id,
      createdBy: organisation.createdByWorkspaceId,
      shared: sharedWithOtherWorkspace(workspaceId),
    })
    .from(organisation)
    .where(inArray(organisation.id, organisationIds));
  for (const row of owned)
    facts.set(row.id, {
      createdByWorkspace: row.createdBy === workspaceId,
      shared: Boolean(row.shared),
      identityManaged: false,
      projectCount: 0,
      customerCount: 0,
    });
  const projectRows = await executor
    .select({ organisationId: project.organisationId, value: count() })
    .from(project)
    .where(
      and(
        eq(project.workspaceId, workspaceId),
        inArray(project.organisationId, organisationIds),
        isNull(project.deletedAt),
      ),
    )
    .groupBy(project.organisationId);
  for (const row of projectRows) {
    const entry = row.organisationId ? facts.get(row.organisationId) : null;
    if (entry) entry.projectCount = row.value;
  }
  const customerRows = await executor
    .select({
      organisationId: project.organisationId,
      value: countDistinct(schema.customerProjectAccessTable.personId),
    })
    .from(schema.customerProjectAccessTable)
    .innerJoin(
      project,
      eq(project.id, schema.customerProjectAccessTable.projectId),
    )
    .innerJoin(
      schema.personTable,
      eq(schema.personTable.id, schema.customerProjectAccessTable.personId),
    )
    .where(
      and(
        eq(project.workspaceId, workspaceId),
        inArray(project.organisationId, organisationIds),
        isNull(project.deletedAt),
        eq(schema.personTable.side, "customer"),
        eq(schema.personTable.active, true),
        eq(schema.personTable.isPlaceholder, false),
      ),
    )
    .groupBy(project.organisationId);
  for (const row of customerRows) {
    const entry = row.organisationId ? facts.get(row.organisationId) : null;
    if (entry) entry.customerCount = row.value;
  }
  const identityRows = await executor
    .select({ organisationId: schema.identityConnectionTable.organisationId })
    .from(schema.identityConnectionTable)
    .where(
      and(
        eq(schema.identityConnectionTable.portalScope, "customer"),
        inArray(schema.identityConnectionTable.organisationId, organisationIds),
      ),
    );
  for (const row of identityRows) {
    const entry = row.organisationId ? facts.get(row.organisationId) : null;
    if (entry) entry.identityManaged = true;
  }
  return facts;
}
