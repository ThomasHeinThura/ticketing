import { type SQL, sql } from "drizzle-orm";

/** The caller as the reach rules see them. */
export type PortalReachViewer = { personId: string; organisationId: string };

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
