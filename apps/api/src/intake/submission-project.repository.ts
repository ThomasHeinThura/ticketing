import { and, asc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { schema } from "../database";
import type { Executor } from "../database/executor";
import {
  customerPortalOnFor,
  customerPortalScope,
} from "../feature-flag/enforce";

type Viewer = { personId: string; organisationId: string };

/**
 * The project a portal submission belongs to, validated while the caller's transaction holds the
 * request type. A type with a default project always wins and `projectKey` is ignored. Otherwise
 * the key must name a live project of the viewer's organisation, in the type's workspace, with
 * the customer portal on and the viewer's own `customer_project_access` (CP-2: every miss is the
 * same 404 as an unknown request type). No key on an organisation-level type stays null.
 */
export async function resolveSubmissionProject(
  tx: Executor,
  viewer: Viewer,
  requestType: { workspaceId: string; defaultProjectId: string | null },
  projectKey: string | undefined,
): Promise<string | null> {
  if (requestType.defaultProjectId) return requestType.defaultProjectId;
  if (projectKey === undefined) return null;
  const [project] = await tx
    .select({
      id: schema.projectTable.id,
      workspaceId: schema.projectTable.workspaceId,
    })
    .from(schema.projectTable)
    .where(
      and(
        eq(schema.projectTable.slug, projectKey),
        eq(schema.projectTable.workspaceId, requestType.workspaceId),
        eq(schema.projectTable.organisationId, viewer.organisationId),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.projectTable.archivedAt),
      ),
    )
    .for("share")
    .limit(1);
  if (!project)
    throw new HTTPException(404, { message: "Request type not found" });
  const [access] = await tx
    .select({ projectId: schema.customerProjectAccessTable.projectId })
    .from(schema.customerProjectAccessTable)
    .where(
      and(
        eq(schema.customerProjectAccessTable.personId, viewer.personId),
        eq(schema.customerProjectAccessTable.projectId, project.id),
      ),
    )
    .for("share")
    .limit(1);
  if (
    !access ||
    !customerPortalOnFor(
      await customerPortalScope(),
      project.workspaceId,
      project.id,
    )
  )
    throw new HTTPException(404, { message: "Request type not found" });
  return project.id;
}

/**
 * At most `instance_setting.portal_submission_daily_cap` submissions per customer per UTC day.
 * The per-person advisory lock makes the count and the insert that follows one decision, so two
 * concurrent submissions cannot both pass at the cap.
 */
export async function assertSubmissionDailyCap(
  tx: Executor,
  personId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`portal-submission-cap:${personId}`}))`,
  );
  const [setting] = await tx
    .select({ cap: schema.instanceSettingTable.portalSubmissionDailyCap })
    .from(schema.instanceSettingTable)
    .limit(1);
  const [used] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.submissionTable)
    .where(
      and(
        eq(schema.submissionTable.requesterId, personId),
        gte(
          schema.submissionTable.createdAt,
          sql`date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
        ),
      ),
    );
  if ((used?.n ?? 0) >= (setting?.cap ?? 20))
    throw new HTTPException(429, {
      message: "Daily request limit reached; try again tomorrow",
    });
}

/**
 * The projects a customer may name on a free-form request, by workspace: the same rule
 * {@link resolveSubmissionProject} enforces, so the portal picker never offers one the server
 * would refuse. Only live projects of the viewer's organisation with the customer portal on and
 * the viewer's own `customer_project_access`.
 */
export async function reachableProjectsByWorkspace(
  executor: Executor,
  viewer: Viewer,
  workspaceIds: readonly string[],
): Promise<Map<string, Array<{ key: string; name: string }>>> {
  const byWorkspace = new Map<string, Array<{ key: string; name: string }>>();
  if (workspaceIds.length === 0) return byWorkspace;
  const rows = await executor
    .select({
      id: schema.projectTable.id,
      key: schema.projectTable.slug,
      name: schema.projectTable.name,
      workspaceId: schema.projectTable.workspaceId,
    })
    .from(schema.projectTable)
    .innerJoin(
      schema.customerProjectAccessTable,
      eq(schema.customerProjectAccessTable.projectId, schema.projectTable.id),
    )
    .where(
      and(
        inArray(schema.projectTable.workspaceId, [...workspaceIds]),
        eq(schema.projectTable.organisationId, viewer.organisationId),
        isNull(schema.projectTable.deletedAt),
        isNull(schema.projectTable.archivedAt),
        eq(schema.customerProjectAccessTable.personId, viewer.personId),
      ),
    )
    .orderBy(asc(schema.projectTable.name), asc(schema.projectTable.id));
  const scope = await customerPortalScope();
  for (const row of rows) {
    if (!customerPortalOnFor(scope, row.workspaceId, row.id)) continue;
    const list = byWorkspace.get(row.workspaceId) ?? [];
    list.push({ key: row.key, name: row.name });
    byWorkspace.set(row.workspaceId, list);
  }
  return byWorkspace;
}
