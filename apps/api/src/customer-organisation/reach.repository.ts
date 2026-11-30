import {
  and,
  eq,
  exists,
  inArray,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import db, { schema } from "../database";
import type { Executor } from "../database/executor";
import { projectServesCustomer } from "../project/repository";

/**
 * Which workspace may touch which customer organisation (docs/technical/permissions.md D-D
 * neighbour). The organisation row is instance-global, so a workspace relates to it in three
 * independent ways and each reader keeps the predicate it already had:
 *
 * - it *serves* it: a live or recoverable project in the workspace is bound to it;
 * - it holds a published, customer-visible request type assigned to it (catalogue);
 * - it *created* it (`created_by_workspace_id`, null for instance-created rows).
 *
 * Reaching is the union. Editing needs more: created here AND not shared (`organisationIsShared`).
 */

const organisation = schema.organisationTable;
const project = schema.projectTable;

/** The organisation was created by this workspace's manager. Bind to a query on `organisation`. */
export function createdByWorkspace(workspaceId: string): SQL {
  return eq(organisation.createdByWorkspaceId, workspaceId);
}

/** A live or recoverable project in the matching workspace is bound to the outer organisation. */
function projectRelation(workspaceCondition: (workspaceId: SQL) => SQL): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(project)
      .where(
        and(
          eq(project.organisationId, organisation.id),
          workspaceCondition(sql`${project.workspaceId}`),
          projectServesCustomer(),
        ),
      ),
  );
}

/** A published, customer-visible request type of the matching workspace is assigned to the outer organisation. */
function catalogueRelation(workspaceCondition: (workspaceId: SQL) => SQL): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(schema.organisationRequestTypeTable)
      .innerJoin(
        schema.requestTypeTable,
        eq(
          schema.requestTypeTable.id,
          schema.organisationRequestTypeTable.requestTypeId,
        ),
      )
      .where(
        and(
          eq(
            schema.organisationRequestTypeTable.organisationId,
            organisation.id,
          ),
          workspaceCondition(sql`${schema.requestTypeTable.workspaceId}`),
          eq(schema.requestTypeTable.published, true),
          eq(schema.requestTypeTable.customerVisible, true),
        ),
      ),
  );
}

const sameWorkspace = (workspaceId: string) => (column: SQL) =>
  sql`${column} = ${workspaceId}`;
const otherWorkspace = (workspaceId: string) => (column: SQL) =>
  sql`${column} <> ${workspaceId}`;

/**
 * `GET /api/project/organisations` for non-admins: the project-serving predicate that route
 * already used, plus the creator branch (so a manager can pick an organisation that has no
 * project yet and link its first one).
 */
function servedOrCreatedByWorkspace(workspaceId: string): SQL {
  return or(
    projectRelation(sameWorkspace(workspaceId)),
    createdByWorkspace(workspaceId),
  ) as SQL;
}

/**
 * `GET /api/project/organisations`: active customer organisations a new project may serve, with
 * this workspace's default service calendar. Instance admins see all; everyone else sees the
 * organisations their workspace serves or created.
 */
