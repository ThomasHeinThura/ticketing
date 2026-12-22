import type { ResolvedIdentity } from "@taskdesk/permissions";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "../database";
import type { Executor } from "../database/executor";
import { executorOrDefault } from "../database/executor";
import {
  currentProjectReachPredicate,
  currentWorkspaceReachPredicate,
} from "../database/repositories/identity-scope.repository";
import type { PreferenceSelector } from "./preference-link";

/**
 * Statement-time reach validation for a signed preference selector. A global selector needs
 * no resource check; workspace/project selectors are valid only while the same person still
 * reaches the exact scope id carried by the signed token. No sibling workspace, parent project,
 * or global row is substituted.
 */
export async function preferenceSelectorCurrentlyReachable(
  identity: ResolvedIdentity,
  selector: PreferenceSelector,
  executor?: Executor,
): Promise<boolean> {
  if (selector.scope === "global") return true;
  if (!selector.scopeId) return false;
  const dbOrTx = executorOrDefault(executor);
  if (selector.scope === "workspace") {
    const rows = await dbOrTx
      .select({ id: schema.workspaceTable.id })
      .from(schema.workspaceTable)
      .where(
        and(
          eq(schema.workspaceTable.id, selector.scopeId),
          isNull(schema.workspaceTable.deletedAt),
          currentWorkspaceReachPredicate(
            identity,
            schema.workspaceTable.id,
            dbOrTx,
          ),
        ),
      )
      .limit(1);
    return rows.length === 1;
  }
  const rows = await dbOrTx
    .select({ id: schema.projectTable.id })
    .from(schema.projectTable)
    .innerJoin(
      schema.workspaceTable,
      eq(schema.workspaceTable.id, schema.projectTable.workspaceId),
    )
    .where(
      and(
        eq(schema.projectTable.id, selector.scopeId),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.workspaceTable.deletedAt),
        currentProjectReachPredicate(
          identity,
          schema.projectTable.id,
          schema.projectTable.workspaceId,
          schema.projectTable.organisationId,
          dbOrTx,
        ),
      ),
    )
    .limit(1);
  return rows.length === 1;
}
