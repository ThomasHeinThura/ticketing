import { parseSubmissionReference } from "@taskdesk/domain";
import { and, asc, eq, isNull } from "drizzle-orm";
import db, { schema } from "../database";

/** The submission row exactly as replay evidence needs it, resolved by ref inside the route workspace. */
export async function loadSubmissionReplayRow(
  ref: string,
  workspaceId: string,
) {
  const number = parseSubmissionReference(ref);
  if (number === null) return undefined;
  const [row] = await db
    .select({ submission: schema.submissionTable })
    .from(schema.submissionTable)
    .innerJoin(
      schema.requestTypeTable,
      eq(schema.requestTypeTable.id, schema.submissionTable.requestTypeId),
    )
    .where(
      and(
        eq(schema.submissionTable.number, number),
        eq(schema.requestTypeTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return row?.submission;
}

/** The first immutable creation journal payload for an intake-converted work item. */
export async function loadAcceptedCreationPayload(
  workspaceId: string,
  workItemId: string,
) {
  const [row] = await db
    .select({ payload: schema.activityTable.payload })
    .from(schema.activityTable)
    .where(
      and(
        eq(schema.activityTable.workspaceId, workspaceId),
        eq(schema.activityTable.workItemId, workItemId),
        eq(schema.activityTable.verb, "created"),
      ),
    )
    .orderBy(asc(schema.activityTable.seq))
    .limit(1);
  return row?.payload;
}

/** A live accept destination under the same rules conversion used (same workspace, neither deleted nor archived). */
export async function loadAcceptDestinationProject(
  workspaceId: string,
  projectId: string,
) {
  const [project] = await db
    .select({
      id: schema.projectTable.id,
      workspaceId: schema.projectTable.workspaceId,
      organisationId: schema.projectTable.organisationId,
    })
    .from(schema.projectTable)
    .where(
      and(
        eq(schema.projectTable.id, projectId),
        eq(schema.projectTable.workspaceId, workspaceId),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.projectTable.archivedAt),
      ),
    )
    .limit(1);
  return project;
}

/** A live duplicate target under the same row-visibility rules marking a duplicate used. */
export async function loadDuplicateTargetProject(
  workspaceId: string,
  workItemId: string,
) {
  const [target] = await db
    .select({
      itemTypeId: schema.workItemTable.typeId,
      itemWorkspaceId: schema.workItemTable.workspaceId,
      projectId: schema.projectTable.id,
      projectWorkspaceId: schema.projectTable.workspaceId,
      projectOrganisationId: schema.projectTable.organisationId,
    })
    .from(schema.workItemTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.projectTable.id, schema.workItemTable.projectId),
    )
    .where(
      and(
        eq(schema.workItemTable.id, workItemId),
        eq(schema.workItemTable.workspaceId, workspaceId),
        isNull(schema.workItemTable.deletedAt),
        isNull(schema.workItemTable.archivedAt),
        isNull(schema.projectTable.deletedAt),
      ),
    )
    .limit(1);
  return target;
}
