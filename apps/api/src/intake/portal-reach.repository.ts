import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { Executor } from "../database/executor";
import { workItemTable } from "../database/schema";
import {
  customerPortalOnSql,
  customerPortalScope,
} from "../feature-flag/enforce";

/** The caller as the reach rules see them. */
export type PortalReachViewer = {
  personId: string | SQL;
  organisationId: string | SQL;
};

/** Whether the viewer was added to a request as a participant; `column` names the request side. */
export function participantOf(column: SQL, viewer: PortalReachViewer): SQL {
  return sql`EXISTS (
    SELECT 1 FROM request_participant rp
    WHERE ${column} AND rp.person_id = ${viewer.personId}
  )`;
}

/**
 * The one reach rule for a work item the viewer may read through the portal, on alias `wi`. The
 * case list, the case detail and every list built on them use this fragment so they cannot
 * disagree (`CP-16`, `CP-2`).
 *
 * - The item is live and its project is a live project of the viewer's organisation that the
 *   viewer has `customer_project_access` to.
 * - Requester guard (cross-tenant): no requester, a staff requester, or a customer of the viewer's
 *   organisation. An item requested from another organisation is hidden from everyone else.
 * - Audience: the viewer is the requester or a participant, or staff shared it with the
 *   organisation. Unsharing removes only the last rule.
 *
 * `portalOn` is `customerPortalOnSql(...)` for the item's workspace and project; it is async to
 * build, so the caller passes it in rather than this fragment skipping the feature flag.
 */
export function portalReachableItemSql(
  viewer: PortalReachViewer,
  portalOn: SQL,
): SQL {
  return sql`(
    wi.deleted_at IS NULL
    AND wi.archived_at IS NULL
    AND EXISTS (
      SELECT 1
      FROM project pr
      JOIN customer_project_access cpa ON cpa.project_id = pr.id
      WHERE pr.id = wi.project_id
        AND pr.organisation_id = ${viewer.organisationId}
        AND pr.deleted_at IS NULL
        AND pr.archived_at IS NULL
        AND cpa.person_id = ${viewer.personId}
    )
    AND (
      wi.requester_id IS NULL
      OR EXISTS (
        SELECT 1 FROM person rq
        WHERE rq.id = wi.requester_id
          AND (rq.side = 'staff' OR rq.organisation_id = ${viewer.organisationId})
      )
    )
    AND (
      wi.requester_id = ${viewer.personId}
      OR wi.customer_visibility = 'organisation'
      OR ${participantOf(sql`rp.work_item_id = wi.id`, viewer)}
    )
    AND ${portalOn}
  )`;
}

/**
 * Whether at least one active customer can reach the item through a portal case. Archived work
 * drops out of the direct branch only: a submission still shows its linked item and replies.
 */
export async function canAnyCustomerReadWorkItem(
  executor: Executor,
  workItemId: string,
): Promise<boolean> {
  const scope = await customerPortalScope();
  const viewer = {
    personId: sql`p.id`,
    organisationId: sql`p.organisation_id`,
  };
  const portalOn = customerPortalOnSql(
    scope,
    sql`wi.workspace_id`,
    sql`wi.project_id`,
  );
  const result = await executor.execute<{
    readable: boolean;
  }>(sql`SELECT EXISTS (
    SELECT 1 FROM work_item wi
    JOIN project pr ON pr.id = wi.project_id AND pr.deleted_at IS NULL
    JOIN organisation org ON org.id = pr.organisation_id AND org.active AND org.deleted_at IS NULL AND org.portal_access
    JOIN person p ON p.organisation_id = org.id AND p.side = 'customer' AND p.active
    JOIN "user" u ON u.id = p.user_id AND u.banned IS NOT TRUE
    JOIN customer_project_access cpa ON cpa.project_id = pr.id AND cpa.person_id = p.id
    WHERE wi.id = ${workItemId} AND wi.deleted_at IS NULL AND ${portalOn}
    AND (SELECT count(*) FROM membership m WHERE m.person_id = p.id AND m.scope = 'organisation') = 1
    AND EXISTS (
      SELECT 1 FROM membership m JOIN role r ON r.id = m.role_id
      WHERE m.person_id = p.id AND m.scope = 'organisation' AND m.scope_id = org.id AND m.sees_all = false
        AND length(m.role_id) > 0 AND r.key = ${BUILT_IN_ROLES.customer.key}
        AND r.scope = ${BUILT_IN_ROLES.customer.scope} AND r.workspace_id IS NULL AND r.is_system = true
        AND r.rank = ${BUILT_IN_ROLES.customer.rank}
        AND r.capabilities = ${JSON.stringify(BUILT_IN_ROLES.customer.capabilities)}::jsonb
    )
    AND (
      ${portalReachableItemSql(viewer, portalOn)}
      OR EXISTS (
        SELECT 1 FROM submission s JOIN request_type rt ON rt.id = s.request_type_id
        LEFT JOIN instance_feature_flag iff ON iff.feature_key = 'feature.intake'
        LEFT JOIN workspace_feature_flag wff ON wff.workspace_id = rt.workspace_id AND wff.feature_key = 'feature.intake'
        WHERE s.work_item_id = wi.id AND s.requester_id = wi.requester_id AND s.organisation_id = p.organisation_id
          AND CASE WHEN iff.locked THEN iff.enabled ELSE COALESCE(wff.enabled, iff.enabled, false) END
          AND ${customerPortalOnSql(scope, sql`rt.workspace_id`, sql`wi.project_id`)}
          AND (s.requester_id = p.id OR ${participantOf(sql`rp.submission_id = s.id`, viewer)} OR (s.customer_visibility = 'organisation' AND (wi.customer_visibility = 'organisation' OR wi.requester_id = p.id OR ${participantOf(sql`rp.work_item_id = wi.id`, viewer)})))
      )
    )
  ) AS readable`);
  return result.rows[0]?.readable === true;
}

export function portalBacklogPartitionPredicate(partition: {
  workspaceId: string;
  projectId: string;
  stateId: string;
}) {
  return and(
    eq(workItemTable.workspaceId, partition.workspaceId),
    eq(workItemTable.projectId, partition.projectId),
    eq(workItemTable.stateId, partition.stateId),
  );
}
