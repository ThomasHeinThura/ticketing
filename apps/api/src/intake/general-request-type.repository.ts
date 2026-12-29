import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  sql,
} from "drizzle-orm";
import db, { schema } from "../database";
import type { DbTransaction } from "../events/outbox";
import {
  customerPortalOnFor,
  customerPortalScope,
} from "../feature-flag/enforce";
import { logDatabaseFailure } from "../instance/observability/http-lifecycle";
import { retryDatabaseDeadlock } from "../utils/retry-database-deadlock";
import { appendIntakeAudit } from "./audit";
import {
  lockRequestTypeGroupOrder,
  synchronizeRequestTypeGroupOrder,
} from "./group-order";

const GENERAL_GROUP = "General";

/** Title, details, an optional priority and files: all a customer needs to raise "something else". */
const GENERAL_FORM = {
  fields: [
    {
      key: "title",
      type: "text",
      label: "Title",
      required: true,
      mapsTo: { field: "title" },
    },
    {
      key: "description",
      type: "textarea",
      label: "Description",
      mapsTo: { field: "description" },
    },
    {
      key: "priority",
      type: "select",
      label: "Priority",
      options: ["low", "medium", "high", "urgent"],
      mapsTo: { field: "priority" },
    },
    { key: "attachments", type: "file", label: "Attachments", multiple: true },
  ],
};

/**
 * One free-form request type per workspace that has a portal-enabled project of a customer
 * organisation (decision 29 Nov 2026). Idempotent and never destructive:
 * - the type is ours when its key is `general-<workspace-slug>` or that key plus `-<n>` and it
 *   sits in this workspace; an unrelated type named "general" is ignored;
 * - an existing one is left as it is: no edit, no re-assignment, so an administrator's changes and
 *   an organisation's unassignment survive every boot;
 * - the key is globally unique, so a taken key (another workspace's) picks the next free suffix.
 * The type is assigned to every organisation with a portal-enabled project in the workspace that
 * was never offered it (`general_request_type_offer` marks each pair once), so an organisation
 * onboarded later gets it when its project is created or brought back, while an unassignment, which
 * keeps its marker, sticks.
 * It is published, customer-visible and never `auto_accept`, so every request lands in triage.
 */
