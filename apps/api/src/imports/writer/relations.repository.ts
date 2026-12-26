import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { schema } from "../../database";
import type { Transaction } from "../../database/executor";
import type { DeferredLinks } from "./provenance";

const PROVENANCE = schema.importProvenanceTable;
const WORK_ITEM = schema.workItemTable;

export async function setImportedWorkItemState(
  tx: Transaction,
  input: {
    workItemId: string;
    workspaceId: string;
    stateId: string;
    resolvedAt: Date | null;
  },
) {
  await tx
    .update(WORK_ITEM)
    .set({
      stateId: input.stateId,
      version: sql`${WORK_ITEM.version} + 1`,
      updatedAt: sql`${WORK_ITEM.createdAt}`,
      ...(input.resolvedAt
        ? { resolvedAt: input.resolvedAt, firstResponseAt: input.resolvedAt }
        : {}),
    })
    .where(
      and(
        eq(WORK_ITEM.id, input.workItemId),
        eq(WORK_ITEM.workspaceId, input.workspaceId),
      ),
    );
}

export async function resetImportedWorkItemUpdatedAt(
  tx: Transaction,
  input: { workItemId: string; workspaceId: string },
) {
  await tx
    .update(WORK_ITEM)
    .set({ updatedAt: sql`${WORK_ITEM.createdAt}` })
    .where(
      and(
        eq(WORK_ITEM.id, input.workItemId),
        eq(WORK_ITEM.workspaceId, input.workspaceId),
      ),
    );
}

export type DeferredImportProvenanceRow = {
  id: string;
  workItemId: string | null;
  externalId: string;
  deferred: DeferredLinks | null;
};

/** Acquire the project hierarchy advisory lock before taking any work_item row lock. */
export async function lockProjectHierarchy(
  tx: Transaction,
  namespace: number,
  projectId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${namespace}, hashtext(${projectId}))`,
  );
}

export async function lockLiveWorkItemInProject(
  tx: Transaction,
  input: {
    workspaceId: string;
    projectId: string;
    workItemId: string;
  },
): Promise<boolean> {
  const [row] = await tx
    .select({ id: WORK_ITEM.id })
    .from(WORK_ITEM)
    .where(
      and(
        eq(WORK_ITEM.id, input.workItemId),
        eq(WORK_ITEM.workspaceId, input.workspaceId),
        eq(WORK_ITEM.projectId, input.projectId),
        isNull(WORK_ITEM.deletedAt),
      ),
    )
    .for("share")
    .limit(1);
  return row !== undefined;
}

/** Deferred work-item provenance rows owned by one run and destination project. */
export async function listDeferredImportProvenanceRows(
  tx: Transaction,
  scope: {
    workspaceId: string;
    pluginId: string;
    system: string;
    runId: string;
    projectId: string;
  },
  limit: number,
): Promise<DeferredImportProvenanceRow[]> {
  const rows = await tx
    .select({
      id: PROVENANCE.id,
      workItemId: PROVENANCE.workItemId,
      externalId: PROVENANCE.externalId,
      deferred: PROVENANCE.deferredLinks,
    })
    .from(PROVENANCE)
    .where(
      and(
        eq(PROVENANCE.workspaceId, scope.workspaceId),
        eq(PROVENANCE.pluginId, scope.pluginId),
        eq(PROVENANCE.system, scope.system),
        eq(PROVENANCE.importRunId, scope.runId),
        eq(PROVENANCE.projectId, scope.projectId),
        eq(PROVENANCE.entityType, "work_item"),
        isNotNull(PROVENANCE.deferredLinks),
      ),
    )
    .limit(limit);
  return rows.map((row) => ({
    ...row,
    deferred: (row.deferred ?? null) as DeferredLinks | null,
  }));
}

/** Atomically attach a parent only when the source item stays live in the destination project. */
export async function setImportedWorkItemParentInProject(
  tx: Transaction,
  input: {
    workItemId: string;
    projectId: string;
    parentId: string;
  },
): Promise<boolean> {
  const updated = await tx
    .update(WORK_ITEM)
    .set({
      parentId: input.parentId,
      version: sql`${WORK_ITEM.version} + 1`,
      // Linking a parent is part of the import, not a later edit.
      updatedAt: sql`${WORK_ITEM.updatedAt}`,
    })
    .where(
      and(
        eq(WORK_ITEM.id, input.workItemId),
        eq(WORK_ITEM.projectId, input.projectId),
        isNull(WORK_ITEM.deletedAt),
        isNull(WORK_ITEM.parentId),
      ),
    );
  return (updated.rowCount ?? 0) > 0;
}

/** Update one deferred provenance row without escaping its run/project ownership boundary. */
export async function updateDeferredImportProvenanceLinks(
  tx: Transaction,
  input: {
    id: string;
    runId: string;
    projectId: string;
    deferredLinks: DeferredLinks | null;
    updatedAt: Date;
  },
) {
  await tx
    .update(PROVENANCE)
    .set({ deferredLinks: input.deferredLinks, updatedAt: input.updatedAt })
    .where(
      and(
        eq(PROVENANCE.id, input.id),
        eq(PROVENANCE.importRunId, input.runId),
        eq(PROVENANCE.projectId, input.projectId),
      ),
    );
}
