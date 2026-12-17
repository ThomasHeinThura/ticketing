import { isDeepStrictEqual } from "node:util";
import { type ResolvedIdentity, reaches } from "@taskdesk/permissions";
import { and, inArray, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AuditRequestContext } from "../audit/request-context";
import db from "../database";
import type { Executor } from "../database/executor";
import { customFieldTable } from "../database/migration-schema";
import { appendAuditSavepoint } from "../events/audit-savepoint";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../instance/observability/audit-failure-notifier";
import {
  loadAncestorIdsByProject,
  loadOwnerTeamIdsByProject,
} from "../project/hierarchy.repository";
import {
  deleteOwnSettingRow,
  getWorkspaceProjectListRow,
  listLiveProjectReachFacts,
  listLiveWorkspaceProjectReachFacts,
  listOwnSettingAddresses,
  listOwnSettingRows,
  lockOwnSettingsWrites,
  upsertOwnSettingRow,
  upsertWorkspaceProjectListRow,
  workspaceProjectListWriteAdmissionExists,
  workspaceStaffMembershipExists,
} from "./repository";
import {
  CUSTOM_FIELD_COLUMN_PATTERN,
  canonicalProjectListPreferenceRevision,
  PROJECT_LIST_NULL_REVISION,
  PROJECT_LIST_PREFERENCE_VALUE_SCHEMA,
  type ProjectListPreferenceValue,
  parseSettingKey,
  projectSettingKey,
  SAFE_SCOPE_ID_PATTERN,
  SETTINGS_MAX_KEYS_PER_REQUEST,
  SETTINGS_MAX_ROWS_PER_PERSON,
  type SettingTarget,
  TABLE_COLUMNS,
  WORKSPACE_PROJECT_LIST_ROW_KEY,
  WORKSPACE_PROJECT_LIST_WRITE_SCHEMA,
} from "./whitelist";

type Identity = ResolvedIdentity;

/** The subset of `projectIds` that exist (not soft-deleted) and that the caller reaches. */
async function reachableProjectWorkspaces(
  identity: Identity,
  projectIds: readonly string[],
): Promise<Map<string, string>> {
  if (projectIds.length === 0) return new Map();
  const projects = await listLiveProjectReachFacts(identity, projectIds);
  // PR-2: inherited project membership, read at call time (one query for all workspaces).
  const workspaceIds = [
    ...new Set(projects.map((project) => project.workspaceId)),
  ];
  const ancestorsByProject = await loadAncestorIdsByProject(db, workspaceIds);
  // TM-4 / reach step 5.
  const ownerTeams = await loadOwnerTeamIdsByProject(db, workspaceIds);
  return new Map(
    projects.flatMap((project) => {
      const reached = reaches(identity, {
        projectId: project.id,
        workspaceId: project.workspaceId,
        organisationId: project.organisationId,
        ancestorProjectIds: ancestorsByProject.get(project.id) ?? [],
        ownerTeamId: ownerTeams.get(project.id) ?? null,
      });
      return reached ? [[project.id, project.workspaceId] as const] : [];
    }),
  );
}

function projectIdsOf(targets: readonly SettingTarget[]) {
  return targets.flatMap((target) =>
    target.scope === "project" ? [target.scopeId] : [],
  );
}

type WorkspaceProjectListSettings = {
  readonly value: ProjectListPreferenceValue | null;
  readonly revision: string;
};

function unavailableProjectListNamespace() {
  return new HTTPException(404, { message: "Not found" });
}

function requireWorkspaceIdSyntax(workspaceId: string) {
  if (!SAFE_SCOPE_ID_PATTERN.test(workspaceId)) {
    throw new HTTPException(422, { message: "workspaceId: invalid syntax" });
  }
}

function parseWorkspaceProjectListWriteBody(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HTTPException(400, { message: "Invalid JSON body" });
  }
  const parsed = WORKSPACE_PROJECT_LIST_WRITE_SCHEMA.safeParse(body);
  if (!parsed.success) {
    throw new HTTPException(422, {
      message: "Invalid project list preference",
    });
  }
  return parsed.data;
}

function projectListPreferenceIds(value: ProjectListPreferenceValue) {
  return [...value.pinnedIds, ...value.order];
}

/** Live active reachable project ids in one workspace, refined through the same hierarchy and
 * owner-team facts used by the project settings routes. */
