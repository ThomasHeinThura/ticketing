import type { ResolvedIdentity } from "@taskdesk/permissions";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import db from "../database";
import { type Executor, executorOrDefault } from "../database/executor";
import { currentProjectReachPredicate } from "../database/repositories/identity-scope.repository";
import {
  projectTable,
  stateTemplateTable,
  workflowTable,
  workflowVersionTable,
} from "../database/schema";

/**
 * Live projects of one workspace the caller currently reaches, evaluated with the same SQL
 * reach predicate the project reads use. CAB template application and its replay both filter
 * adoption disclosure through this set, so an out-of-reach project's name never leaves the
 * server in either direction.
 */
export async function listReachableLiveProjectIds(
  identity: ResolvedIdentity,
  workspaceId: string,
  executor?: Executor,
): Promise<ReadonlySet<string>> {
  const query = executorOrDefault(executor);
  const rows = await query
    .select({ id: projectTable.id })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
        currentProjectReachPredicate(
          identity,
          projectTable.id,
          projectTable.workspaceId,
          projectTable.organisationId,
          query,
        ),
      ),
    )
    .orderBy(asc(projectTable.id));
  return new Set(rows.map((row) => row.id));
}

export type CabWorkflowReplayState = {
  workflowId: string;
  published: boolean;
  approvedTemplateId: string | null;
  approvedTemplateArchived: boolean;
};

/** The persisted CAB facts a replay of the adopt write re-proves: workflow present with a
 * published active version, and the workspace Approved template present and unarchived. */
export async function loadCabWorkflowReplayState(
  workspaceId: string,
  workflowId: string,
  approvedTemplateKey: string,
): Promise<CabWorkflowReplayState | undefined> {
  const [workflow] = await db
    .select({
      id: workflowTable.id,
      activeVersionId: workflowTable.activeVersionId,
    })
    .from(workflowTable)
    .where(
      and(
        eq(workflowTable.id, workflowId),
        eq(workflowTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  if (!workflow) return undefined;
  const published = workflow.activeVersionId
    ? await db
        .select({ id: workflowVersionTable.id })
        .from(workflowVersionTable)
        .where(
          and(
            eq(workflowVersionTable.id, workflow.activeVersionId),
            eq(workflowVersionTable.workflowId, workflow.id),
            isNotNull(workflowVersionTable.publishedAt),
          ),
        )
        .limit(1)
        .then((rows) => rows.length > 0)
    : false;
  const [approved] = await db
    .select({
      id: stateTemplateTable.id,
      archivedAt: stateTemplateTable.archivedAt,
    })
    .from(stateTemplateTable)
    .where(
      and(
        eq(stateTemplateTable.workspaceId, workspaceId),
        eq(stateTemplateTable.key, approvedTemplateKey),
        isNull(stateTemplateTable.deletedAt),
      ),
    )
    .limit(1);
  return {
    workflowId: workflow.id,
    published,
    approvedTemplateId: approved?.id ?? null,
    approvedTemplateArchived: approved?.archivedAt != null,
  };
}
