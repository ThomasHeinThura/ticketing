import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type db from "../database";
import { projectTable, stateTable, workItemTable } from "../database/schema";

type Executor = Pick<typeof db, "select" | "insert" | "update" | "execute">;

export async function findArchivedProjectStateForTemplate(
  tx: Executor,
  projectId: string,
  stateTemplateId: string,
) {
  const [row] = await tx
    .select({ id: stateTable.id })
    .from(stateTable)
    .where(
      and(
        eq(stateTable.projectId, projectId),
        eq(stateTable.stateTemplateId, stateTemplateId),
        isNotNull(stateTable.archivedAt),
      ),
    )
    .orderBy(asc(stateTable.createdAt), asc(stateTable.id))
    .limit(1);
  return row ?? null;
}

export async function unarchiveProjectStateRow(
  tx: Executor,
  projectId: string,
  stateId: string,
  position: number,
  isDefault: boolean,
) {
  const [row] = await tx
    .update(stateTable)
    .set({ archivedAt: null, position, isDefault })
    .where(and(eq(stateTable.id, stateId), eq(stateTable.projectId, projectId)))
    .returning({ id: stateTable.id });
  return row ?? null;
}

export async function lockActiveProjectStates(tx: Executor, projectId: string) {
  return tx
    .select({
      id: stateTable.id,
      position: stateTable.position,
      isDefault: stateTable.isDefault,
    })
    .from(stateTable)
    .where(
      and(eq(stateTable.projectId, projectId), isNull(stateTable.archivedAt)),
    )
    .orderBy(asc(stateTable.position), asc(stateTable.id))
    .for("update");
}

export async function countWorkItemsInState(
  tx: Executor,
  projectId: string,
  stateId: string,
) {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(workItemTable)
    .where(
      and(
        eq(workItemTable.projectId, projectId),
        eq(workItemTable.stateId, stateId),
      ),
    );
  return row?.count ?? 0;
}

export async function archiveProjectStateRow(
  tx: Executor,
  projectId: string,
  stateId: string,
  archivedAt: Date,
) {
  await tx
    .update(stateTable)
    .set({ archivedAt })
    .where(
      and(eq(stateTable.id, stateId), eq(stateTable.projectId, projectId)),
    );
}

export async function updateProjectStatePosition(
  tx: Executor,
  projectId: string,
  stateId: string,
  position: number,
) {
  await tx
    .update(stateTable)
    .set({ position })
    .where(
      and(eq(stateTable.id, stateId), eq(stateTable.projectId, projectId)),
    );
}

export async function markProjectStateSetOverride(
  tx: Executor,
  projectId: string,
) {
  await tx
    .update(projectTable)
    .set({
      stateSetMode: "override",
      projectSettingsVersion: sql`${projectTable.projectSettingsVersion} + 1`,
    })
    .where(eq(projectTable.id, projectId));
}