async function reachableWorkspaceProjectIds(
  identity: Identity,
  workspaceId: string,
  projectIds: readonly string[],
  executor: Executor,
): Promise<ReadonlySet<string>> {
  if (projectIds.length === 0) return new Set();
  const projects = await listLiveWorkspaceProjectReachFacts(
    identity,
    workspaceId,
    projectIds,
    executor,
  );
  const ancestorsByProject = await loadAncestorIdsByProject(executor, [
    workspaceId,
  ]);
  const ownerTeams = await loadOwnerTeamIdsByProject(executor, [workspaceId]);
  return new Set(
    projects.flatMap((project) => {
      const reached = reaches(identity, {
        projectId: project.id,
        workspaceId: project.workspaceId,
        organisationId: project.organisationId,
        ancestorProjectIds: ancestorsByProject.get(project.id) ?? [],
        ownerTeamId: ownerTeams.get(project.id) ?? null,
      });
      return reached ? [project.id] : [];
    }),
  );
}

/** Defensive stored-row projection. Stale or temporarily unreachable ids stay stored but are
 * never served, and an invalid stored value is indistinguishable from the empty state. */
function projectWorkspaceProjectListValue(
  storedValue: unknown,
  reachableProjectIds: ReadonlySet<string>,
): WorkspaceProjectListSettings {
  const parsed = PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse(storedValue);
  if (!parsed.success) {
    return { value: null, revision: PROJECT_LIST_NULL_REVISION };
  }
  const value: ProjectListPreferenceValue = {
    sort: parsed.data.sort,
    kind: parsed.data.kind,
    pinnedIds: parsed.data.pinnedIds.filter((id) =>
      reachableProjectIds.has(id),
    ),
    order: parsed.data.order.filter((id) => reachableProjectIds.has(id)),
  };
  return {
    value,
    revision: canonicalProjectListPreferenceRevision(value),
  };
}

async function readWorkspaceProjectListProjection(
  executor: Executor,
  identity: Identity,
  workspaceId: string,
  storedValue: unknown,
): Promise<WorkspaceProjectListSettings> {
  const parsed = PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse(storedValue);
  if (!parsed.success) {
    return { value: null, revision: PROJECT_LIST_NULL_REVISION };
  }
  const reachable = await reachableWorkspaceProjectIds(
    identity,
    workspaceId,
    projectListPreferenceIds(parsed.data),
    executor,
  );
  return projectWorkspaceProjectListValue(parsed.data, reachable);
}

function projectListAudit(identity: Identity, audit: AuditRequestContext) {
  return {
    actorId: identity.userId,
    actorType: "person" as const,
    ...audit,
    workspaceId: null,
    action: "user_preference.updated",
    entityType: "user_preference",
    entityId: identity.personId,
    after: { changedFields: [WORKSPACE_PROJECT_LIST_ROW_KEY] },
  };
}

async function clearWorkspaceProjectList(
  executor: Executor,
  identity: Identity,
  workspaceId: string,
  ifRevision: string | undefined,
  audit: AuditRequestContext,
) {
  const row = await getWorkspaceProjectListRow(
    executor,
    identity.personId,
    workspaceId,
  );
  let currentRevision = PROJECT_LIST_NULL_REVISION;
  if (
    row &&
    (await workspaceStaffMembershipExists(executor, identity, workspaceId))
  ) {
    currentRevision = (
      await readWorkspaceProjectListProjection(
        executor,
        identity,
        workspaceId,
        row.value,
      )
    ).revision;
  }
  if (ifRevision !== undefined && ifRevision !== currentRevision) {
    throw new HTTPException(409, { message: "settings revision conflict" });
  }

  const deleted = await deleteOwnSettingRow(executor, identity.personId, {
    scope: "workspace",
    scopeId: workspaceId,
    rowKey: WORKSPACE_PROJECT_LIST_ROW_KEY,
  });
  const auditFailed = deleted
    ? await appendAuditSavepoint(executor, projectListAudit(identity, audit))
    : false;
  return {
    response: { value: null, revision: PROJECT_LIST_NULL_REVISION },
    auditFailed,
  };
}

