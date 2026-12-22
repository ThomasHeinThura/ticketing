ALTER TABLE "instance_setting" ADD COLUMN "immediate_email_parity_cutoff_at" timestamp with time zone;--> statement-breakpoint
INSERT INTO "instance_setting" ("id", "immediate_email_parity_cutoff_at")
SELECT 'singleton', clock_timestamp()
 WHERE EXISTS (
   SELECT 1
     FROM "notification_delivery" d
     JOIN "outbox" o ON o."event_id" = d."event_id"
    WHERE d."state" = 'pending'
      AND d."digest_id" IS NULL
      AND d."channel" = 'notify.email'
      AND o."kind" IN (
        'work_item.assigned',
        'work_item.unassigned',
        'sla.breached',
        'automation.notification_sent',
        'work_item.escalated',
        'work_item.due_soon',
        'work_item.overdue',
        'sla.at_risk',
        'webhook.auto_disabled',
        'budget.threshold_reached'
      )
 )
ON CONFLICT ("id") DO UPDATE
   SET "immediate_email_parity_cutoff_at" = COALESCE(
         "instance_setting"."immediate_email_parity_cutoff_at",
         EXCLUDED."immediate_email_parity_cutoff_at"
       );