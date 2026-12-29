import { type SQL, sql } from "drizzle-orm";
import {
  customerPortalOnSql,
  type customerPortalScope,
} from "../feature-flag/enforce";
import {
  participantOf,
  portalReachableItemSql,
} from "./portal-reach.repository";
import type { PortalViewer } from "./repository";

/**
 * The SQL behind the customer's case list: every case the viewer may read, as one row shape. It
 * lives in a repository file so the reach rules compose here and nowhere else (`check:queries`).
 */

/**
 * `portalCustomerStatus` in SQL for a submission state (`null` for a request raised by staff,
 * which behaves like an accepted submission) and its work item columns.
 */
function customerStatusSql(submissionState: SQL): SQL {
  const workItemStatus = sql`CASE
    WHEN wi.id IS NULL THEN 'in_progress'
    WHEN stt."group" = 'cancelled' THEN 'closed'
    WHEN wi.resolved_at IS NOT NULL OR stt."group" = 'completed' THEN 'resolved'
    WHEN EXISTS (
      SELECT 1 FROM sla_pause sp
      WHERE sp.work_item_id = wi.id
        AND sp.reason = 'waiting_customer'
        AND sp.ended_at IS NULL
    ) THEN 'need_more_info'
    ELSE 'in_progress'
  END`;
  return sql`CASE
    WHEN ${submissionState} IS NULL THEN ${workItemStatus}
    WHEN ${submissionState} = 'new' THEN 'received'
    WHEN ${submissionState} = 'clarifying' THEN 'need_more_info'
    WHEN ${submissionState} = 'declined' THEN 'declined'
    WHEN ${submissionState} = 'withdrawn' THEN 'withdrawn'
    WHEN ${submissionState} IN ('accepted', 'duplicate') THEN ${workItemStatus}
    ELSE 'received'
  END`;
}

/**
 * Snapshots of mapped answers shown by the pinned form. The SQL rechecks each snapshot so
 * concurrent changes cannot cause a stale visibility decision to reveal an answer.
 */
export type VisibleSnapshot = { id: string; data: unknown; schema: unknown };
export type HiddenMapped = {
  title: VisibleSnapshot[];
  priority: VisibleSnapshot[];
};

/** The stored answer of the form field mapped to `title` or `priority` on the pinned version. */
function mappedFormValue(
  field: "title" | "priority",
  visibleSnapshots?: readonly VisibleSnapshot[],
): SQL {
  const stored = sql`s.form_data ->> (
    SELECT f ->> 'key'
    FROM jsonb_array_elements(COALESCE(rtv.form_schema -> 'fields', '[]'::jsonb)) f
    WHERE f -> 'mapsTo' ->> 'field' = ${field}
    LIMIT 1
  )`;
  if (!visibleSnapshots) return sql`btrim(${stored})`;
  return sql`btrim(CASE
    WHEN NOT ${mappedFieldNeedsCheck(field)} OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(${JSON.stringify(visibleSnapshots)}::jsonb) v
      WHERE v ->> 'id' = s.id AND v -> 'data' = s.form_data
        AND v -> 'schema' = rtv.form_schema
    ) THEN ${stored} ELSE NULL
  END)`;
}

/**
 * Whether the pinned version's field mapped to `title`/`priority` could be hidden for some answers
 * (it has a `showIf`) or never carries an answer (a file field). Only such submissions need the
 * visibility check; an unconditional mapped field is always shown.
 */
