import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { schema } from "../database";
import type { Transaction } from "../database/executor";
import {
  automationTable,
  notificationDeliveryTable,
  notificationDigestTable,
  workItemTemplateTable,
} from "../database/schema";

export async function lockWorkspaceProjectsForDeletion(
  tx: Transaction,
  workspaceIds: string[],
) {
  return tx
    .select({ id: schema.projectTable.id })
    .from(schema.projectTable)
    .where(inArray(schema.projectTable.workspaceId, workspaceIds))
    .orderBy(asc(schema.projectTable.id))
    .for("update");
}

export async function deleteWorkspaceSubmissions(
  tx: Transaction,
  workspaceIds: string[],
) {
  const workspaceRequestTypeIds = tx
    .select({ id: schema.requestTypeTable.id })
    .from(schema.requestTypeTable)
    .where(inArray(schema.requestTypeTable.workspaceId, workspaceIds));
  const workspaceWorkItemIds = tx
    .select({ id: schema.workItemTable.id })
    .from(schema.workItemTable)
    .where(inArray(schema.workItemTable.workspaceId, workspaceIds));
  const workspaceProjectIds = tx
    .select({ id: schema.projectTable.id })
    .from(schema.projectTable)
    .where(inArray(schema.projectTable.workspaceId, workspaceIds));
  await tx
    .delete(schema.submissionTable)
    .where(
      or(
        inArray(schema.submissionTable.requestTypeId, workspaceRequestTypeIds),
        inArray(schema.submissionTable.workItemId, workspaceWorkItemIds),
        inArray(schema.submissionTable.projectId, workspaceProjectIds),
      ),
    );
}

export async function deleteWorkspacePreProjectDependents(
  tx: Transaction,
  workspaceIds: string[],
) {
  const workspaceProjectIds = tx
    .select({ id: schema.projectTable.id })
    .from(schema.projectTable)
    .where(inArray(schema.projectTable.workspaceId, workspaceIds));
  await tx
    .delete(workItemTemplateTable)
    .where(inArray(workItemTemplateTable.workspaceId, workspaceIds));
  await tx
    .delete(schema.organisationProjectDefaultTable)
    .where(
      inArray(schema.organisationProjectDefaultTable.workspaceId, workspaceIds),
    );
  await tx
    .delete(schema.organisationDeletionProjectSnapshotTable)
    .where(
      inArray(
        schema.organisationDeletionProjectSnapshotTable.projectId,
        workspaceProjectIds,
      ),
    );
  await tx
    .update(schema.workspaceTable)
    .set({ defaultSlaPolicyId: null, defaultServiceCalendarId: null })
    .where(inArray(schema.workspaceTable.id, workspaceIds));
}

export async function clearWorkspaceProjectParents(
  tx: Transaction,
  workspaceIds: string[],
) {
  await tx
    .update(schema.projectTable)
    .set({ parentId: null })
    .where(
      and(
        inArray(schema.projectTable.workspaceId, workspaceIds),
        isNotNull(schema.projectTable.parentId),
      ),
    );
}

/**
 * Releases `work_item_type.sla_policy_id` and cascades SLA policies away under the
 * transaction-local `taskdesk.workspace_delete_id` guard checked by
 * `sla_policy_version_guard()`. Must run only after projects and work items are gone.
 */
export async function deleteWorkspaceSlaPolicies(
  tx: Transaction,
  workspaceIds: string[],
) {
  await tx
    .update(schema.workItemTypeTable)
    .set({ slaPolicyId: null })
    .where(
      and(
        inArray(schema.workItemTypeTable.workspaceId, workspaceIds),
        isNotNull(schema.workItemTypeTable.slaPolicyId),
      ),
    );
  for (const workspaceId of [...workspaceIds].sort()) {
    await tx.execute(
      sql`SELECT set_config('taskdesk.workspace_delete_id', ${workspaceId}, true)`,
    );
    await tx
      .delete(schema.slaPolicyTable)
      .where(eq(schema.slaPolicyTable.workspaceId, workspaceId));
    await tx.execute(
      sql`SELECT set_config('taskdesk.workspace_delete_id', '', true)`,
    );
  }
}

export async function deleteWorkspaceNotificationDigests(
  tx: Transaction,
  workspaceIds: string[],
) {
  await tx
    .delete(notificationDeliveryTable)
    .where(inArray(notificationDeliveryTable.workspaceId, workspaceIds));
  await tx
    .delete(notificationDigestTable)
    .where(inArray(notificationDigestTable.workspaceId, workspaceIds));
}

export async function deleteWorkspaceAutomations(
  tx: Transaction,
  workspaceIds: string[],
) {
  await tx
    .delete(automationTable)
    .where(inArray(automationTable.workspaceId, workspaceIds));
}
