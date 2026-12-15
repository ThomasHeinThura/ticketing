import db from "../../database";
import { loadProjectAncestorIds } from "../../project/hierarchy.repository";
import {
  countOpenAssignedWorkItemsByPerson,
  listActiveProjectRosterCandidates,
} from "../assignment.repository";

/**
 * `GET /api/projects/{projectId}/assignable` (`docs/03-features/assignment.md` § API) --
 * the person-picker feed.
 *
 * Returns the project's roster with each person's current open-work count, **filtered to
 * the people the ACTOR may actually assign to** (the spec's own sentence: "The client
 * never filters this itself"):
 *
 * - an actor holding `work_item:assign` (AS-1) sees the whole active roster;
 * - an actor holding `work_item:update` but NOT `work_item:assign` (AS-2) sees exactly
 *   one candidate -- themselves -- because that capability lets them assign the item to
 *   themselves and nobody else. The screens section: "Where the actor may only assign
 *   themselves, the picker shows a single 'Assign to me' action rather than a disabled
 *   list of colleagues";
 * - anyone else (a viewer: `work_item:read` alone) sees an empty list, not a tease of
 *   names it could never use. The filter keys on the CAPABILITY, never on "the caller
 *   happens to have a person row" -- the ordinary review of PR #362 (F2) proved that
 *   distinction with a rostered viewer who was shown themselves.
 *
 * The roster predicate (`membership(scope = 'project', scope_id = project)` + an active
 * person) is intentionally the SAME shape `assign-work-item.ts` enforces on the write, so
 * the picker and the write cannot disagree about who is assignable. The Opus review of
 * PR #353 (S3) asks for exactly that; #359 factored the pair into `rosterWhere`.
 *
 * Open work: `AS-...` -- "Open means the assigned work item's mapped
 * `state_template.group not in ('completed', 'cancelled')`", resolved through
 * `state.state_template_id` (ADR 0011) -- never a state name. The count answers "who is
 * already loaded"; it is scoped to the PROJECT'S WORKSPACE, never the whole instance --
 * the Opus review of PR #362 (L1) measured that an unscoped count leaks activity in
 * workspaces the caller cannot read, one number at a time. The same review's L2 ask is
 * also applied below: the aggregate is restricted to the people actually being shown,
 * so a picker open does not scan the instance's whole assigned backlog.
 *
 * The roster predicate additionally pins `person.side = 'staff'` and
 * `is_placeholder = false` (the same review's L3): `data-model.md` says a placeholder
 * "can never be assigned or hold a membership" and customer people hold only
 * organisation-scoped memberships, but the database enforces neither, so the query
 * states both rules rather than trusting that no writer has ever broken them.
 */
export type AssignablePerson = {
  personId: string;
  name: string | null;
  roleName: string;
  openWorkCount: number;
  /** PR-2: on the roster of an ancestor project only (read-only inclusion), not this one. */
  inherited: boolean;
};

type RosterCandidate = {
  personId: string;
  roleName: string;
  roleRank: number;
  name: string | null;
  scopeId: string;
};

/**
 * One entry per person: a direct row on this project wins over an inherited ancestor row,
 * then the strongest role. Pure, so the PR-2 inclusion rule is unit-testable without a DB.
 */
export function dedupeRoster(
  rows: readonly RosterCandidate[],
  projectId: string,
): Map<string, { name: string | null; roleName: string; inherited: boolean }> {
  const byPerson = new Map<
    string,
    { name: string | null; roleName: string; inherited: boolean }
  >();
  const ordered = [...rows].sort((a, b) => {
    const direct =
      Number(b.scopeId === projectId) - Number(a.scopeId === projectId);
    return direct !== 0 ? direct : b.roleRank - a.roleRank;
  });
  for (const row of ordered) {
    if (!byPerson.has(row.personId)) {
      byPerson.set(row.personId, {
        name: row.name ?? null,
        roleName: row.roleName,
        inherited: row.scopeId !== projectId,
      });
    }
  }
  return byPerson;
}

export async function listAssignablePeople({
  projectId,
  workspaceId,
  callerPersonId,
  callerCanAssignAnyone,
  callerCanSelfAssign,
  readableProjectIds,
}: {
  projectId: string;
  /**
   * The project's OWN workspace, already resolved by the route middleware. The load
   * count is bounded to it (review L1) and further narrowed to projects in the workspace
   * the caller's credential can reach and read (`work_item:read`).
   */
  workspaceId: string;
  callerPersonId: string | null;
  callerCanAssignAnyone: boolean;
  callerCanSelfAssign: boolean;
  readableProjectIds?: readonly string[];
}): Promise<AssignablePerson[]> {
  // PR-2: members of a parent project are members of its children, so the roster is this
  // project plus its ancestors (same workspace, bounded depth) -- the set
  // `resolveAssigneeEligibility` accepts on the write.
  const ancestorIds = await loadProjectAncestorIds(db, workspaceId, projectId);
  const rosterRows = await listActiveProjectRosterCandidates(db, [
    projectId,
    ...ancestorIds,
  ]);

  // One row per person: the direct row first, then the strongest role (`rank` is "higher
  // wins"; roles.ts/rbac.md).
  const byPerson = dedupeRoster(rosterRows, projectId);

  const selfEntry =
    callerPersonId !== null ? byPerson.get(callerPersonId) : undefined;
  const allowed = callerCanAssignAnyone
    ? byPerson
    : callerCanSelfAssign && selfEntry !== undefined && callerPersonId !== null
      ? new Map([[callerPersonId, selfEntry]])
      : new Map<
          string,
          { name: string | null; roleName: string; inherited: boolean }
        >();

  if (allowed.size === 0) {
    return [];
  }

  const loadRows = await countOpenAssignedWorkItemsByPerson(db, {
    workspaceId,
    assigneeIds: [...allowed.keys()],
    readableProjectIds,
  });

  const loadByPerson = new Map(
    loadRows.map((row) => [row.assigneeId as string, Number(row.open)]),
  );

  return [...allowed.entries()]
    .map(([personId, entry]) => ({
      personId,
      name: entry.name,
      roleName: entry.roleName,
      inherited: entry.inherited,
      openWorkCount: loadByPerson.get(personId) ?? 0,
    }))
    .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
}

export default listAssignablePeople;