export function mappedFieldNeedsCheck(field: "title" | "priority"): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM jsonb_array_elements(COALESCE(rtv.form_schema -> 'fields', '[]'::jsonb)) f
    WHERE f -> 'mapsTo' ->> 'field' = ${field}
      AND (jsonb_typeof(f -> 'showIf') = 'object' OR f ->> 'type' = 'file')
  )`;
}

export type CaseSourceContext = {
  viewer: PortalViewer;
  /** Workspaces where `feature.intake` is on; submissions elsewhere are not listed. */
  intakeWorkspaceIds: string[];
  portalScope: Awaited<ReturnType<typeof customerPortalScope>>;
  /** Visible mapped answer snapshots; see {@link hiddenMappedValues}. */
  hiddenMapped?: HiddenMapped;
  /** Only rows that carry a work item: a submission nobody has accepted yet is not work. */
  workOnly?: boolean;
};

/**
 * Every case the viewer may read, as one row shape. Columns: source, id, ref, title,
 * request_type_name, priority, title_from_form, priority_from_form, customer_status, created_at, updated_at, closed_at, project_*,
 * requester_id, customer_visibility, work_item_id, start_date, due_date.
 */
export function caseSourceSql(context: CaseSourceContext): SQL {
  const { viewer, intakeWorkspaceIds, portalScope, hiddenMapped, workOnly } =
    context;
  const submissionOwnOrParticipant = sql`(
    s.requester_id = ${viewer.personId}
    OR ${participantOf(sql`rp.submission_id = s.id`, viewer)}
  )`;
  const submissionEffectiveProjectId = sql`COALESCE(
    (SELECT wi_p.project_id FROM work_item wi_p WHERE wi_p.id = s.work_item_id),
    s.project_id,
    rtv.default_project_id,
    rt.default_project_id
  )`;
  const submissionPortalOn = customerPortalOnSql(
    portalScope,
    sql`rt.workspace_id`,
    submissionEffectiveProjectId,
  );
  const workItemPortalOn = customerPortalOnSql(
    portalScope,
    sql`wi.workspace_id`,
    sql`wi.project_id`,
  );
  const submissions = intakeWorkspaceIds.length
    ? sql`
    SELECT
      'submission'::text AS source,
      s.id AS id,
      'SUB-' || s.number::text AS ref,
      COALESCE(NULLIF(wi.title, ''), NULLIF(${mappedFormValue("title", hiddenMapped?.title)}, ''), '') AS title,
      rt.name AS request_type_name,
      CASE
        WHEN wi.id IS NOT NULL THEN wi.priority
        ELSE ${mappedFormValue("priority", hiddenMapped?.priority)}
      END AS priority,
      -- Whether title and priority came from the stored answers (not the work item): the rows
      -- {@link withVisibleMappedValues} must check against the form's visibility rules.
      NULLIF(wi.title, '') IS NULL AS title_from_form,
      wi.id IS NULL AS priority_from_form,
      ${customerStatusSql(sql`s.state`)} AS customer_status,
      s.created_at AS created_at,
      GREATEST(s.updated_at, wi.updated_at AT TIME ZONE 'UTC') AS updated_at,
      CASE
        WHEN s.state = 'declined' THEN s.updated_at
        WHEN wi.resolved_at IS NOT NULL THEN wi.resolved_at AT TIME ZONE 'UTC'
        WHEN stt."group" IN ('completed', 'cancelled') THEN wi.updated_at AT TIME ZONE 'UTC'
        ELSE NULL
      END AS closed_at,
      p.id AS project_id,
      p.slug AS project_key,
      p.name AS project_name,
      s.requester_id AS requester_id,
      s.customer_visibility AS customer_visibility,
      wi.id AS work_item_id,
      wi.start_date AT TIME ZONE 'UTC' AS start_date,
      wi.due_date AT TIME ZONE 'UTC' AS due_date
    FROM submission s
    JOIN request_type rt ON rt.id = s.request_type_id
    JOIN request_type_version rtv ON rtv.id = s.request_type_version_id
    LEFT JOIN work_item wi
      ON wi.id = s.work_item_id
      AND wi.requester_id = s.requester_id
      AND wi.deleted_at IS NULL
    LEFT JOIN state st ON st.id = wi.state_id
    LEFT JOIN state_template stt ON stt.id = st.state_template_id
    LEFT JOIN project p
      ON p.id = ${submissionEffectiveProjectId}
      AND p.organisation_id = ${viewer.organisationId}
      AND p.deleted_at IS NULL
    WHERE s.organisation_id = ${viewer.organisationId}
      AND (
        ${submissionEffectiveProjectId} IS NULL
        OR (
          p.id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM customer_project_access cpa
            WHERE cpa.person_id = ${viewer.personId}
              AND cpa.project_id = p.id
          )
        )
      )
      -- Work listings never show an archived item (direct items already exclude them).
      ${workOnly ? sql`AND wi.archived_at IS NULL` : sql``}
      AND (${submissionOwnOrParticipant} OR s.customer_visibility = 'organisation')
      AND (
        ${submissionOwnOrParticipant}
        OR wi.id IS NULL
        OR wi.customer_visibility = 'organisation'
        OR wi.requester_id = ${viewer.personId}
        OR ${participantOf(sql`rp.work_item_id = wi.id`, viewer)}
      )
      AND rt.workspace_id IN (${sql.join(
        intakeWorkspaceIds.map((id) => sql`${id}`),
        sql`, `,
      )})
      AND ${submissionPortalOn}`
    : null;
  // Skip only an item the viewer already gets through a submission that projects it: same
  // requester (a submission shows its item's fields only while the requester matches) and a
  // submission this viewer can read, with the same audience rules as the submission branch above.
  // An item whose requester was cleared, merged or reassigned, or whose submission the viewer
  // cannot read, stays a direct row (CP-16).
  const submissionShownFor = intakeWorkspaceIds.length
    ? sql`
      AND NOT EXISTS (
        SELECT 1
        FROM submission s2
        JOIN request_type rt2 ON rt2.id = s2.request_type_id
        WHERE s2.work_item_id = wi.id
          AND s2.state = 'accepted'
          AND s2.requester_id = wi.requester_id
          AND s2.organisation_id = ${viewer.organisationId}
          AND rt2.workspace_id IN (${sql.join(
            intakeWorkspaceIds.map((id) => sql`${id}`),
            sql`, `,
          )})
          AND ${customerPortalOnSql(portalScope, sql`rt2.workspace_id`, sql`wi.project_id`)}
          AND (
            s2.requester_id = ${viewer.personId}
            OR ${participantOf(sql`rp.submission_id = s2.id`, viewer)}
            OR (
              s2.customer_visibility = 'organisation'
              AND (
                wi.customer_visibility = 'organisation'
                OR ${participantOf(sql`rp.work_item_id = wi.id`, viewer)}
              )
            )
          )
      )`
    : sql``;
  const direct = sql`
    SELECT
      'direct'::text AS source,
      wi.id AS id,
      wi.key AS ref,
      wi.title AS title,
      wit.name AS request_type_name,
      wi.priority AS priority,
      FALSE AS title_from_form,
      FALSE AS priority_from_form,
      ${customerStatusSql(sql`NULL::text`)} AS customer_status,
      wi.created_at AT TIME ZONE 'UTC' AS created_at,
      wi.updated_at AT TIME ZONE 'UTC' AS updated_at,
      CASE
        WHEN wi.resolved_at IS NOT NULL THEN wi.resolved_at AT TIME ZONE 'UTC'
        WHEN stt."group" IN ('completed', 'cancelled') THEN wi.updated_at AT TIME ZONE 'UTC'
        ELSE NULL
      END AS closed_at,
      p.id AS project_id,
      p.slug AS project_key,
      p.name AS project_name,
      wi.requester_id AS requester_id,
      wi.customer_visibility AS customer_visibility,
      wi.id AS work_item_id,
      wi.start_date AT TIME ZONE 'UTC' AS start_date,
      wi.due_date AT TIME ZONE 'UTC' AS due_date
    FROM work_item wi
    JOIN project p
      ON p.id = wi.project_id
      AND p.organisation_id = ${viewer.organisationId}
      AND p.deleted_at IS NULL
      AND p.archived_at IS NULL
    JOIN work_item_type wit ON wit.id = wi.type_id
    JOIN state st ON st.id = wi.state_id
    JOIN state_template stt ON stt.id = st.state_template_id
    WHERE ${portalReachableItemSql(viewer, workItemPortalOn)}
${submissionShownFor}`;
  const all = submissions ? sql`${submissions} UNION ALL ${direct}` : direct;
  return workOnly
    ? // One card per item: a duplicate submission shares its item's work_item_id, so keep the
      // oldest submission row (a submission beats a direct row) for each item.
      sql`SELECT DISTINCT ON (w.work_item_id) * FROM (${all}) w
        WHERE w.work_item_id IS NOT NULL
        ORDER BY w.work_item_id, (w.source = 'submission') DESC, w.created_at ASC, w.id ASC`
    : all;
}