export async function listServableCustomerOrganisations(
  executor: Executor,
  workspaceId: string,
  instanceAdmin: boolean,
) {
  return executor
    .select({
      id: organisation.id,
      name: organisation.name,
      // The left join's key column: non-null exactly when this workspace has a default row.
      defaultWorkspaceId: schema.organisationProjectDefaultTable.workspaceId,
      defaultServiceCalendarId:
        schema.organisationProjectDefaultTable.serviceCalendarId,
    })
    .from(organisation)
    .leftJoin(
      schema.organisationProjectDefaultTable,
      and(
        eq(
          schema.organisationProjectDefaultTable.organisationId,
          organisation.id,
        ),
        eq(schema.organisationProjectDefaultTable.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        eq(organisation.active, true),
        eq(organisation.isInternal, false),
        isNull(organisation.deletedAt),
        instanceAdmin ? undefined : servedOrCreatedByWorkspace(workspaceId),
      ),
    )
    .orderBy(organisation.name);
}

/** The workspace reaches the outer organisation: serves it, holds a catalogue assignment, or created it. */
export function reachedByWorkspace(workspaceId: string): SQL {
  return or(
    projectRelation(sameWorkspace(workspaceId)),
    catalogueRelation(sameWorkspace(workspaceId)),
    createdByWorkspace(workspaceId),
  ) as SQL;
}

/** Another workspace serves the outer organisation: live or recoverable project, or catalogue assignment. */
export function sharedWithOtherWorkspace(exceptWorkspaceId: string): SQL {
  return or(
    projectRelation(otherWorkspace(exceptWorkspaceId)),
    catalogueRelation(otherWorkspace(exceptWorkspaceId)),
  ) as SQL;
}

export async function workspaceReachesOrganisation(
  executor: Executor,
  workspaceId: string,
  organisationId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: organisation.id })
    .from(organisation)
    .where(
      and(eq(organisation.id, organisationId), reachedByWorkspace(workspaceId)),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Another workspace serves the organisation by a live project, a recoverable project (inside its
 * purge window) or a published catalogue assignment. The union of the two existing "serves"
 * predicates. Callers that act on the answer lock the organisation row first.
 */
export async function organisationIsShared(
  executor: Executor,
  organisationId: string,
  exceptWorkspaceId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: organisation.id })
    .from(organisation)
    .where(
      and(
        eq(organisation.id, organisationId),
        sharedWithOtherWorkspace(exceptWorkspaceId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Whether this workspace created the organisation (the create-project first-link exception). */
export async function organisationCreatedByWorkspace(
  executor: Executor,
  workspaceId: string,
  organisationId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: organisation.id })
    .from(organisation)
    .where(
      and(
        eq(organisation.id, organisationId),
        createdByWorkspace(workspaceId),
        eq(organisation.isInternal, false),
        isNull(organisation.deletedAt),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The write gate for a workspace actor, evaluated inside the write transaction. The caller has
 * already taken the organisation row `FOR UPDATE`, so a second workspace cannot start serving it
 * between this check and the write (project linking takes the row `FOR SHARE` first).
 *
 * - `not_found`: the workspace does not reach the organisation. Same answer as a missing one.
 * - `shared`: reached, but not created here, or another workspace serves it. Admin-only.
 */
export async function workspaceWriteAccess(
  executor: Executor,
  workspaceId: string,
  organisationId: string,
): Promise<"ok" | "not_found" | "shared"> {
  if (
    !(await workspaceReachesOrganisation(executor, workspaceId, organisationId))
  )
    return "not_found";
  const [row] = await executor
    .select({ id: organisation.id })
    .from(organisation)
    .where(
      and(
        eq(organisation.id, organisationId),
        createdByWorkspace(workspaceId),
        sql`NOT (${sharedWithOtherWorkspace(workspaceId)})`,
      ),
    )
    .limit(1);
  return row ? "ok" : "shared";
}

/**
 * A request type is about to become (or stay) published and customer-visible. Take every
 * organisation assigned to it `FOR SHARE`, in id order, so a workspace write that already passed
 * its "not shared" check under the organisation's `FOR UPDATE` lock finishes first, and one that
 * starts later sees the new catalogue relation. Callers hold the request-type row lock already
 * (request type, then organisations); the workspace writers lock the organisation and only read
 * request types, so the order cannot cycle.
 */
export async function lockAssignedOrganisationsShared(
  executor: Executor,
  requestTypeId: string,
) {
  const assigned = await executor
    .select({ id: schema.organisationRequestTypeTable.organisationId })
    .from(schema.organisationRequestTypeTable)
    .where(
      eq(schema.organisationRequestTypeTable.requestTypeId, requestTypeId),
    );
  if (assigned.length === 0) return;
  await executor
    .select({ id: organisation.id })
    .from(organisation)
    .where(
      inArray(
        organisation.id,
        assigned.map((row) => row.id),
      ),
    )
    .orderBy(organisation.id)
    .for("share");
}

/** Names of the workspaces that created organisations, for the God Mode directory. */
export async function workspaceNamesByIds(
  ids: readonly string[],
  executor: Executor = db,
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await executor
    .select({ id: schema.workspaceTable.id, name: schema.workspaceTable.name })
    .from(schema.workspaceTable)
    .where(inArray(schema.workspaceTable.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row.name]));
}
