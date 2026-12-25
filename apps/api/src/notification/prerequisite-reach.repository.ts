import { can, type ResolvedIdentity, reaches } from "@taskdesk/permissions";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import db from "../database";
import { customerProjectAccessExists } from "../database/repositories/identity-scope.repository";
import {
  personTable,
  prerequisiteTable,
  projectTable,
} from "../database/schema";
import type { DbTransaction } from "../events/outbox";
import { projectFeatureEnabled } from "../feature-flag/enforce";
import { resolveIdentity } from "../permissions/resolve-identity";
import {
  projectAncestryFor,
  projectOwnerTeamFor,
} from "../utils/project-ancestry";
import type { NotificationRecipientCandidate } from "./fanout";

/** Project key and scope per prerequisite id, for inbox links and the portal flag. */
export async function findPrerequisiteProjects(ids: readonly string[]) {
  if (!ids.length) return [];
  return db
    .select({
      id: prerequisiteTable.id,
      key: projectTable.slug,
      workspaceId: projectTable.workspaceId,
      projectId: projectTable.id,
    })
    .from(prerequisiteTable)
    .innerJoin(projectTable, eq(projectTable.id, prerequisiteTable.projectId))
    .where(inArray(prerequisiteTable.id, [...ids]));
}

/** The prerequisite with its live, non-archived project; `undefined` otherwise. */
export async function findPrerequisiteContext(tx: DbTransaction, id: string) {
  const [row] = await tx
    .select({
      id: prerequisiteTable.id,
      title: prerequisiteTable.title,
      ownerSide: prerequisiteTable.ownerSide,
      isBlocking: prerequisiteTable.isBlocking,
      projectId: projectTable.id,
      workspaceId: projectTable.workspaceId,
      organisationId: projectTable.organisationId,
      managerId: projectTable.managerId,
    })
    .from(prerequisiteTable)
    .innerJoin(projectTable, eq(projectTable.id, prerequisiteTable.projectId))
    .where(
      and(
        eq(prerequisiteTable.id, id),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
      ),
    )
    .limit(1);
  return row;
}

type PrerequisiteContext = NonNullable<
  Awaited<ReturnType<typeof findPrerequisiteContext>>
>;

/** A customer only ever sees what the portal project page lists, with the portal on. */
function customerOwned(context: PrerequisiteContext) {
  return context.isBlocking && ["customer", "both"].includes(context.ownerSide);
}

/**
 * Current read reach of one reader. Identity resolution already refuses banned people and, for
 * customers, a missing canonical membership or an inactive, deleted or portal-less organisation.
 */
export async function canReadPrerequisiteNotification(
  tx: DbTransaction,
  identity: ResolvedIdentity,
  context: PrerequisiteContext,
): Promise<boolean> {
  if (
    identity.side === "customer" &&
    (!customerOwned(context) ||
      !(await projectFeatureEnabled(
        "feature.customer_portal",
        context.projectId,
        tx,
      )))
  )
    return false;
  const { projectId, workspaceId, organisationId } = context;
  const ancestorProjectIds = await projectAncestryFor(
    tx,
    identity,
    workspaceId,
    projectId,
  );
  const ownerTeamId = await projectOwnerTeamFor(
    tx,
    identity,
    workspaceId,
    projectId,
  );
  if (
    !reaches(identity, {
      projectId,
      workspaceId,
      organisationId,
      ancestorProjectIds,
      ownerTeamId: ownerTeamId ?? null,
      visibleToPersonIds: null,
    })
  )
    return false;
  return (
    identity.side === "customer" ||
    can(identity, "project:read", "project", {
      projectId,
      workspaceId,
      organisationId: organisationId ?? undefined,
      ancestorProjectIds,
    })
  );
}

/**
 * `owner_side` names the recipients, fail-closed with no fallback: `us` is the project manager
 * (as for `budget.threshold_reached`), `customer` is the project organisation's portal people with
 * access to the project, `both` is the two together.
 */
export async function resolvePrerequisiteRecipients(
  tx: DbTransaction,
  event: { payload: Record<string, unknown> },
): Promise<readonly NotificationRecipientCandidate[]> {
  if (typeof event.payload.prerequisiteId !== "string") return [];
  const context = await findPrerequisiteContext(
    tx,
    event.payload.prerequisiteId,
  );
  if (!context) return [];
  const sides = [
    ["us", "both"].includes(context.ownerSide) && context.managerId
      ? and(
          eq(personTable.id, context.managerId),
          eq(personTable.side, "staff"),
        )
      : undefined,
    customerOwned(context) && context.organisationId
      ? and(
          eq(personTable.side, "customer"),
          eq(personTable.organisationId, context.organisationId),
          eq(personTable.isPlaceholder, false),
          customerProjectAccessExists(
            personTable.id,
            context.organisationId,
            context.projectId,
            tx,
          ),
        )
      : undefined,
  ].filter((side) => side !== undefined);
  // An empty `or()` would drop the condition and select every active person.
  if (sides.length === 0) return [];
  const persons = await tx
    .select({ id: personTable.id, userId: personTable.userId })
    .from(personTable)
    .where(
      and(
        eq(personTable.active, true),
        isNotNull(personTable.userId),
        or(...sides),
      ),
    );
  const recipients: NotificationRecipientCandidate[] = [];
  for (const person of persons) {
    if (!person.userId) continue;
    const identity = await resolveIdentity(
      { userId: person.userId, credential: "session" },
      tx,
    );
    if (
      identity?.personId !== person.id ||
      !(await canReadPrerequisiteNotification(tx, identity, context))
    )
      continue;
    recipients.push({
      personId: person.id,
      resourceType: "prerequisite",
      resourceId: context.id,
      title: "Prerequisite overdue",
      body: `${context.title} is overdue.`,
      channels: [],
    });
  }
  return recipients;
}