export async function ensureGeneralRequestTypes(
  tx: DbTransaction,
  onlyWorkspaceId?: string,
): Promise<{ created: string[]; skipped: string[] }> {
  // Several replicas boot at once; the key's unique index would otherwise decide the race.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('general-request-type-seed'))`,
  );
  const scope = await customerPortalScope(tx);
  const projects = await tx
    .select({
      id: schema.projectTable.id,
      workspaceId: schema.projectTable.workspaceId,
      organisationId: schema.projectTable.organisationId,
    })
    .from(schema.projectTable)
    .innerJoin(
      schema.organisationTable,
      eq(schema.organisationTable.id, schema.projectTable.organisationId),
    )
    .where(
      and(
        onlyWorkspaceId
          ? eq(schema.projectTable.workspaceId, onlyWorkspaceId)
          : undefined,
        isNotNull(schema.projectTable.organisationId),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.projectTable.archivedAt),
        isNull(schema.organisationTable.deletedAt),
        eq(schema.organisationTable.isInternal, false),
        eq(schema.organisationTable.active, true),
      ),
    )
    .orderBy(asc(schema.projectTable.id));
  const organisationsByWorkspace = new Map<string, Set<string>>();
  for (const project of projects) {
    if (
      !project.organisationId ||
      !customerPortalOnFor(scope, project.workspaceId, project.id)
    )
      continue;
    const set =
      organisationsByWorkspace.get(project.workspaceId) ?? new Set<string>();
    set.add(project.organisationId);
    organisationsByWorkspace.set(project.workspaceId, set);
  }
  const result = { created: [] as string[], skipped: [] as string[] };
  const workspaceIds = [...organisationsByWorkspace.keys()];
  if (workspaceIds.length === 0) return result;
  // Organisation before workspace, as profile edits and identity writers lock. Left to the
  // assignment's foreign key it would come after the workspace and deadlock against them.
  await tx
    .select({ id: schema.organisationTable.id })
    .from(schema.organisationTable)
    .where(
      inArray(schema.organisationTable.id, [
        ...new Set(
          [...organisationsByWorkspace.values()].flatMap((ids) => [...ids]),
        ),
      ]),
    )
    .orderBy(asc(schema.organisationTable.id))
    .for("key share");
  const workspaces = await tx
    .select({
      id: schema.workspaceTable.id,
      slug: schema.workspaceTable.slug,
      seededAt: schema.workspaceTable.generalRequestTypeSeededAt,
    })
    .from(schema.workspaceTable)
    .where(
      and(
        inArray(schema.workspaceTable.id, workspaceIds),
        isNull(schema.workspaceTable.deletedAt),
      ),
    )
    .orderBy(asc(schema.workspaceTable.id));
  const markSeeded = (workspaceId: string) =>
    tx
      .update(schema.workspaceTable)
      .set({ generalRequestTypeSeededAt: new Date() })
      .where(eq(schema.workspaceTable.id, workspaceId));
  for (const workspace of workspaces) {
    const base = `general-${workspace.slug}`;
    const own = new RegExp(`^${escapeRegExp(base)}(-[0-9]+)?$`, "u");
    const organisationIds = [
      ...(organisationsByWorkspace.get(workspace.id) ?? []),
    ];
    const existing = await tx
      .select({
        id: schema.requestTypeTable.id,
        key: schema.requestTypeTable.key,
      })
      .from(schema.requestTypeTable)
      .where(
        and(
          eq(schema.requestTypeTable.workspaceId, workspace.id),
          like(schema.requestTypeTable.key, `${base}%`),
        ),
      );
    const ours = existing
      .filter((row) => own.test(row.key))
      .sort(
        (a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key),
      )[0];
    if (ours) {
      // Ours from a past boot: offer it to organisations that never had the chance. A type found
      // before any seeding (made by hand) only records today's organisations as already decided.
      await recordOffers(
        tx,
        ours.id,
        organisationIds,
        workspace.seededAt !== null,
      );
      if (!workspace.seededAt) await markSeeded(workspace.id);
      result.skipped.push(workspace.id);
      continue;
    }
    // Seeded once per workspace: an admin who deletes the General type keeps it deleted.
    if (workspace.seededAt) {
      result.skipped.push(workspace.id);
      continue;
    }
    // A work-item type of this workspace that is neither an epic nor a change.
    const [workItemType] = await tx
      .select({ id: schema.workItemTypeTable.id })
      .from(schema.workItemTypeTable)
      .where(
        and(
          eq(schema.workItemTypeTable.workspaceId, workspace.id),
          eq(schema.workItemTypeTable.key, "service-request"),
        ),
      )
      .limit(1);
    const fallback = workItemType
      ? undefined
      : (
          await tx
            .select({ id: schema.workItemTypeTable.id })
            .from(schema.workItemTypeTable)
            .where(
              and(
                eq(schema.workItemTypeTable.workspaceId, workspace.id),
                eq(schema.workItemTypeTable.isEpic, false),
                eq(schema.workItemTypeTable.isChange, false),
              ),
            )
            .orderBy(asc(schema.workItemTypeTable.id))
            .limit(1)
        )[0];
    const typeId = (workItemType ?? fallback)?.id;
    if (!typeId) {
      // Boot seeds the default types first; a workspace without any cannot take a request type.
      result.skipped.push(workspace.id);
      continue;
    }
    const key = await nextFreeKey(tx, base);
    await lockRequestTypeGroupOrder(tx, workspace.id);
    const [created] = await tx
      .insert(schema.requestTypeTable)
      .values({
        workspaceId: workspace.id,
        key,
        name: "General request",
        description: "Something that does not fit another request type.",
        group: GENERAL_GROUP,
        workItemTypeId: typeId,
        defaultProjectId: null,
        formSchema: GENERAL_FORM,
        autoAccept: false,
        customerVisible: true,
        published: true,
        // Created and published in one step, like `publishRequestType` leaves a first version.
        version: 2,
      })
      .returning();
    if (!created) continue;
    await tx.insert(schema.requestTypeVersionTable).values({
      workspaceId: workspace.id,
      requestTypeId: created.id,
      number: 1,
      formSchema: GENERAL_FORM,
      workItemTypeId: typeId,
      defaultProjectId: null,
      autoAccept: false,
    });
    await recordOffers(tx, created.id, organisationIds, true);
    await synchronizeRequestTypeGroupOrder(tx, workspace.id);
    await appendIntakeAudit(tx, {
      actorId: null,
      actorType: "system",
      workspaceId: workspace.id,
      action: "request_type.created",
      entityType: "request_type",
      entityId: created.id,
      after: {
        requestTypeId: created.id,
        workspaceId: workspace.id,
        key,
        seeded: "general",
      },
    });
    await markSeeded(workspace.id);
    result.created.push(workspace.id);
  }
  return result;
}

