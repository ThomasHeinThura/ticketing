CREATE TABLE IF NOT EXISTS "prerequisite_reminder_sent" (
  "prerequisite_id" text PRIMARY KEY,
  "sent_at" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  CONSTRAINT "prerequisite_reminder_sent_prerequisite_id_prerequisite_id_fk" FOREIGN KEY ("prerequisite_id") REFERENCES "public"."prerequisite"("id") ON DELETE cascade
);
--> statement-breakpoint
-- Upgrade backfill: blocking prerequisites already overdue count as reminded, so the first scan
-- does not notify the backlog. Same rule as `isPastDue`; a zone PostgreSQL does not know is UTC.
INSERT INTO "prerequisite_reminder_sent" ("prerequisite_id", "sent_at")
SELECT p."id", now() AT TIME ZONE 'UTC'
FROM "prerequisite" p
JOIN "project" ON "project"."id" = p."project_id"
CROSS JOIN (
  SELECT COALESCE((
    SELECT "name" FROM pg_timezone_names
    WHERE lower("name") = lower(COALESCE((SELECT "timezone" FROM "instance_setting" WHERE "id" = 'singleton' LIMIT 1), 'UTC'))
    LIMIT 1
  ), 'UTC') AS "name"
) zone
WHERE p."is_blocking"
  AND p."completed_at" IS NULL
  AND p."due_date" IS NOT NULL
  AND "project"."deleted_at" IS NULL
  AND "project"."archived_at" IS NULL
  AND (now() AT TIME ZONE zone."name")::date > CASE
    WHEN p."due_date" = date_trunc('day', p."due_date") THEN p."due_date"::date
    ELSE ((p."due_date" AT TIME ZONE 'UTC') AT TIME ZONE zone."name")::date
  END
ON CONFLICT ("prerequisite_id") DO NOTHING;
