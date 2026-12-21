import { parseSubmissionReference } from "@taskdesk/domain";
import { and, asc, eq, isNull, type SQLWrapper } from "drizzle-orm";
import db, { schema } from "../database";

export type SubmissionReplayRow = {
  state: string;
  workItemId: string | null;
  requesterId: string | null;
  organisationId: string | null;
};

export type AcceptedCreationPayload = {
  key: string;
  title: string;
};

/** The submission row fields replay evidence needs, resolved by ref inside the route workspace. */
export async function loadSubmissionReplayRow(
  ref: string,
  workspaceId: string,
): Promise<SubmissionReplayRow | undefined> {
  const number = parseSubmissionReference(ref);
  if (number === null) return undefined;
  const [row] = await db
    .select({
      state: schema.submissionTable.state,
      workItemId: schema.submissionTable.workItemId,
      requesterId: schema.submissionTable.requesterId,
      organisationId: schema.submissionTable.organisationId,
    })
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
  return row;
}

/** The key and title from the first immutable creation journal payload for an intake-converted work item. */
export async function loadAcceptedCreationPayload(
  workspaceId: string,
  workItemId: string,
): Promise<AcceptedCreationPayload | undefined> {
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
  if (typeof row?.payload !== "object" || row.payload === null)
    return undefined;
  const value = row.payload as Record<string, unknown>;
  if (typeof value.key !== "string" || typeof value.title !== "string")
    return undefined;
  return { key: value.key, title: value.title };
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

export type PortalBacklogRankTarget = {
  id: string;
  workspaceId: string;
  projectId: string;
  stateId: string;
};

export type PortalBacklogVisibleItem = PortalBacklogRankTarget & {
  key: string;
  position: string;
  version: number;
};

/**
 * Read-only replay evidence for `POST /portal/requests/rank` (no `.for("update")` locks): the
 * target anchor exactly as the live write first resolves it -- key lookup inside the caller's
 * visible, portal-enabled backlog reach.
 */
export async function loadPortalBacklogRankTarget(
  reach: SQLWrapper,
  key: string,
): Promise<PortalBacklogRankTarget | undefined> {
  const [row] = await db
    .select({
      id: schema.workItemTable.id,
      workspaceId: schema.workItemTable.workspaceId,
      projectId: schema.workItemTable.projectId,
      stateId: schema.workItemTable.stateId,
    })
    .from(schema.workItemTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.projectTable.id, schema.workItemTable.projectId),
    )
    .innerJoin(
      schema.submissionTable,
      eq(schema.submissionTable.workItemId, schema.workItemTable.id),
    )
    .where(and(eq(schema.workItemTable.key, key), reach))
    .limit(1);
  return row;
}

/**
 * The visible backlog item replay revalidates, under the same audience, backlog-group and
 * live-row rules the write's `findReachableBacklogItem` applies -- but without its row lock.
 */
export async function loadVisiblePortalBacklogItem(
  reach: SQLWrapper,
  id: string,
): Promise<PortalBacklogVisibleItem | undefined> {
  const [row] = await db
    .select({
      id: schema.workItemTable.id,
      key: schema.workItemTable.key,
      workspaceId: schema.workItemTable.workspaceId,
      projectId: schema.workItemTable.projectId,
      stateId: schema.workItemTable.stateId,
      position: schema.workItemTable.position,
      version: schema.workItemTable.version,
    })
    .from(schema.workItemTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.projectTable.id, schema.workItemTable.projectId),
    )
    .innerJoin(
      schema.stateTable,
      eq(schema.stateTable.id, schema.workItemTable.stateId),
    )
    .innerJoin(
      schema.stateTemplateTable,
      eq(schema.stateTemplateTable.id, schema.stateTable.stateTemplateId),
    )
    .innerJoin(
      schema.submissionTable,
      eq(schema.submissionTable.workItemId, schema.workItemTable.id),
    )
    .where(
      and(
        eq(schema.workItemTable.id, id),
        reach,
        eq(schema.stateTemplateTable.group, "backlog"),
        isNull(schema.workItemTable.deletedAt),
        isNull(schema.workItemTable.archivedAt),
        isNull(schema.projectTable.archivedAt),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.stateTable.archivedAt),
        isNull(schema.stateTemplateTable.archivedAt),
      ),
    )
    .limit(1);
  return row;
}