async function setWorkspaceProjectList(
  executor: Executor,
  identity: Identity,
  workspaceId: string,
  value: ProjectListPreferenceValue,
  ifRevision: string | undefined,
  audit: AuditRequestContext,
) {
  if (
    !(await workspaceStaffMembershipExists(executor, identity, workspaceId))
  ) {
    throw unavailableProjectListNamespace();
  }

  const row = await getWorkspaceProjectListRow(
    executor,
    identity.personId,
    workspaceId,
  );
  const parsedStored = row
    ? PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse(row.value)
    : undefined;
  const submittedIds = projectListPreferenceIds(value);
  const idsToLoad = [
    ...new Set([
      ...submittedIds,
      ...(parsedStored?.success
        ? projectListPreferenceIds(parsedStored.data)
        : []),
    ]),
  ];
  const reachable = await reachableWorkspaceProjectIds(
    identity,
    workspaceId,
    idsToLoad,
    executor,
  );
  if (submittedIds.some((id) => !reachable.has(id))) {
    throw unavailableProjectListNamespace();
  }

  const current = row
    ? projectWorkspaceProjectListValue(row.value, reachable)
    : { value: null, revision: PROJECT_LIST_NULL_REVISION };
  if (ifRevision !== undefined && ifRevision !== current.revision) {
    throw new HTTPException(409, { message: "settings revision conflict" });
  }

  const response = {
    value,
    revision: canonicalProjectListPreferenceRevision(value),
  };
  if (row && isDeepStrictEqual(row.value, value)) {
    if (
      !(await workspaceProjectListWriteAdmissionExists(
        executor,
        identity,
        workspaceId,
        submittedIds,
      ))
    ) {
      throw unavailableProjectListNamespace();
    }
    return { response, auditFailed: false };
  }

  if (!row) {
    const existing = await listOwnSettingAddresses(executor, identity.personId);
    if (existing.length + 1 > SETTINGS_MAX_ROWS_PER_PERSON) {
      throw new HTTPException(422, {
        message: "settings_limit: too many stored settings",
      });
    }
  }

  const written = await upsertWorkspaceProjectListRow(executor, identity, {
    personId: identity.personId,
    workspaceId,
    value,
    projectIds: submittedIds,
    updatedAt: new Date(),
  });
  if (!written) throw unavailableProjectListNamespace();
  const auditFailed = await appendAuditSavepoint(
    executor,
    projectListAudit(identity, audit),
  );
  return { response, auditFailed };
}

function customColumnKeys(value: unknown): string[] {
  const columns = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? Object.keys(value)
      : [];
  return columns.filter(
    (column): column is string =>
      typeof column === "string" && CUSTOM_FIELD_COLUMN_PATTERN.test(column),
  );
}

async function liveCustomFieldKeys(workspaceIds: readonly string[]) {
  const byWorkspace = new Map<string, Set<string>>();
  if (workspaceIds.length === 0) return byWorkspace;
  const rows = await db
    .select({
      workspaceId: customFieldTable.workspaceId,
      key: customFieldTable.key,
    })
    .from(customFieldTable)
    .where(
      and(
        inArray(customFieldTable.workspaceId, [...workspaceIds]),
        isNull(customFieldTable.deletedAt),
      ),
    );
  for (const row of rows) {
    const keys = byWorkspace.get(row.workspaceId) ?? new Set<string>();
    keys.add(`cf.${row.key}`);
    byWorkspace.set(row.workspaceId, keys);
  }
  return byWorkspace;
}

function filterLiveCustomColumns<T>(
  target: SettingTarget,
  value: T,
  workspaceId: string,
  registeredByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
  rejectUnknown: boolean,
): T | undefined {
  if (target.kind !== "columns" && target.kind !== "columnWidths") return value;
  const registered =
    registeredByWorkspace.get(workspaceId) ?? new Set<string>();
  const entries = customColumnKeys(value);
  const unknown = entries.filter((column) => !registered.has(column));
  if (unknown.length > 0 && rejectUnknown) {
    throw new HTTPException(422, {
      message: `${target.kind}.${target.scopeId}: custom field column unavailable`,
    });
  }
  if (target.kind === "columns") {
    const columns = value as string[];
    const filtered = columns.filter(
      (column) =>
        (TABLE_COLUMNS as readonly string[]).includes(column) ||
        registered.has(column),
    );
    return filtered.length > 0 ? (filtered as T) : undefined;
  }
  const widths = value as Record<string, number>;
  const filtered = Object.fromEntries(
    Object.entries(widths).filter(
      ([column]) =>
        (TABLE_COLUMNS as readonly string[]).includes(column) ||
        registered.has(column),
    ),
  );
  return filtered as T;
}

