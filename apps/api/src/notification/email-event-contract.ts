/**
 * Canonical immediate-email resource/event matrix. `resource-contract.ts` is the complete
 * notification-resource matrix; these two lists adjudicate which of those pairs may use the
 * immediate email runtime and which are intentionally inbox-only even if a producer emits them.
 */
export const IMMEDIATE_EMAIL_EVENTS = {
  comment: ["work_item.commented", "work_item.mentioned"],
  work_item: [
    "work_item.assigned",
    "work_item.unassigned",
    "work_item.mentioned",
    "work_item.transitioned",
    "work_item.escalated",
    "work_item.due_soon",
    "work_item.overdue",
    "sla.at_risk",
    "sla.breached",
    "automation.notification_sent",
  ],
  submission: [
    "submission.replied",
    "submission.accepted",
    "submission.declined",
  ],
  approval: [
    "approval.requested",
    "approval.decided",
    "approval.expiring",
    "approval.expired",
    "approval.withdrawn",
  ],
  webhook: ["webhook.auto_disabled"],
  project: ["budget.threshold_reached"],
} as const satisfies Record<string, readonly string[]>;

/** Deduplicated ordered list of every event kind with a canonical staff/customer email preference. */
export const CANONICAL_EMAIL_EVENT_KIND_LIST = [
  "work_item.mentioned",
  "work_item.commented",
  "automation.notification_sent",
  "report.export_ready",
  "work_item.assigned",
  "work_item.unassigned",
  "work_item.transitioned",
  "work_item.escalated",
  "work_item.due_soon",
  "work_item.overdue",
  "sla.at_risk",
  "sla.breached",
  "submission.replied",
  "submission.accepted",
  "submission.declined",
  "approval.requested",
  "approval.decided",
  "approval.expiring",
  "approval.expired",
  "approval.withdrawn",
  "webhook.auto_disabled",
  "budget.threshold_reached",
] as const;

/** Every event kind with a canonical staff/customer email preference. */
export const CANONICAL_EMAIL_EVENT_KINDS: ReadonlySet<string> = new Set(
  CANONICAL_EMAIL_EVENT_KIND_LIST,
);

/** Email enabled when no stored row exists (NO-1/NO-5 plus RP-10's export-ready mail). */
export const DEFAULT_ENABLED_EMAIL_EVENT_KINDS: ReadonlySet<string> = new Set([
  "work_item.assigned",
  "work_item.unassigned",
  "work_item.mentioned",
  "approval.requested",
  "approval.decided",
  "approval.expiring",
  "approval.expired",
  "approval.withdrawn",
  "sla.breached",
  "report.export_ready",
]);

/** Events whose semantics are send-now-or-never; they cannot be digest-deferred. */
export const IMMEDIATE_ONLY_EMAIL_EVENT_KINDS: ReadonlySet<string> = new Set([
  "work_item.mentioned",
  "approval.expiring",
  "sla.breached",
  "report.export_ready",
]);

/** Pairs enabled by the v2.1 parity fix; only these are eligible for the startup backlog fence. */
export const NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS: ReadonlySet<string> =
  new Set([
    "work_item.assigned",
    "work_item.unassigned",
    "sla.breached",
    "automation.notification_sent",
    "work_item.escalated",
    "work_item.due_soon",
    "work_item.overdue",
    "sla.at_risk",
    "webhook.auto_disabled",
    "budget.threshold_reached",
  ]);

/**
 * Explicitly adjudicated in-app-only pairs. `workspace.created` is a workspace onboarding
 * notice whose producer deliberately supplies no external channels; `work_item.unblocked` and
 * `api_key.auto_disabled` are also producer-defined inbox-only notices. Keeping them out of the
 * email matrix is intentional, not missing coverage.
 */
export const IN_APP_ONLY_RESOURCE_EVENTS = {
  workspace: ["workspace.created"],
  work_item: ["work_item.unblocked"],
  api_key: ["api_key.auto_disabled"],
  prerequisite: ["prerequisite.overdue"],
} as const satisfies Record<string, readonly string[]>;

export function isImmediateEmailResourceEvent(
  resourceType: string,
  eventKind: string,
): boolean {
  return (
    (IMMEDIATE_EMAIL_EVENTS as Record<string, readonly string[] | undefined>)[
      resourceType
    ]?.includes(eventKind) ?? false
  );
}

export function isInAppOnlyResourceEvent(
  resourceType: string,
  eventKind: string,
): boolean {
  return (
    (
      IN_APP_ONLY_RESOURCE_EVENTS as Record<
        string,
        readonly string[] | undefined
      >
    )[resourceType]?.includes(eventKind) ?? false
  );
}
