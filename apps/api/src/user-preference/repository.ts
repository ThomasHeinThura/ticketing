import { createId } from "@paralleldrive/cuid2";
import type { JsonValue } from "@taskdesk/domain";
import type { ResolvedIdentity } from "@taskdesk/permissions";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import {
  currentProjectReachPredicate,
  currentStaffPrincipalPredicate,
  currentWorkspaceStaffMembershipPredicate,
  persistedProjectReachPredicate,
  persistedWorkspaceStaffMembershipPredicate,
} from "../database/repositories/identity-scope.repository";
import {
  projectTable,
  userPreferenceTable,
  workspaceTable,
} from "../database/schema";
import { isServicePrincipalId } from "../permissions/service-principal";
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

/** Persisted workspace admission and project reach for a stored project-list value, read in
 * one statement snapshot. The persisted predicates intentionally re-read live staff, role and
 * team facts rather than trusting the identity resolved when the request started. */
export async function readPersistedWorkspaceProjectListFacts(
  executor: Executor,
  identity: ResolvedIdentity,
  workspaceId: string,
  projectIds: readonly string[],
): Promise<{ workspaceOk: boolean; reachableIds: Set<string> }> {
  const workspaceAdmission = exists(
    executor
      .select({ one: sql`1` })
      .from(workspaceTable)
      .where(
        and(
          eq(workspaceTable.id, workspaceId),
          isNull(workspaceTable.deletedAt),
          persistedWorkspaceStaffMembershipPredicate(
            identity,
            workspaceTable.id,
            executor,
          ),
        ),
      ),
  );

  if (projectIds.length === 0) {
    const result = await executor.execute(sql`
      SELECT ${workspaceAdmission} AS workspace_ok
    `);
    const row = (
      result.rows as unknown as readonly { workspace_ok: boolean }[]
    )[0];
    return { workspaceOk: row?.workspace_ok === true, reachableIds: new Set() };
  }

  const result = await executor.execute(sql`
    WITH workspace_admission AS (
      SELECT ${workspaceAdmission} AS workspace_ok
    ),
    requested_ids(id) AS (
      SELECT DISTINCT unnest(${sqlTextArray(projectIds)})
    ),
    reachable_ids(id) AS (
      SELECT requested_ids.id
      FROM requested_ids
      CROSS JOIN workspace_admission
      INNER JOIN ${projectTable} ON ${projectTable.id} = requested_ids.id
      WHERE workspace_admission.workspace_ok
        AND ${and(
          eq(projectTable.workspaceId, workspaceId),
          isNull(projectTable.deletedAt),
          isNull(projectTable.archivedAt),
          persistedProjectReachPredicate(
            identity,
            projectTable.id,
            projectTable.workspaceId,
            projectTable.organisationId,
            executor,
          ),
        )}
    )
    SELECT
      workspace_admission.workspace_ok,
      reachable_ids.id AS reachable_id
    FROM workspace_admission
    LEFT JOIN reachable_ids ON true
  `);
  const rows = result.rows as unknown as readonly {
    readonly workspace_ok: boolean;
    readonly reachable_id: string | null;
  }[];
  return {
    workspaceOk: rows[0]?.workspace_ok === true,
    reachableIds: new Set(
      rows.flatMap((row) => (row.reachable_id ? [row.reachable_id] : [])),
    ),
  };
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

/** Count every settings row covered by the per-person cap without loading their JSON values. */
export async function countOwnSettingRows(
  executor: Executor,
  personId: string,
): Promise<number> {
  const rows = await executor
    .select({ value: sql<number>`count(*)::int` })
    .from(userPreferenceTable)
    .where(settingsCapRowsFilter(personId));
  return rows[0]?.value ?? 0;
}

/** Load values only for the exact flat rows an aggregate write touches. Workspace project-list
 * payloads count toward the row cap above but are never needed for aggregate no-op decisions. */
export async function listOwnSettingRowsForTargets(
  executor: Executor,
  personId: string,
  targets: readonly SettingRowTarget[],
): Promise<UserPreferenceSettingRow[]> {
  if (targets.length === 0) return [];
  const rows = await executor
    .select({
      scope: userPreferenceTable.scope,
      scopeId: userPreferenceTable.scopeId,
      key: userPreferenceTable.key,
      value: userPreferenceTable.value,
    })
    .from(userPreferenceTable)
    .where(
      and(
        eq(userPreferenceTable.personId, personId),
        or(
          ...targets.map((target) =>
            and(
              eq(userPreferenceTable.scope, target.scope),
              eq(userPreferenceTable.key, target.rowKey),
              target.scopeId === null
                ? isNull(userPreferenceTable.scopeId)
                : eq(userPreferenceTable.scopeId, target.scopeId),
            ),
          ),
        ),
      ),
    );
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

export type WorkspaceProjectListProjectionFacts = {
  readonly visibleStoredIds: readonly string[];
  readonly hiddenStoredIds: readonly string[];
};

export type WorkspaceProjectListWriteVerification = {
  readonly workspaceOk: boolean;
  readonly submittedOk: boolean;
  readonly projectionOk: boolean;
};

export type WorkspaceProjectListUpsertResult =
  WorkspaceProjectListWriteVerification & {
    readonly capOk: boolean;
    readonly written: boolean;
  };

export type WorkspaceProjectListDeleteResult =
  WorkspaceProjectListWriteVerification & {
    readonly deleted: boolean;
  };

type WorkspaceProjectListVerificationInput = {
  readonly workspaceId: string;
  readonly projectIds: readonly string[];
  readonly projection: WorkspaceProjectListProjectionFacts;
  readonly verifyProjection: boolean;
};

function sqlTextArray(values: readonly string[]) {
  if (values.length === 0) return sql`ARRAY[]::text[]`;
  return sql`ARRAY[${sql.join([...values], sql`, `)}]::text[]`;
}

/** Common table expressions for one write-decision snapshot. Reach is evaluated once over the
 * union of submitted and stored ids and is qualified by live workspace admission, so an
 * independent project grant never keeps a project visible after that admission is gone. The
 * checks derive workspace admission, submitted-id admission, and stability of the stored
 * projection the client's revision was based on. PostgreSQL evaluates every branch of one
 * statement at the same snapshot, including the data-modifying CTEs that consume `checks`. */
function workspaceProjectListWriteCtes(
  identity: ResolvedIdentity,
  input: WorkspaceProjectListVerificationInput,
  executor: Executor,
  options: {
    readonly revisionOkWithWorkspace?: boolean;
    readonly revisionOkWithoutWorkspace?: boolean;
    readonly usePersistedWorkspaceMembership?: boolean;
  } = {},
) {
  const { workspaceId, projectIds, projection, verifyProjection } = input;
  const revisionOkWithWorkspace = options.revisionOkWithWorkspace !== false;
  const revisionOkWithoutWorkspace =
    options.revisionOkWithoutWorkspace === true;
  const requestWorkspaceMembership = isServicePrincipalId(identity.userId)
    ? currentWorkspaceStaffMembershipPredicate(
        identity,
        workspaceTable.id,
        executor,
      )
    : and(
        currentStaffPrincipalPredicate(identity, executor),
        currentWorkspaceStaffMembershipPredicate(
          identity,
          workspaceTable.id,
          executor,
        ),
      );
  const requestWorkspaceAdmission = exists(
    executor
      .select({ one: sql`1` })
      .from(workspaceTable)
      .where(
        and(
          eq(workspaceTable.id, workspaceId),
          isNull(workspaceTable.deletedAt),
          requestWorkspaceMembership,
        ),
      ),
  );
  const persistedWorkspaceAdmission = exists(
    executor
      .select({ one: sql`1` })
      .from(workspaceTable)
      .where(
        and(
          eq(workspaceTable.id, workspaceId),
          isNull(workspaceTable.deletedAt),
          persistedWorkspaceStaffMembershipPredicate(
            identity,
            workspaceTable.id,
            executor,
          ),
        ),
      ),
  );
  const projectionStable = verifyProjection
    ? sql`(
        (
          SELECT count(*)
          FROM visible_stored_ids
          INNER JOIN projection_reachable_ids ON projection_reachable_ids.id = visible_stored_ids.id
        ) = ${projection.visibleStoredIds.length}::bigint
        AND NOT EXISTS (
          SELECT 1
          FROM hidden_stored_ids
          INNER JOIN projection_reachable_ids ON projection_reachable_ids.id = hidden_stored_ids.id
        )
      )`
    : sql`true`;
  const projectionOk = verifyProjection
    ? sql`(
        (
          admission_checks.persisted_workspace_ok
          AND ${revisionOkWithWorkspace}
          AND ${projectionStable}
        )
        OR (
          NOT admission_checks.persisted_workspace_ok
          AND ${revisionOkWithoutWorkspace}
        )
      )`
    : sql`true`;
  const projectionCtes = verifyProjection
    ? sql`,
projection_ids(id) AS (
  SELECT id FROM visible_stored_ids
  UNION
  SELECT id FROM hidden_stored_ids
),
projection_reachable_ids(id) AS (
  SELECT projection_ids.id
  FROM projection_ids
  CROSS JOIN workspace_admission
  INNER JOIN ${projectTable} ON ${projectTable.id} = projection_ids.id
  WHERE workspace_admission.persisted_workspace_ok
    AND ${and(
      eq(projectTable.workspaceId, workspaceId),
      isNull(projectTable.deletedAt),
      isNull(projectTable.archivedAt),
      persistedProjectReachPredicate(
        identity,
        projectTable.id,
        projectTable.workspaceId,
        projectTable.organisationId,
        executor,
      ),
    )}
)`
    : sql``;
  const selectedWorkspaceOk = options.usePersistedWorkspaceMembership
    ? sql`admission_checks.persisted_workspace_ok`
    : sql`admission_checks.request_workspace_ok`;

  return sql`
workspace_admission AS (
  SELECT
    ${requestWorkspaceAdmission} AS request_workspace_ok,
    ${persistedWorkspaceAdmission} AS persisted_workspace_ok
),
submitted_ids(id) AS (
  SELECT DISTINCT unnest(${sqlTextArray(projectIds)})
),
visible_stored_ids(id) AS (
  SELECT DISTINCT unnest(${sqlTextArray(projection.visibleStoredIds)})
),
hidden_stored_ids(id) AS (
  SELECT DISTINCT unnest(${sqlTextArray(projection.hiddenStoredIds)})
),
submitted_reachable_ids(id) AS (
  SELECT submitted_ids.id
  FROM submitted_ids
  CROSS JOIN workspace_admission
  INNER JOIN ${projectTable} ON ${projectTable.id} = submitted_ids.id
  WHERE workspace_admission.request_workspace_ok
    AND ${and(
      eq(projectTable.workspaceId, workspaceId),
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
)${projectionCtes},
admission_checks AS (
  SELECT
    workspace_admission.request_workspace_ok,
    workspace_admission.persisted_workspace_ok,
    (
      SELECT count(*)
      FROM submitted_ids
      INNER JOIN submitted_reachable_ids ON submitted_reachable_ids.id = submitted_ids.id
    ) = ${projectIds.length}::bigint AS submitted_ok
  FROM workspace_admission
),
checks AS (
  SELECT
    admission_checks.request_workspace_ok,
    admission_checks.persisted_workspace_ok,
    ${selectedWorkspaceOk} AS workspace_ok,
    admission_checks.submitted_ok,
    ${projectionOk} AS projection_ok
  FROM admission_checks
)`;
}

type WorkspaceProjectListVerificationRow = {
  readonly workspace_ok: boolean;
  readonly submitted_ok: boolean;
  readonly projection_ok: boolean;
};

function verificationFromRow(
  row: WorkspaceProjectListVerificationRow,
): WorkspaceProjectListWriteVerification {
  return {
    workspaceOk: row.workspace_ok,
    submittedOk: row.submitted_ok,
    projectionOk: row.projection_ok,
  };
}

/** Re-evaluate workspace admission, submitted reach and projection stability in one statement
 * without writing. Exact no-op saves use this so they cannot re-acknowledge a lost workspace,
 * a revoked project, or a revision whose projection stopped matching current reach. */
export async function verifyWorkspaceProjectListWrite(
  executor: Executor,
  identity: ResolvedIdentity,
  input: WorkspaceProjectListVerificationInput,
  options: {
    readonly usePersistedWorkspaceMembership?: boolean;
  } = {},
): Promise<WorkspaceProjectListWriteVerification> {
  const result = await executor.execute(sql`
    WITH ${workspaceProjectListWriteCtes(identity, input, executor, options)}
    SELECT
      checks.workspace_ok,
      checks.submitted_ok,
      checks.projection_ok
    FROM checks
  `);
  const row = (
    result.rows as unknown as readonly WorkspaceProjectListVerificationRow[]
  )[0];
  if (!row) throw new Error("project-list verification returned no row");
  return verificationFromRow(row);
}

/** Statement-level upsert of the exact scoped row. The write source consumes the one-statement
 * verification facts, so a membership, lifecycle, reach or projection change committed after the
 * service pre-check yields no write and enough facts for the service to choose `404` vs `409`. */
export async function upsertWorkspaceProjectListRow(
  executor: Executor,
  identity: ResolvedIdentity,
  row: {
    personId: string;
    workspaceId: string;
    value: unknown;
    projectIds: readonly string[];
    projection: WorkspaceProjectListProjectionFacts;
    verifyProjection: boolean;
    maxRowsPerPerson: number;
    updatedAt: Date;
  },
): Promise<WorkspaceProjectListUpsertResult> {
  const {
    personId,
    workspaceId,
    value,
    projectIds,
    projection,
    verifyProjection,
    maxRowsPerPerson,
    updatedAt,
  } = row;
  const result = await executor.execute(sql`
    WITH ${workspaceProjectListWriteCtes(
      identity,
      { workspaceId, projectIds, projection, verifyProjection },
      executor,
    )},
cap_checks AS (
  SELECT (
    EXISTS (
      SELECT 1
      FROM ${userPreferenceTable}
      WHERE ${userPreferenceTable.personId} = ${personId}
        AND ${userPreferenceTable.scope} = 'workspace'
        AND ${userPreferenceTable.scopeId} = ${workspaceId}
        AND ${userPreferenceTable.key} = ${WORKSPACE_PROJECT_LIST_ROW_KEY}
    )
    OR (
      SELECT count(*)
      FROM ${userPreferenceTable}
      WHERE ${settingsCapRowsFilter(personId)}
    ) < ${maxRowsPerPerson}
  ) AS cap_ok
),
written AS (
      INSERT INTO ${userPreferenceTable} (
        id,
        person_id,
        scope,
        scope_id,
        key,
        value,
        created_at,
        updated_at
      )
      SELECT
        ${sql.param(createId(), userPreferenceTable.id)},
        ${sql.param(personId, userPreferenceTable.personId)},
        ${sql.param("workspace", userPreferenceTable.scope)},
        ${sql.param(workspaceId, userPreferenceTable.scopeId)},
        ${sql.param(WORKSPACE_PROJECT_LIST_ROW_KEY, userPreferenceTable.key)},
        ${sql.param(value, userPreferenceTable.value)},
        now(),
        ${sql.param(updatedAt, userPreferenceTable.updatedAt)}
      FROM checks
      CROSS JOIN cap_checks
      WHERE checks.request_workspace_ok
        AND checks.submitted_ok
        AND checks.projection_ok
        AND cap_checks.cap_ok
      ON CONFLICT (person_id, scope, scope_id, key)
      WHERE scope_id IS NOT NULL
      DO UPDATE SET
        value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at
      RETURNING person_id
    )
    SELECT
      checks.request_workspace_ok AS workspace_ok,
      checks.submitted_ok,
      checks.projection_ok,
      cap_checks.cap_ok,
      EXISTS (SELECT 1 FROM written) AS written
    FROM checks
    CROSS JOIN cap_checks
  `);
  const resultRow = (
    result.rows as unknown as readonly (WorkspaceProjectListVerificationRow & {
      readonly cap_ok: boolean;
      readonly written: boolean;
    })[]
  )[0];
  if (!resultRow) throw new Error("project-list upsert returned no row");
  return {
    ...verificationFromRow(resultRow),
    capOk: resultRow.cap_ok,
    written: resultRow.written,
  };
}

/** Statement-level clear of the caller's exact scoped row. Clear itself is owner-scoped rather
 * than workspace-admission scoped (ST-15); a revisioned clear still verifies the stored
 * visible/hidden projection while the workspace is admitted. When the statement snapshot has no
 * workspace admission, `revisionOkWithoutWorkspace` encodes whether the caller supplied the
 * deterministic empty-state revision, which is the only revision basis ST-15 admits there. */
export async function deleteWorkspaceProjectListRow(
  executor: Executor,
  identity: ResolvedIdentity,
  row: {
    personId: string;
    workspaceId: string;
    projection: WorkspaceProjectListProjectionFacts;
    revisionOkWithWorkspace?: boolean;
    revisionOkWithoutWorkspace?: boolean;
  },
): Promise<WorkspaceProjectListDeleteResult> {
  const {
    personId,
    workspaceId,
    projection,
    revisionOkWithWorkspace = true,
    revisionOkWithoutWorkspace = false,
  } = row;
  const result = await executor.execute(sql`
    WITH ${workspaceProjectListWriteCtes(
      identity,
      { workspaceId, projectIds: [], projection, verifyProjection: true },
      executor,
      {
        revisionOkWithWorkspace,
        revisionOkWithoutWorkspace,
        usePersistedWorkspaceMembership: true,
      },
    )},
deleted AS (
      DELETE FROM ${userPreferenceTable} AS up
      USING checks
      WHERE up.person_id = ${personId}
        AND up.scope = 'workspace'
        AND up.scope_id = ${workspaceId}
        AND up.key = ${WORKSPACE_PROJECT_LIST_ROW_KEY}
        AND checks.submitted_ok
        AND checks.projection_ok
      RETURNING up.id
    )
    SELECT
      checks.workspace_ok,
      checks.submitted_ok,
      checks.projection_ok,
      EXISTS (SELECT 1 FROM deleted) AS deleted
    FROM checks
  `);
  const resultRow = (
    result.rows as unknown as readonly (WorkspaceProjectListVerificationRow & {
      readonly deleted: boolean;
    })[]
  )[0];
  if (!resultRow) throw new Error("project-list delete returned no row");
  return {
    ...verificationFromRow(resultRow),
    deleted: resultRow.deleted,
  };
}