async function readSettings(identity: Identity) {
  const rows = await listOwnSettingRows(identity.personId);

  const reachableWorkspaces = await reachableProjectWorkspaces(
    identity,
    rows.flatMap((row) =>
      row.scope === "project" && row.scopeId ? [row.scopeId] : [],
    ),
  );
  const workspaceIds = [...new Set(reachableWorkspaces.values())];
  const hasCustomColumns = rows.some(
    (row) =>
      (row.key === "columns" || row.key === "columnWidths") &&
      customColumnKeys(row.value).length > 0,
  );
  const registeredByWorkspace = hasCustomColumns
    ? await liveCustomFieldKeys(workspaceIds)
    : new Map<string, Set<string>>();

  const settings: Record<string, unknown> = {};
  for (const row of rows) {
    const key =
      row.scope === "global"
        ? "density"
        : row.scopeId
          ? projectSettingKey(row.key, row.scopeId)
          : undefined;
    if (!key) continue;
    const target = parseSettingKey(key);
    if (!target) continue;
    // A project setting for a project the caller no longer reaches stays inert and is not served.
    const projectWorkspace =
      target.scope === "project"
        ? reachableWorkspaces.get(target.scopeId)
        : undefined;
    if (target.scope === "project" && !projectWorkspace) continue;
    // A stored value that no longer satisfies the key's schema is dropped, not served.
    const parsed = target.schema.safeParse(row.value);
    if (!parsed.success) continue;
    const filtered =
      projectWorkspace === undefined
        ? parsed.data
        : filterLiveCustomColumns(
            target,
            parsed.data,
            projectWorkspace,
            registeredByWorkspace,
            false,
          );
    if (filtered !== undefined) settings[key] = filtered;
  }
  return { settings };
}

export async function getOwnSettings(identity: Identity) {
  return readSettings(identity);
}

export async function getWorkspaceProjectListSettings(
  identity: Identity,
  workspaceId: string,
) {
  requireWorkspaceIdSyntax(workspaceId);
  if (!(await workspaceStaffMembershipExists(db, identity, workspaceId))) {
    throw unavailableProjectListNamespace();
  }
  const row = await getWorkspaceProjectListRow(
    db,
    identity.personId,
    workspaceId,
  );
  if (!row) {
    return { value: null, revision: PROJECT_LIST_NULL_REVISION };
  }
  return readWorkspaceProjectListProjection(
    db,
    identity,
    workspaceId,
    row.value,
  );
}

export async function patchWorkspaceProjectListSettings(
  identity: Identity,
  workspaceId: string,
  body: unknown,
  audit: AuditRequestContext,
) {
  requireWorkspaceIdSyntax(workspaceId);
  const write = parseWorkspaceProjectListWriteBody(body);
  const result = await db.transaction(async (tx) => {
    await lockOwnSettingsWrites(tx, identity.personId);
    if (write.value === null) {
      return clearWorkspaceProjectList(
        tx,
        identity,
        workspaceId,
        write.ifRevision,
        audit,
      );
    }
    return setWorkspaceProjectList(
      tx,
      identity,
      workspaceId,
      write.value,
      write.ifRevision,
      audit,
    );
  });
  if (result.auditFailed) {
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  }
  return result.response;
}