/** Marks each organisation offered once; with `assign` also gives the not yet offered ones the type. */
async function recordOffers(
  tx: DbTransaction,
  requestTypeId: string,
  organisationIds: string[],
  assign: boolean,
) {
  if (organisationIds.length === 0) return;
  const offered = new Set(
    (
      await tx
        .select({ id: schema.generalRequestTypeOfferTable.organisationId })
        .from(schema.generalRequestTypeOfferTable)
        .where(
          eq(schema.generalRequestTypeOfferTable.requestTypeId, requestTypeId),
        )
    ).map((row) => row.id),
  );
  const fresh = organisationIds.filter((id) => !offered.has(id));
  if (fresh.length === 0) return;
  // The admin catalogue rules: published, customer-visible and not auto-accept (whose default
  // project would have to belong to the organisation). Otherwise the offer is only recorded.
  const [type] = await tx
    .select({
      published: schema.requestTypeTable.published,
      customerVisible: schema.requestTypeTable.customerVisible,
      defaultProjectId: schema.requestTypeTable.defaultProjectId,
    })
    .from(schema.requestTypeTable)
    .where(eq(schema.requestTypeTable.id, requestTypeId));
  const [latest] = await tx
    .select({
      autoAccept: schema.requestTypeVersionTable.autoAccept,
      defaultProjectId: schema.requestTypeVersionTable.defaultProjectId,
    })
    .from(schema.requestTypeVersionTable)
    .where(eq(schema.requestTypeVersionTable.requestTypeId, requestTypeId))
    .orderBy(desc(schema.requestTypeVersionTable.number))
    .limit(1);
  if (
    assign &&
    type?.published &&
    type.customerVisible &&
    latest?.autoAccept === false &&
    // An admin-bound General type belongs to that project's organisation, never to new ones.
    type.defaultProjectId === null &&
    latest.defaultProjectId === null
  ) {
    const before = await tx
      .select({
        organisationId: schema.organisationRequestTypeTable.organisationId,
        requestTypeId: schema.organisationRequestTypeTable.requestTypeId,
      })
      .from(schema.organisationRequestTypeTable)
      .where(
        inArray(schema.organisationRequestTypeTable.organisationId, fresh),
      );
    const inserted = await tx
      .insert(schema.organisationRequestTypeTable)
      .values(
        fresh.map((organisationId) => ({ organisationId, requestTypeId })),
      )
      .onConflictDoNothing()
      .returning({
        organisationId: schema.organisationRequestTypeTable.organisationId,
      });
    for (const { organisationId } of inserted) {
      const previous = before
        .filter((row) => row.organisationId === organisationId)
        .map((row) => row.requestTypeId)
        .sort();
      await appendIntakeAudit(tx, {
        action: "instance.settings_changed",
        actorId: null,
        actorType: "system",
        workspaceId: null,
        organisationId,
        entityType: "organisation",
        entityId: organisationId,
        before: { requestTypeIds: previous },
        after: {
          changedKeys: ["requestCatalogue"],
          requestTypeIds: [...previous, requestTypeId].sort(),
        },
      });
    }
  }
  await tx
    .insert(schema.generalRequestTypeOfferTable)
    .values(fresh.map((organisationId) => ({ organisationId, requestTypeId })))
    .onConflictDoNothing();
}

async function nextFreeKey(tx: DbTransaction, base: string) {
  const taken = new Set(
    (
      await tx
        .select({ key: schema.requestTypeTable.key })
        .from(schema.requestTypeTable)
        .where(like(schema.requestTypeTable.key, `${base}%`))
    ).map((row) => row.key),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1)
    if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Boot entry: seeds each workspace in its own transaction, like the request paths. */
export function seedGeneralRequestTypes() {
  return ensureGeneralRequestTypesAfterCommit();
}

/**
 * Request paths call this after their write has committed: seeding locks the workspace row, so
 * inside that write it could deadlock. One transaction per workspace, and a failure is only
 * logged because the write already stands and the next boot repairs a missed run.
 */
export async function ensureGeneralRequestTypesAfterCommit(
  workspaceId?: string,
) {
  try {
    const workspaceIds = workspaceId
      ? [workspaceId]
      : (
          await db
            .selectDistinct({ id: schema.projectTable.workspaceId })
            .from(schema.projectTable)
            .where(isNotNull(schema.projectTable.organisationId))
            .orderBy(asc(schema.projectTable.workspaceId))
        ).map((row) => row.id);
    for (const id of workspaceIds) {
      try {
        await retryDatabaseDeadlock(() =>
          db.transaction((tx) => ensureGeneralRequestTypes(tx, id)),
        );
      } catch {
        logDatabaseFailure();
        // The structured log carries no identifiers; the operator needs to know which one.
        console.error(
          `General request type seeding failed for workspace ${id}`,
        );
      }
    }
  } catch {
    logDatabaseFailure();
  }
}
