import { createId } from "@paralleldrive/cuid2";
import type { JsonValue } from "@taskdesk/domain";
import type { ResolvedIdentity } from "@taskdesk/permissions";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import {
  currentProjectReachPredicate,
  currentWorkspaceStaffMembershipPredicate,
} from "../database/repositories/identity-scope.repository";
import {
  projectTable,
  userPreferenceTable,
  workspaceTable,
} from "../database/schema";
import {
  PROJECT_ROW_KEYS,
  SETTINGS_WRITE_LOCK_NAMESPACE,
  WORKSPACE_PROJECT_LIST_ROW_KEY,
} from "./whitelist";

export type SettingRowTarget = {
  readonly scope: string;
  readonly scopeId: string | null;
  readonly rowKey: string;
};

export type UserPreferenceSettingRow = {
  readonly scope: string;
  readonly scopeId: string | null;
  readonly key: string;
  readonly value: JsonValue;
};

export type WorkspaceProjectListStoredRow = {
  readonly value: JsonValue;
};

const ownRowsFilter = (personId: string) =>
  and(
    eq(userPreferenceTable.personId, personId),
    or(
      and(
        eq(userPreferenceTable.scope, "global"),
        isNull(userPreferenceTable.scopeId),
        eq(userPreferenceTable.key, "density"),
      ),
      and(
        eq(userPreferenceTable.scope, "project"),
        inArray(userPreferenceTable.key, [...PROJECT_ROW_KEYS]),
      ),
    ),
  );

/** The aggregate settings reader remains selective. Only the exact scoped project-list row joins
 * the write-cap count, so `/api/me/settings` still never serves workspace-scoped values. */
const settingsCapRowsFilter = (personId: string) =>
  or(
    ownRowsFilter(personId),
    and(
      eq(userPreferenceTable.personId, personId),
      eq(userPreferenceTable.scope, "workspace"),
      eq(userPreferenceTable.key, WORKSPACE_PROJECT_LIST_ROW_KEY),
    ),
  );

/** Persisted project reach is part of the read predicate; callers cannot supply authority by ID. */
export async function listLiveProjectReachFacts(
  identity: ResolvedIdentity,
  projectIds: readonly string[],
  executor: Executor = db,
) {
  if (!projectIds.length) return [];
  return executor
    .select({
      id: projectTable.id,
      workspaceId: projectTable.workspaceId,
      organisationId: workspaceTable.organisationId,
    })
    .from(projectTable)
    .innerJoin(workspaceTable, eq(workspaceTable.id, projectTable.workspaceId))
    .where(
      and(
        inArray(projectTable.id, [...projectIds]),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
        currentProjectReachPredicate(
          identity,
          projectTable.id,
          projectTable.workspaceId,
          projectTable.organisationId,
          executor,
        ),
      ),
    );
}

/** Live active reachable projects in exactly one workspace. This is the bounded fact set used
 * both to validate submitted ids and to project stale stored ids out of a scoped preference. */
export async function listLiveWorkspaceProjectReachFacts(
  identity: ResolvedIdentity,
  workspaceId: string,
  projectIds: readonly string[],
  executor: Executor = db,
) {
  if (!projectIds.length) return [];
  return executor
    .select({
      id: projectTable.id,
      workspaceId: projectTable.workspaceId,
      // rbac.md reach step 6: the customer organisation is the project's own, never the
      // workspace's operating organisation.
      organisationId: projectTable.organisationId,
    })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.workspaceId, workspaceId),
        inArray(projectTable.id, [...projectIds]),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
        currentProjectReachPredicate(
          identity,
          projectTable.id,
          projectTable.workspaceId,
          projectTable.organisationId,
          executor,
        ),
      ),
    );
}

/** Live workspace admission for the scoped preference resource: the row exists, is not deleted
 * and the caller is a current staff workspace member. Instance administration alone is not enough. */
