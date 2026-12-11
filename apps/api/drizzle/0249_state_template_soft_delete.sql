ALTER TABLE "state_template" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
DROP INDEX IF EXISTS "state_template_workspace_key_unique";
CREATE UNIQUE INDEX IF NOT EXISTS "state_template_workspace_key_unique" ON "state_template" USING btree ("workspace_id", "key") WHERE (deleted_at IS NULL);
ALTER TABLE "state_template" DROP CONSTRAINT IF EXISTS "state_template_deleted_requires_archived";
ALTER TABLE "state_template" ADD CONSTRAINT "state_template_deleted_requires_archived" CHECK (deleted_at IS NULL OR archived_at IS NOT NULL);
