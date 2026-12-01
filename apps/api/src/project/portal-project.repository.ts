import { and, eq, isNull } from "drizzle-orm";
import db, { schema } from "../database";
import { customerProjectAccessExists } from "../database/repositories/identity-scope.repository";
import {
  type CustomerPortalScope,
  customerPortalOnSql,
  customerPortalScope,
} from "../feature-flag/enforce";
import type { PortalViewer } from "../intake/repository";

/**
 * The reach rules of the customer's projects, kept in one repository file so the project list,
 * the project detail and the Work tab cannot disagree (`CP-1`, `CP-2`).
 */

/** The organisation's live projects granted to this customer person with the customer portal on. */
export function visibleProjects(
  viewer: PortalViewer,
  scope: CustomerPortalScope | null,
) {
  return and(
    eq(schema.projectTable.organisationId, viewer.organisationId),
    customerProjectAccessExists(
      viewer.personId,
      viewer.organisationId,
      schema.projectTable.id,
    ),
    isNull(schema.projectTable.deletedAt),
    isNull(schema.projectTable.archivedAt),
    customerPortalOnSql(
      scope,
      schema.projectTable.workspaceId,
      schema.projectTable.id,
    ),
  );
}

/**
 * A project's milestones the customer may see. A hidden milestone is absent, so it can reach
 * neither the portal list nor the go-live date derived from it.
 */
export function customerVisibleMilestones(projectId: string) {
  return and(
    eq(schema.milestoneTable.projectId, projectId),
    eq(schema.milestoneTable.customerVisible, true),
  );
}

/** The key of the viewer's project `key`, or `null` for any project outside their reach. */
export async function findVisiblePortalProjectKey(
  viewer: PortalViewer,
  key: string,
): Promise<string | null> {
  const [project] = await db
    .select({ key: schema.projectTable.slug })
    .from(schema.projectTable)
    .where(
      and(
        eq(schema.projectTable.slug, key),
        visibleProjects(viewer, await customerPortalScope()),
      ),
    )
    .limit(1);
  return project?.key ?? null;
}