export async function workspaceStaffMembershipExists(
  executor: Executor,
  identity: ResolvedIdentity,
  workspaceId: string,
) {
  const rows = await executor
    .select({ id: workspaceTable.id })
    .from(workspaceTable)
    .where(
      and(
        eq(workspaceTable.id, workspaceId),
        isNull(workspaceTable.deletedAt),
        currentWorkspaceStaffMembershipPredicate(
          identity,
          workspaceTable.id,
          executor,
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function listOwnSettingRows(
  personId: string,
  executor: Executor = db,
): Promise<UserPreferenceSettingRow[]> {
  const rows = await executor
    .select({
      scope: userPreferenceTable.scope,
      scopeId: userPreferenceTable.scopeId,
      key: userPreferenceTable.key,
      value: userPreferenceTable.value,
    })
    .from(userPreferenceTable)
    .where(ownRowsFilter(personId));
  return rows as UserPreferenceSettingRow[];
}

export async function lockOwnSettingsWrites(
  executor: Executor,
  personId: string,
): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(${SETTINGS_WRITE_LOCK_NAMESPACE}, hashtext(${personId}))`,
  );
}

export async function deleteOwnSettingRow(
  executor: Executor,
  personId: string,
  target: SettingRowTarget,
): Promise<boolean> {
  const deleted = await executor
    .delete(userPreferenceTable)
    .where(
      and(
        eq(userPreferenceTable.personId, personId),
        eq(userPreferenceTable.scope, target.scope),
        eq(userPreferenceTable.key, target.rowKey),
        target.scopeId === null
          ? isNull(userPreferenceTable.scopeId)
          : eq(userPreferenceTable.scopeId, target.scopeId),
      ),
    )
    .returning({ id: userPreferenceTable.id });
  return deleted.length > 0;
}

export async function listOwnSettingAddresses(
  executor: Executor,
  personId: string,
): Promise<UserPreferenceSettingRow[]> {
  const rows = await executor
    .select({
      scope: userPreferenceTable.scope,
      scopeId: userPreferenceTable.scopeId,
      key: userPreferenceTable.key,
      value: userPreferenceTable.value,
    })
    .from(userPreferenceTable)
    .where(settingsCapRowsFilter(personId));
  return rows as UserPreferenceSettingRow[];
}

export async function getWorkspaceProjectListRow(
  executor: Executor,
  personId: string,
  workspaceId: string,
): Promise<WorkspaceProjectListStoredRow | undefined> {
  const rows = await executor
    .select({ value: userPreferenceTable.value })
    .from(userPreferenceTable)
    .where(
      and(
        eq(userPreferenceTable.personId, personId),
        eq(userPreferenceTable.scope, "workspace"),
        eq(userPreferenceTable.scopeId, workspaceId),
        eq(userPreferenceTable.key, WORKSPACE_PROJECT_LIST_ROW_KEY),
      ),
    )
    .limit(1);
  return rows[0] as WorkspaceProjectListStoredRow | undefined;
}

export async function upsertOwnSettingRow(
  executor: Executor,
  identity: ResolvedIdentity,
  row: {
    personId: string;
    target: SettingRowTarget;
    value: unknown;
    updatedAt: Date;
  },
) {
  const { personId, target, value, updatedAt } = row;
  const conflict = {
    target:
      target.scopeId === null
        ? [
            userPreferenceTable.personId,
            userPreferenceTable.scope,
            userPreferenceTable.key,
          ]
        : [
            userPreferenceTable.personId,
            userPreferenceTable.scope,
            userPreferenceTable.scopeId,
            userPreferenceTable.key,
          ],
    targetWhere:
      target.scopeId === null
        ? isNull(userPreferenceTable.scopeId)
        : isNotNull(userPreferenceTable.scopeId),
    set: { value, updatedAt },
  } as const;
  if (target.scopeId === null) {
    const [row] = await executor
      .insert(userPreferenceTable)
      .values({
        personId,
        scope: target.scope,
        scopeId: null,
        key: target.rowKey,
        value,
        updatedAt,
      })
      .onConflictDoUpdate(conflict)
      .returning({ personId: userPreferenceTable.personId });
    return row;
  }
  const select = executor
    .select({
      id: sql`${sql.param(createId(), userPreferenceTable.id)}`.as("id"),
      personId: sql`${sql.param(personId, userPreferenceTable.personId)}`.as(
        "personId",
      ),
      scope: sql`${sql.param(target.scope, userPreferenceTable.scope)}`.as(
        "scope",
      ),
      scopeId: projectTable.id,
      key: sql`${sql.param(target.rowKey, userPreferenceTable.key)}`.as("key"),
      value: sql`${sql.param(value, userPreferenceTable.value)}`.as("value"),
      createdAt: sql`now()`.as("createdAt"),
      updatedAt: sql`${sql.param(updatedAt, userPreferenceTable.updatedAt)}`.as(
        "updatedAt",
      ),
    })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, target.scopeId),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
        currentProjectReachPredicate(
          identity,
          projectTable.id,
          projectTable.workspaceId,
          projectTable.organisationId,
          executor,
        ),
      ),
    );
  const [result] = await executor
    .insert(userPreferenceTable)
    .select(select)
    .onConflictDoUpdate(conflict)
    .returning({ personId: userPreferenceTable.personId });
  return result;
}

/** One SQL predicate proving three things at one statement snapshot: the workspace is live, the
 * caller is a current staff member, and every submitted id is a live active reachable project in
 * that same workspace. Duplicate ids are rejected before this runs, so cardinality is exact. */
function workspaceProjectListWriteAdmissionPredicate(
  identity: ResolvedIdentity,
  workspaceId: string,
  projectIds: readonly string[],
  executor: Executor,
) {
  const reachableProjectCount = sql`(
    SELECT count(*)
    FROM ${projectTable}
    WHERE ${and(
      eq(projectTable.workspaceId, workspaceId),
      inArray(projectTable.id, [...projectIds]),
      isNull(projectTable.deletedAt),
      isNull(projectTable.archivedAt),
      currentProjectReachPredicate(
        identity,
        projectTable.id,
        projectTable.workspaceId,
        projectTable.organisationId,
        executor,
      ),
    )}
  )`;
  return and(
    eq(workspaceTable.id, workspaceId),
    isNull(workspaceTable.deletedAt),
    currentWorkspaceStaffMembershipPredicate(
      identity,
      workspaceTable.id,
      executor,
    ),
    sql`(${reachableProjectCount}) = ${projectIds.length}`,
  );
}

/** Re-evaluate the exact write admission without writing. No-op saves still use this predicate so
 * a lost workspace or revoked project cannot be re-acknowledged. */
export async function workspaceProjectListWriteAdmissionExists(
  executor: Executor,
  identity: ResolvedIdentity,
  workspaceId: string,
  projectIds: readonly string[],
) {
  const rows = await executor
    .select({ id: workspaceTable.id })
    .from(workspaceTable)
    .where(
      workspaceProjectListWriteAdmissionPredicate(
        identity,
        workspaceId,
        projectIds,
        executor,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Statement-level upsert of the exact scoped row. The source is the live workspace row and the
 * same admission predicate is evaluated by the INSERT statement itself; a concurrent membership,
 * lifecycle or reach change therefore yields zero affected rows instead of an authorized write. */
export async function upsertWorkspaceProjectListRow(
  executor: Executor,
  identity: ResolvedIdentity,
  row: {
    personId: string;
    workspaceId: string;
    value: unknown;
    projectIds: readonly string[];
    updatedAt: Date;
  },
) {
  const { personId, workspaceId, value, projectIds, updatedAt } = row;
  const select = executor
    .select({
      id: sql`${sql.param(createId(), userPreferenceTable.id)}`.as("id"),
      personId: sql`${sql.param(personId, userPreferenceTable.personId)}`.as(
        "personId",
      ),
      scope: sql`${sql.param("workspace", userPreferenceTable.scope)}`.as(
        "scope",
      ),
      scopeId: workspaceTable.id,
      key: sql`${sql.param(WORKSPACE_PROJECT_LIST_ROW_KEY, userPreferenceTable.key)}`.as(
        "key",
      ),
      value: sql`${sql.param(value, userPreferenceTable.value)}`.as("value"),
      createdAt: sql`now()`.as("createdAt"),
      updatedAt: sql`${sql.param(updatedAt, userPreferenceTable.updatedAt)}`.as(
        "updatedAt",
      ),
    })
    .from(workspaceTable)
    .where(
      workspaceProjectListWriteAdmissionPredicate(
        identity,
        workspaceId,
        projectIds,
        executor,
      ),
    );
  const [result] = await executor
    .insert(userPreferenceTable)
    .select(select)
    .onConflictDoUpdate({
      target: [
        userPreferenceTable.personId,
        userPreferenceTable.scope,
        userPreferenceTable.scopeId,
        userPreferenceTable.key,
      ],
      targetWhere: isNotNull(userPreferenceTable.scopeId),
      set: { value, updatedAt },
    })
    .returning({ personId: userPreferenceTable.personId });
  return result;
}
