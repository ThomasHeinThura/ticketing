import {
  and,
  asc,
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
 * Only a new type is assigned, to the organisations with a portal-enabled project in the workspace.
 * It is published, customer-visible and never `auto_accept`, so every request lands in triage.
 */
export async function ensureGeneralRequestTypes(
  tx: DbTransaction,
): Promise<{ created: string[]; skipped: string[] }> {
  // Several replicas boot at once; the key's unique index would otherwise decide the race.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('general-request-type-seed'))`,
  );
  const scope = await customerPortalScope();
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
        isNotNull(schema.projectTable.organisationId),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.projectTable.archivedAt),
        isNull(schema.organisationTable.deletedAt),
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
    // Seeded once per workspace: an admin who deletes the General type keeps it deleted.
    if (workspace.seededAt) {
      result.skipped.push(workspace.id);
      continue;
    }
    const base = `general-${workspace.slug}`;
    const own = new RegExp(`^${escapeRegExp(base)}(-[0-9]+)?$`, "u");
    const existing = await tx
      .select({ key: schema.requestTypeTable.key })
      .from(schema.requestTypeTable)
      .where(
        and(
          eq(schema.requestTypeTable.workspaceId, workspace.id),
          like(schema.requestTypeTable.key, `${base}%`),
        ),
      );
    if (existing.some((row) => own.test(row.key))) {
      await markSeeded(workspace.id);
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
    const organisationIds = [
      ...(organisationsByWorkspace.get(workspace.id) ?? []),
    ];
    await tx.insert(schema.organisationRequestTypeTable).values(
      organisationIds.map((organisationId) => ({
        organisationId,
        requestTypeId: created.id,
      })),
    );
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

/** Boot entry: its own transaction, so a failure leaves no half-seeded workspace. */
export function seedGeneralRequestTypes() {
  return db.transaction((tx) => ensureGeneralRequestTypes(tx));
}