export async function patchOwnSettings(
  identity: Identity,
  body: Record<string, unknown>,
  audit: AuditRequestContext,
) {
  const entries = Object.entries(body);
  if (entries.length === 0) {
    throw new HTTPException(422, { message: "settings: no keys supplied" });
  }
  if (entries.length > SETTINGS_MAX_KEYS_PER_REQUEST) {
    throw new HTTPException(422, { message: "settings: too many keys" });
  }

  // Validate everything before any write: a bad key or value leaves nothing changed.
  const sets: { target: SettingTarget; value: unknown }[] = [];
  const clears: SettingTarget[] = [];
  for (const [key, value] of entries) {
    const target = parseSettingKey(key);
    if (!target) {
      throw new HTTPException(422, {
        message:
          "settings: key must be density, layout.<projectId>, listGroups.<projectId>, columns.<projectId> or columnWidths.<projectId>",
      });
    }
    if (value === null) {
      clears.push(target);
      continue;
    }
    const parsed = target.schema.safeParse(value);
    if (!parsed.success) {
      throw new HTTPException(422, {
        message: `${key}: ${parsed.error.issues[0]?.message ?? "invalid"}`,
      });
    }
    sets.push({ target, value: parsed.data });
  }

  // Reach is required to SET a layout. Clearing the caller's own row needs no reach, so a stale
  // row for a project the caller lost cannot get stuck; the result is the same whether or not
  // the row or the project existed, so it reveals nothing (ST-15).
  const projectIds = projectIdsOf(sets.map(({ target }) => target));
  const reachableWorkspaces = await reachableProjectWorkspaces(
    identity,
    projectIds,
  );
  if (projectIds.some((id) => !reachableWorkspaces.has(id))) {
    // Existence and reach are indistinguishable (404), and nothing is written.
    throw new HTTPException(404, { message: "Project not found" });
  }

  const needsCustomFieldRegistry = sets.some(
    ({ target, value }) =>
      (target.kind === "columns" || target.kind === "columnWidths") &&
      customColumnKeys(value).length > 0,
  );
  const registeredByWorkspace = needsCustomFieldRegistry
    ? await liveCustomFieldKeys([...new Set(reachableWorkspaces.values())])
    : new Map<string, Set<string>>();
  const validatedSets = sets.map(({ target, value }) => {
    if (target.scope !== "project") return { target, value };
    const workspaceId = reachableWorkspaces.get(target.scopeId);
    if (!workspaceId)
      throw new HTTPException(404, { message: "Project not found" });
    const filtered = filterLiveCustomColumns(
      target,
      value,
      workspaceId,
      registeredByWorkspace,
      true,
    );
    if (filtered === undefined)
      throw new HTTPException(422, {
        message: `${target.kind}.${target.scopeId}: at least one live column is required`,
      });
    return { target, value: filtered };
  });

  const auditFailed = await db.transaction(async (tx) => {
    // One person's settings writes are serialised so the row cap below is exact, not a soft
    // bound (ST-16). The lock is per person, released at commit/rollback.
    await lockOwnSettingsWrites(tx, identity.personId);

    // Clears first, so a request that clears and sets is judged against the cap afterwards.
    const changedClears: SettingTarget[] = [];
    for (const target of clears) {
      if (await deleteOwnSettingRow(tx, identity.personId, target))
        changedClears.push(target);
    }

    // Row cap (ST-16). Replacing an existing row is always allowed.
    const existing = await listOwnSettingAddresses(tx, identity.personId);
    const address = (r: {
      scope: string;
      scopeId: string | null;
      key: string;
    }) => `${r.scope}:${r.scopeId ?? ""}:${r.key}`;
    const have = new Set(existing.map(address));
    const stored = new Map(existing.map((row) => [address(row), row.value]));
    const changedSets = validatedSets.filter(
      ({ target, value }) =>
        !isDeepStrictEqual(
          stored.get(
            address({
              scope: target.scope,
              scopeId: target.scopeId,
              key: target.rowKey,
            }),
          ),
          value,
        ),
    );
    const unchangedProjectIds = [
      ...new Set(
        validatedSets.flatMap((entry) =>
          !changedSets.includes(entry) && entry.target.scope === "project"
            ? [entry.target.scopeId]
            : [],
        ),
      ),
    ];
    if (unchangedProjectIds.length) {
      const stillReached = await listLiveProjectReachFacts(
        identity,
        unchangedProjectIds,
        tx,
      );
      if (stillReached.length !== unchangedProjectIds.length)
        throw new HTTPException(404, { message: "Project not found" });
    }
    const newRows = validatedSets.filter(
      (s) =>
        !have.has(
          address({
            scope: s.target.scope,
            scopeId: s.target.scopeId,
            key: s.target.rowKey,
          }),
        ),
    ).length;
    if (existing.length + newRows > SETTINGS_MAX_ROWS_PER_PERSON) {
      throw new HTTPException(422, {
        message: "settings_limit: too many stored settings",
      });
    }

    const now = new Date();
    for (const { target, value } of changedSets) {
      const row = await upsertOwnSettingRow(tx, identity, {
        personId: identity.personId,
        target: {
          scope: target.scope,
          scopeId: target.scopeId,
          rowKey: target.rowKey,
        },
        value,
        updatedAt: now,
      });
      if (!row) throw new HTTPException(404, { message: "Project not found" });
    }
    if (!changedSets.length && !changedClears.length) return false;
    return appendAuditSavepoint(tx, {
      actorId: identity.userId,
      actorType: "person",
      ...audit,
      workspaceId: null,
      action: "user_preference.updated",
      entityType: "user_preference",
      entityId: identity.personId,
      after: {
        changedFields: [
          ...new Set([
            ...changedSets.map(({ target }) => target.kind),
            ...changedClears.map((target) => target.kind),
          ]),
        ].sort(),
        projectIds: [
          ...new Set(
            [
              ...changedSets.map(({ target }) => target),
              ...changedClears,
            ].flatMap((target) =>
              target.scope === "project" ? [target.scopeId] : [],
            ),
          ),
        ].sort(),
      },
    });
  });
  if (auditFailed) await notifyCurrentInstanceAdminsOfAuditFailure("mutation");

  return readSettings(identity);
}
