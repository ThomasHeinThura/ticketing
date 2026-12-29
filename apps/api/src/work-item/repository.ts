import type { JsonValue } from "@taskdesk/domain";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type db from "../database";
import type { Transaction } from "../database/executor";
import {
  commentTable,
  commentVersionTable,
  personTable,
  projectTable,
  requestParticipantTable,
  requestTypeTable,
  slaPolicyTable,
  slaPolicyVersionTable,
  stateTable,
  stateTemplateTable,
  submissionTable,
  userTable,
  workflowTable,
  workItemTable,
  workItemTypeTable,
  workspaceTable,
  workspaceUserTable,
} from "../database/schema";

type Executor =
  | Pick<typeof db, "select">
  | Pick<Parameters<Parameters<typeof db.transaction>[0]>[0], "select">;

export async function updateRankedWorkItem(
  tx: Transaction,
  id: string,
  position: string,
) {
  const [updated] = await tx
    .update(workItemTable)
    .set({
      position,
      version: sql`${workItemTable.version} + 1`,
      updatedAt: sql`GREATEST(clock_timestamp(), ${workItemTable.updatedAt} + interval '1 millisecond')`,
    })
    .where(eq(workItemTable.id, id))
    .returning({
      key: workItemTable.key,
      position: workItemTable.position,
      version: workItemTable.version,
    });
  return updated;
}

type MaterializedCommentVersionPageRow = Omit<
  Pick<
    typeof commentVersionTable.$inferSelect,
    "id" | "number" | "body" | "editedBy" | "createdAt"
  >,
  "body"
> & { body: JsonValue };

export type WorkItemMentionContext = {
  id: string;
  key: string;
  workspaceId: string;
  projectId: string;
  organisationId: string | null;
  customerVisibility: string;
  requesterId: string | null;
};

export type WorkItemMentionPersonRow = {
  personId: string;
  userId: string | null;
  side: string;
  name: string | null;
  email: string;
  image: string | null;
};

