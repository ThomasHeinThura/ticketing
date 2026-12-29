import { and, eq, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  applyWorkItemFieldValues,
  type CustomFieldValueChange,
} from "../../custom-field/repository";
import db from "../../database";
import { workItemTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { appendAuditSavepoint } from "../../events/audit-savepoint";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../../instance/observability/audit-failure-notifier";
import { lockWorkspaceLabelNames } from "../../label/repository";
import { clearWorkItemReminders } from "../../scheduler/repository";
import {
  type ActivityActorType,
  diffWorkItemFieldChanges,
  type NewActivityInput,
  recordWorkItemActivity,
  resolveVisibility,
  type WorkItemFieldSnapshot,
} from "../activity";
import {
  assertProjectStillLive,
  projectNotDeletedClause,
  workItemProjectChanged,
} from "../assert-work-item-live";
import { assertCustomerShareable } from "../customer-visibility";
import { replaceWorkItemLabels } from "../labels-repository";
import { publishWorkItemHint, recordWorkItemEvent } from "../native-event";
import { findWorkItemProjectIdByKey } from "../repository";
import { assertProjectCustomerRequester } from "../requester";
import {
  workItemDatePairIsInvalid,
  workItemDatePairValidationMessage,
} from "../schema";

/** A `custom_field` change names its field by key, since `field` is the fixed CA-7 name. */
function customFieldKey(row: NewActivityInput): { key?: string } {
  if (row.field !== "custom_field") return {};
  const key = (row.payload as { key?: unknown } | undefined)?.key;
  return typeof key === "string" ? { key } : {};
}

export type UpdateWorkItemInput = {
  labelIds?: string[];
  title?: string;
  description?: unknown;
  priority?: "low" | "medium" | "high" | "urgent" | null;
  startDate?: Date | null;
  dueDate?: Date | null;
  /** CF-3: custom field values by key; a null value clears the field. */
  customFields?: Record<string, unknown>;
  /**
   * A-03: a customer of the project's organisation (422 otherwise), or null to clear.
   * Recorded as an internal `updated`/`requester` activity row and in the audit row.
   */
  requesterId?: string | null;
  /** `CP-16`: share with (`organisation`) or unshare from (`private`) the customer organisation. */
  customerVisibility?: "private" | "organisation";
};

/**
 * Thrown on a `WI-7` version mismatch. Carries both versions so the route handler can
 * build the structured 409 body (`workItemVersionConflictSchema`) -- a plain
 * `HTTPException(409, { message })` cannot carry the extra fields, since Hono's default
 * `getResponse()` only ever emits the message as plain text.
 */
export class WorkItemVersionConflictError extends Error {
  constructor(
    public readonly assertedVersion: number,
    public readonly currentVersion: number,
  ) {
    super(
      `Version mismatch: expected version ${assertedVersion}, but the work item is now at version ${currentVersion}`,
    );
    this.name = "WorkItemVersionConflictError";
  }
}

/**
 * `PATCH /api/work-items/{key}` (`work_item:update`, plus reach -- `require-work-item-
 * reach.ts` already resolved this key to a row's `workspaceId` before this runs, the same
 * middleware `get-work-item.ts` relies on).
 *
 * Implements `WI-7` (optimistic concurrency), `WI-8` (title/description/priority/dates
 * editable by anyone with `work_item:update`) and, as of issue #23's third slice, `WI-6`
 * (every field change writes an `activity` row with the old and new value). Label and
 * custom-field editing (also named in WI-8), state changes (`WI-9`) and assignment
 * (`WI-10`) are explicitly NOT here -- see `schema.ts`'s own comment on
 * `updateWorkItemBody` and this PR's body for why.
 *
 * TRANSACTION DESIGN, and why it changed from the previous single-statement CAS.
 * `WI-6` needs the row's PRE-update values to build `activity.old_value`, and the
 * `UPDATE ... WHERE version = $assertedVersion` clause alone only ever returns the NEW
 * row. Two ways to get the old values without breaking the CAS guarantee (no lost
 * update, no phantom old value) were considered:
 *
 * 1. `UPDATE ... RETURNING` plus an "old row" CTE (`WITH old AS (SELECT ... FOR UPDATE)
 *    UPDATE ... FROM old ...`) -- one round trip, but the CTE's `SELECT` still needs its
 *    own `FOR UPDATE` to be race-free, so it buys nothing over (2) except reducing this
 *    from two statements to one, at the cost of a hand-written CTE Drizzle cannot type
 *    the way it types `.update()`/`.select()`.
 * 2. `SELECT ... FOR UPDATE` to lock and read the current row, THEN the same
 *    `UPDATE ... WHERE version = $assertedVersion` as before -- two statements, still one
 *    transaction, still Drizzle's typed query builder throughout.
 *
 * This picks (2). The row lock the `FOR UPDATE` select takes is what keeps it race-free:
 * once it returns, no OTHER transaction can commit a change to this row until this one
 * commits or rolls back (Postgres blocks a concurrent `UPDATE`/`SELECT ... FOR UPDATE` on
 * the same row until the lock holder finishes), so the values it reads are guaranteed to
 * be the row's true state immediately before this transaction's own `UPDATE` -- exactly
 * what `old_value` must be. A plain (unlocked) `SELECT` here would NOT be race-free: a
 * concurrent writer could commit a change between that `SELECT` and this `UPDATE`, and if
 * the version it left behind happened to equal `assertedVersion` again is impossible
 * (version only ever increases), but the more realistic failure is subtler -- the
 * unlocked `SELECT` could read a stale version while a concurrent commit has already
 * moved the row to a version this `UPDATE`'s `WHERE` then matches, recording the WRONG
 * predecessor values. Locking first closes that.
 *
 * The soft-deleted-project guard is unchanged in effect, kept in TWO places on purpose
 * (closing the same race #204/T3 closed for the previous design): checked once right
 * before the item lock, which also takes the project `FOR SHARE` (so a project already
 * soft-deleted by then is a clean 404, not a spurious version conflict), and again in the
 * final `UPDATE`'s own `WHERE` via the same `projectNotDeleted` EXISTS clause as before
 * (belt and braces: the shared lock makes a concurrent soft-delete wait, and this clause
 * still fails the write if that ever changes). The `version` equality is ALSO kept on
 * the final `UPDATE`'s `WHERE`, redundant with the lock but cheap defence in depth and
 * exactly the same clause the previous design relied on alone.
 *
 * Issue #276: the row's OWN `deleted_at`/`archived_at` are checked too, but in only ONE
 * place -- the locking `SELECT ... FOR UPDATE`'s own `WHERE` below -- unlike
 * `projectNotDeleted` above. That single check is enough here: `deleted_at`/`archived_at`
 * live on THIS SAME row, so once the `FOR UPDATE` select takes its lock, no concurrent
 * `DELETE /api/work-items/{key}` (or any other writer of this row) can commit a change to
 * it until this transaction finishes -- there is no unlocked window for either column to
 * change out from under the final `UPDATE`, the way a soft-delete on the SEPARATE
 * `project` row (not locked by this statement) can. `requireWorkItemReach()` already
 * checks both columns before this transaction starts; this closes the same
 * reach-check-to-transaction race #204/T3 closed for the project case, for this route's
 * own row.
 *
 * `WI-6`'s rows are written in the SAME transaction as the field update -- if the
 * activity insert fails, the whole update rolls back (`recordWorkItemActivity` is
 * awaited before the transaction returns, and any error it throws propagates out of
 * `db.transaction`'s callback, which Drizzle rolls back on).
 *
 * `work_item.updated` (`docs/01-architecture/events.md` ~52) is published AFTER this
 * transaction commits -- same after-commit placement as every other `publishEvent`
 * caller (`create-task.ts`, `create-comment.ts`) -- and ONLY when `activityRows` is
 * non-empty, i.e. at least one field actually changed. A 404, a `WorkItemVersionConflictError`
 * (409) and an all-unchanged PATCH all leave `db.transaction`'s callback returning
 * before reaching the event, or return an empty `activityRows`, so none of them ever
 * publish. Its `changes` payload is built from the SAME `activityRows` the `activity`
 * table rows come from -- one source of truth for "what changed", not a second diff.
 */
export async function updateWorkItem(
  key: string,
  workspaceId: string,
  assertedVersion: number,
  actorId: string,
  actorType: ActivityActorType,
  input: UpdateWorkItemInput,
  audit: { apiKeyId?: string | null; origin?: "mcp" } = {},
) {
  const values: Partial<typeof workItemTable.$inferInsert> = {};
  if (input.title !== undefined) values.title = input.title;
  if (input.description !== undefined) values.description = input.description;
  if (input.priority !== undefined) values.priority = input.priority;
  if (input.startDate !== undefined) values.startDate = input.startDate;
  if (input.dueDate !== undefined) values.dueDate = input.dueDate;
  if (input.requesterId !== undefined) values.requesterId = input.requesterId;
  if (input.customerVisibility !== undefined)
    values.customerVisibility = input.customerVisibility;

  const { updated, activityRows, realtimeEvent, auditFailed } =
    await db.transaction(async (tx) => {
      if (input.labelIds !== undefined)
        await lockWorkspaceLabelNames(tx, workspaceId, []);
      // Project before item: an import holds the project lock while it locks linked items.
      // A soft-deleted or archived project is a 404 here, never a version conflict.
      const projectId = await findWorkItemProjectIdByKey(tx, key, workspaceId);
      if (!projectId)
        throw new HTTPException(404, { message: "Work item not found" });
      await assertProjectStillLive(tx, projectId);
      const [locked] = await tx
        .select()
        .from(workItemTable)
        .where(
          and(
            eq(workItemTable.key, key),
            eq(workItemTable.workspaceId, workspaceId),
            // Issue #276: same guard `requireWorkItemReach()` applies before this
            // transaction starts, re-checked here to close the reach-check-to-lock race --
            // see this function's own doc comment above for why one check suffices for
            // these two columns.
            isNull(workItemTable.deletedAt),
            isNull(workItemTable.archivedAt),
          ),
        )
        .for("update");

      if (!locked) {
        // Genuinely gone -- deleted, archived, or moved out of this workspace -- since the
        // reach-check middleware ran. 404, matching that middleware's own "not there"
        // outcome for this route.
        throw new HTTPException(404, { message: "Work item not found" });
      }

      if (locked.version !== assertedVersion) {
        throw new WorkItemVersionConflictError(assertedVersion, locked.version);
      }
      if (locked.projectId !== projectId) throw workItemProjectChanged();

      // Validate the final pair under the row lock. `undefined` means this PATCH leaves the
      // endpoint untouched; explicit `null` clears it. Either endpoint may be null and equality
      // is valid, but a crossing pair is a field-specific semantic 422 before any write.
      const mergedStartDate =
        input.startDate !== undefined ? input.startDate : locked.startDate;
      const mergedDueDate =
        input.dueDate !== undefined ? input.dueDate : locked.dueDate;
      // An edit that touches neither date must not be refused for a pair stored before this rule.
      if (
        (input.startDate !== undefined || input.dueDate !== undefined) &&
        workItemDatePairIsInvalid(mergedStartDate, mergedDueDate)
      )
        throw new HTTPException(422, {
          message: workItemDatePairValidationMessage(
            input.startDate !== undefined ? "startDate" : "dueDate",
          ),
        });

      // A-03: validated under the row lock, against the item's own project.
      if (input.requesterId !== undefined && input.requesterId !== null)
        await assertProjectCustomerRequester(
          tx,
          locked.projectId,
          input.requesterId,
        );

      // CP-16: a new share is checked under the row lock; unsharing is never refused.
      if (
        input.customerVisibility === "organisation" &&
        locked.customerVisibility !== "organisation"
      )
        await assertCustomerShareable(tx, locked.projectId, locked.id);

      const labelChange =
        input.labelIds === undefined
          ? undefined
          : await replaceWorkItemLabels(
              tx,
              locked.id,
              workspaceId,
              locked.projectId,
              input.labelIds,
            );

      // CF-4: an edit never clears a required value it touches; validated per field format.
      const customFieldChanges: CustomFieldValueChange[] = [];
      if (input.customFields !== undefined)
        await applyWorkItemFieldValues(tx, locked, input.customFields, {
          create: false,
          enforceRequired: "submitted",
          changes: customFieldChanges,
        });

      const [updated] = await tx
        .update(workItemTable)
        .set({ ...values, version: sql`${workItemTable.version} + 1` })
        .where(
          and(
            eq(workItemTable.id, locked.id),
            eq(workItemTable.version, assertedVersion),
            projectNotDeletedClause,
          ),
        )
        .returning();

      if (!updated) {
        // The version matched moments ago under the row lock, and the row itself is not
        // gone (we are updating by `id`, not re-resolving `key`), so the only remaining
        // reason the `WHERE` can fail to match is `projectNotDeleted`. The shared project
        // lock should make that unreachable; same outcome as the "already soft-deleted" case.
        throw new HTTPException(404, { message: "Work item not found" });
      }

      // #1294: a moved due date re-arms the item's due-soon and overdue reminders.
      if (locked.dueDate?.getTime() !== updated.dueDate?.getTime())
        await clearWorkItemReminders(updated.id, tx);

      // WI-6/CA-6: one `updated` row per changed field named in `DIFFABLE_FIELDS`, built
      // from ONLY the fields this PATCH actually supplied (matching the partial-update
      // semantics already applied to `values` above) -- an unsupplied field is "not part
      // of this update", not a change to/from `undefined`.
      const before: WorkItemFieldSnapshot = {};
      const after: WorkItemFieldSnapshot = {};
      if (labelChange) {
        before.labelIds = labelChange.before;
        after.labelIds = labelChange.after;
      }
      if (input.title !== undefined) {
        before.title = locked.title;
        after.title = updated.title;
      }
      if (input.description !== undefined) {
        before.description = locked.description;
        after.description = updated.description;
      }
      if (input.priority !== undefined) {
        before.priority = locked.priority;
        after.priority = updated.priority;
      }
      if (input.dueDate !== undefined) {
        before.dueDate = locked.dueDate;
        after.dueDate = updated.dueDate;
      }
      if (input.startDate !== undefined) {
        before.startDate = locked.startDate;
        after.startDate = updated.startDate;
      }
      if (input.requesterId !== undefined) {
        before.requesterId = locked.requesterId;
        after.requesterId = updated.requesterId;
      }
      if (input.customerVisibility !== undefined) {
        before.customerVisibility = locked.customerVisibility;
        after.customerVisibility = updated.customerVisibility;
      }

      const activityRows = [
        ...diffWorkItemFieldChanges(before, after, {
          workspaceId: updated.workspaceId,
          workItemId: updated.id,
          actorId,
          actorType,
        }),
        // CA-6 / CF audit: one `updated`/`custom_field` row per value that changed, internal
        // unless the field is customer visible (CA-7), naming the field in the payload.
        ...customFieldChanges.map(
          (change): NewActivityInput => ({
            workspaceId: updated.workspaceId,
            workItemId: updated.id,
            actorId,
            actorType,
            verb: "updated",
            field: "custom_field",
            oldValue: change.from,
            newValue: change.to,
            payload: { key: change.key, name: change.name },
            visibility: change.customerVisible ? "public" : "internal",
          }),
        ),
      ];

      if (activityRows.length > 0) {
        await recordWorkItemActivity(tx, activityRows);
      }

      const visibleChanges = activityRows
        .filter(
          (row) => row.verb === "updated" && typeof row.field === "string",
        )
        .map((row) => ({
          field: row.field,
          from: row.oldValue,
          to: row.newValue,
          visibility: resolveVisibility(row),
          ...customFieldKey(row),
        }));
      const realtimeEvent =
        visibleChanges.length > 0
          ? await recordWorkItemEvent(tx, {
              kind: "work_item.updated",
              workItemId: updated.id,
              key: updated.key,
              workspaceId: updated.workspaceId,
              projectId: updated.projectId,
              actorId,
              actorType,
              customerVisible: visibleChanges.some(
                (change) => change.visibility === "public",
              ),
              payload: {
                key: updated.key,
                url: `/agent/work-items/${encodeURIComponent(updated.key)}`,
                changes: visibleChanges,
              },
            })
          : undefined;

      const auditFailed =
        activityRows.length > 0
          ? await appendAuditSavepoint(tx, {
              actorId,
              actorType,
              apiKeyId: audit.apiKeyId ?? null,
              workspaceId: updated.workspaceId,
              projectId: updated.projectId,
              action: "work_item.updated",
              entityType: "work_item",
              entityId: updated.id,
              before: null,
              after: {
                changedFields: [
                  ...new Set(
                    activityRows
                      .filter(
                        (row) =>
                          row.verb === "updated" &&
                          typeof row.field === "string",
                      )
                      .map((row) => row.field as string),
                  ),
                ],
                ...(audit.origin ? { origin: audit.origin } : {}),
              },
            })
          : false;

      return {
        updated,
        activityRows,
        realtimeEvent,
        visibleChanges,
        auditFailed,
      };
    });

  if (auditFailed) await notifyCurrentInstanceAdminsOfAuditFailure("mutation");

  // `changes: [{ field, from, to }]` per `events.md`'s declared `work_item.updated`
  // payload -- built from the same `activityRows` used for the `activity` table write
  // above (all `verb: "updated"` here; this route never touches `stateId`, so no
  // `transitioned` row can appear in it). Nothing internal beyond field names/values
  // already destined for the (possibly internal) `activity` row is added here.
  if (activityRows.length > 0) {
    // `events.md`'s `work_item.updated` row (updated for this PR, mirroring
    // `work_item.commented`'s `NO-19`): each entry carries the SAME `visibility`
    // `resolveVisibility` gives the `activity` row for that `(verb, field)` pair --
    // one allowlist, not a second one invented for events. A customer or webhook
    // consumer must drop an `internal` entry.
    const changes = activityRows
      .filter(
        (row: NewActivityInput): row is NewActivityInput & { field: string } =>
          row.verb === "updated" && typeof row.field === "string",
      )
      .map((row) => ({
        field: row.field,
        from: row.oldValue,
        to: row.newValue,
        visibility: resolveVisibility(row),
        ...customFieldKey(row),
      }));

    await publishEvent("work_item.updated", {
      workItemId: updated.id,
      key: updated.key,
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
      changes,
      actorId,
      actorType,
    });
    if (realtimeEvent) {
      await publishWorkItemHint(realtimeEvent, {
        kind: "work_item.updated",
        key: updated.key,
        projectId: updated.projectId,
        customerVisible: changes.some(
          (change) => change.visibility === "public",
        ),
      });
    }
  }

  return updated;
}

export default updateWorkItem;
