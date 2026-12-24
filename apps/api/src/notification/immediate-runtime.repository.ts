import { sql } from "drizzle-orm";
import { NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS } from "./email-event-contract";

/**
 * True for `d` (notification_delivery) and `o` (its outbox event) held by the 0266 upgrade
 * cutoff: mail queued before immediate email covered its event kind. Held rows are never
 * claimed or reported as stuck; they stay pending for an audited, owner-approved disposition.
 */
export function heldImmediateEmailBacklog() {
  return sql`(
    d.channel = 'notify.email'
    AND o.kind = ANY(${sql.param([...NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS])}::text[])
    AND EXISTS (
      SELECT 1 FROM instance_setting s
       WHERE s.id = 'singleton'
         AND (d.created_at AT TIME ZONE 'UTC') < s.immediate_email_parity_cutoff_at
    )
  )`;
}