export async function findLiveCommentVersionParentQuery(
  executor: Executor,
  commentId: string,
  workItemId: string,
) {
  // The history reader keeps this share lock until its page query finishes. Comment
  // tombstoning takes FOR UPDATE on the same row, so either the read linearizes first
  // with the retained versions or a committed tombstone is observed as absent.
  return executor
    .select({ id: commentTable.id })
    .from(commentTable)
    .where(
      and(
        eq(commentTable.id, commentId),
        eq(commentTable.workItemId, workItemId),
        isNull(commentTable.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
}

export async function listCommentVersionPageQuery(
  executor: Executor,
  commentId: string,
  after: { number: number; id: string } | undefined,
  limit: number,
): Promise<MaterializedCommentVersionPageRow[]> {
  const conditions: SQL[] = [eq(commentVersionTable.commentId, commentId)];
  if (after) {
    const continuation = or(
      gt(commentVersionTable.number, after.number),
      and(
        eq(commentVersionTable.number, after.number),
        gt(commentVersionTable.id, after.id),
      ),
    );
    if (continuation) conditions.push(continuation);
  }
  const rows = await executor
    .select({
      id: commentVersionTable.id,
      number: commentVersionTable.number,
      body: commentVersionTable.body,
      editedBy: commentVersionTable.editedBy,
      createdAt: commentVersionTable.createdAt,
    })
    .from(commentVersionTable)
    .where(and(...conditions))
    .orderBy(asc(commentVersionTable.number), asc(commentVersionTable.id))
    .limit(limit);
  return rows.map(
    (row): MaterializedCommentVersionPageRow => ({
      ...row,
      body: row.body as JsonValue,
    }),
  );
}

export async function findWorkItemMentionContextQuery(
  executor: Executor,
  workItemId: string,
  options: { allowArchivedForRead?: true } = {},
): Promise<WorkItemMentionContext | null> {
  const [row] = await executor
    .select({
      id: workItemTable.id,
      key: workItemTable.key,
      workspaceId: workItemTable.workspaceId,
      projectId: workItemTable.projectId,
      organisationId: projectTable.organisationId,
      customerVisibility: workItemTable.customerVisibility,
      requesterId: workItemTable.requesterId,
    })
    .from(workItemTable)
    .innerJoin(projectTable, eq(projectTable.id, workItemTable.projectId))
    .innerJoin(workspaceTable, eq(workspaceTable.id, workItemTable.workspaceId))
    .where(
      and(
        eq(workItemTable.id, workItemId),
        isNull(workItemTable.deletedAt),
        ...(options.allowArchivedForRead
          ? []
          : [isNull(workItemTable.archivedAt)]),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
        isNull(workspaceTable.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function listWorkItemMentionParticipantIdsQuery(
  executor: Executor,
  workItemId: string,
) {
  return executor
    .select({ personId: requestParticipantTable.personId })
    .from(requestParticipantTable)
    .where(eq(requestParticipantTable.workItemId, workItemId));
}

export async function listWorkItemMentionPeopleQuery(
  executor: Executor,
  context: WorkItemMentionContext,
  options: {
    personIds?: readonly string[];
    visibility: "public" | "internal";
    includeUnreachableCustomers?: boolean;
    privateCustomerIds: readonly string[];
  },
): Promise<WorkItemMentionPersonRow[]> {
  const staffScope = and(
    eq(personTable.side, "staff"),
    eq(workspaceUserTable.workspaceId, context.workspaceId),
  );
  const customerScope =
    options.visibility === "public" &&
    context.organisationId !== null &&
    (context.customerVisibility !== "private" ||
      options.includeUnreachableCustomers ||
      options.privateCustomerIds.length > 0)
      ? and(
          eq(personTable.side, "customer"),
          eq(personTable.organisationId, context.organisationId),
          ...(context.customerVisibility === "private" &&
          !options.includeUnreachableCustomers
            ? [inArray(personTable.id, [...options.privateCustomerIds])]
            : []),
        )
      : undefined;
  const scope = customerScope ? or(staffScope, customerScope) : staffScope;
  const predicates = [
    scope,
    eq(personTable.active, true),
    eq(personTable.isPlaceholder, false),
    eq(userTable.banned, false),
  ];
  if (options.personIds)
    predicates.push(inArray(personTable.id, [...options.personIds]));
  return executor
    .select({
      personId: personTable.id,
      userId: personTable.userId,
      side: personTable.side,
      name: userTable.name,
      email: userTable.email,
      image: userTable.image,
    })
    .from(personTable)
    .innerJoin(userTable, eq(userTable.id, personTable.userId))
    .leftJoin(
      workspaceUserTable,
      and(
        eq(workspaceUserTable.userId, personTable.userId),
        eq(workspaceUserTable.workspaceId, context.workspaceId),
      ),
    )
    .where(and(...predicates));
}

// SLA lookups used by intake conversion (selected #598 source, PR #664).
export async function findWorkspaceDefaultSlaPolicyQuery(
  executor: Executor,
  workspaceId: string,
) {
  return executor
    .select({ slaPolicyId: workspaceTable.defaultSlaPolicyId })
    .from(workspaceTable)
    .where(eq(workspaceTable.id, workspaceId))
    .limit(1);
}

export async function findWorkspaceOwnedSlaPolicyQuery(
  executor: Executor,
  policyId: string,
  workspaceId: string,
) {
  return executor
    .select({ id: slaPolicyTable.id })
    .from(slaPolicyTable)
    .where(
      and(
        eq(slaPolicyTable.id, policyId),
        eq(slaPolicyTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
}

export async function findEffectiveSlaPolicyVersionQuery(
  executor: Executor,
  workspaceId: string,
  policyId: string,
  slaStartedAt: Date,
) {
  return executor
    .select({ id: slaPolicyVersionTable.id })
    .from(slaPolicyVersionTable)
    .where(
      and(
        eq(slaPolicyVersionTable.workspaceId, workspaceId),
        eq(slaPolicyVersionTable.policyId, policyId),
        isNotNull(slaPolicyVersionTable.effectiveFrom),
        lte(slaPolicyVersionTable.effectiveFrom, slaStartedAt),
      ),
    )
    .orderBy(
      desc(slaPolicyVersionTable.effectiveFrom),
      desc(slaPolicyVersionTable.number),
    )
    .limit(1);
}

/**
 * Whether the item was raised through a request type that forces its requests private (`CP-16`):
 * such an item may never be shared with the customer organisation.
 */
export async function isFromForcePrivateRequestType(
  executor: Executor,
  workItemId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: requestTypeTable.id })
    .from(submissionTable)
    .innerJoin(
      requestTypeTable,
      eq(requestTypeTable.id, submissionTable.requestTypeId),
    )
    .where(
      and(
        eq(submissionTable.workItemId, workItemId),
        eq(requestTypeTable.forcePrivate, true),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export type ActiveVersionExpectation =
  { kind: "assert"; value: string | null } | { kind: "unasserted" };

export type TargetStateAndWorkflowRecheck =
  "valid" | "target_unavailable" | "active_version_mismatch";

export async function isTargetStateAndWorkflowStillValid(
  executor: Executor,
  input: {
    projectId: string;
    toStateId: string;
    typeId: string;
    expectedActiveVersion: ActiveVersionExpectation;
  },
): Promise<TargetStateAndWorkflowRecheck> {
  const [targetState] = await executor
    .select({
      stateArchivedAt: stateTable.archivedAt,
      templateDeletedAt: stateTemplateTable.deletedAt,
    })
    .from(stateTable)
    .innerJoin(
      stateTemplateTable,
      eq(stateTemplateTable.id, stateTable.stateTemplateId),
    )
    .where(
      and(
        eq(stateTable.id, input.toStateId),
        eq(stateTable.projectId, input.projectId),
      ),
    )
    .limit(1);
  if (
    !targetState ||
    targetState.stateArchivedAt !== null ||
    targetState.templateDeletedAt !== null
  ) {
    return "target_unavailable";
  }
  if (input.expectedActiveVersion.kind === "assert") {
    // #1462: re-check through the item's live type binding, not the version row —
    // a concurrent CAB rebind (work_item_type.workflowId) or a publish flipping
    // activeVersionId both surface here as a stale expected version. `null` is a
    // real comparable value: a stored scheduled hop can legitimately have been
    // resolved while the binding had no active version.
    const [binding] = await executor
      .select({ activeVersionId: workflowTable.activeVersionId })
      .from(workItemTypeTable)
      .innerJoin(
        workflowTable,
        eq(workflowTable.id, workItemTypeTable.workflowId),
      )
      .where(eq(workItemTypeTable.id, input.typeId))
      .limit(1);
    const liveActiveVersionId = binding?.activeVersionId ?? null;
    if (liveActiveVersionId !== input.expectedActiveVersion.value) {
      return "active_version_mismatch";
    }
  }
  return "valid";
}

export async function lockProjectShareForTransition(
  executor: Executor,
  projectId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: projectTable.id })
    .from(projectTable)
    .where(eq(projectTable.id, projectId))
    .for("share")
    .limit(1);
  return row !== undefined;
}

/** Unlocked read of an item's project, so a caller can lock the project before the item. */
export async function findWorkItemProjectIdByKey(
  tx: Transaction,
  key: string,
  workspaceId: string,
) {
  const [row] = await tx
    .select({ projectId: workItemTable.projectId })
    .from(workItemTable)
    .where(
      and(
        eq(workItemTable.key, key),
        eq(workItemTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return row?.projectId;
}

export async function findCommentWorkItemId(
  tx: Executor,
  commentId: string,
  workspaceId: string,
) {
  const [row] = await tx
    .select({ workItemId: commentTable.workItemId })
    .from(commentTable)
    .where(
      and(
        eq(commentTable.id, commentId),
        eq(commentTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return row?.workItemId;
}

/** ID form of `findWorkItemProjectIdByKey`. */
export async function findWorkItemProjectIdById(
  tx: Executor,
  workItemId: string,
) {
  const [row] = await tx
    .select({ projectId: workItemTable.projectId })
    .from(workItemTable)
    .where(eq(workItemTable.id, workItemId))
    .limit(1);
  return row?.projectId;
}

/**
 * Project before item, without judging liveness: locks each item's project `FOR SHARE` in id order
 * and returns the locked project ids. The caller keeps its own 404/403 order and, after locking an
 * item, refuses one whose project is not in the set (it moved in between).
 */
export async function lockWorkItemProjectsShare(
  tx: Executor,
  workItemIds: readonly string[],
) {
  const projectIds = new Set<string>();
  for (const workItemId of workItemIds) {
    const projectId = await findWorkItemProjectIdById(tx, workItemId);
    if (projectId) projectIds.add(projectId);
  }
  for (const projectId of [...projectIds].sort())
    await lockProjectShareForTransition(tx, projectId);
  return projectIds;
}

export async function listActiveProjectStatesForProject(
  executor: Executor,
  projectId: string,
  options?: { shareLock?: boolean },
) {
  const base = executor
    .select()
    .from(stateTable)
    .where(
      and(eq(stateTable.projectId, projectId), isNull(stateTable.archivedAt)),
    )
    .orderBy(stateTable.id);
  return options?.shareLock ? base.for("share") : base;
}

export async function listBulkReplayTargets(
  executor: Executor,
  workspaceId: string,
  keys: string[],
) {
  return await executor
    .select({
      id: workItemTable.id,
      key: workItemTable.key,
      projectId: workItemTable.projectId,
    })
    .from(workItemTable)
    .innerJoin(projectTable, eq(workItemTable.projectId, projectTable.id))
    .where(
      and(
        eq(workItemTable.workspaceId, workspaceId),
        inArray(workItemTable.key, keys),
        isNull(workItemTable.deletedAt),
        isNull(projectTable.deletedAt),
      ),
    );
}
