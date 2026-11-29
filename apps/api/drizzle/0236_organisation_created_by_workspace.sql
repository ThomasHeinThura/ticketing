ALTER TABLE "organisation" ADD COLUMN "created_by_workspace_id" text;--> statement-breakpoint
ALTER TABLE "organisation" ADD CONSTRAINT "organisation_created_by_workspace_id_workspace_id_fk" FOREIGN KEY ("created_by_workspace_id") REFERENCES "public"."workspace"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organisation_created_by_workspace_idx" ON "organisation" USING btree ("created_by_workspace_id");--> statement-breakpoint
-- organisation:manage is held by the built-in manager (and by owner and admin, which hold every
-- workspace capability). The seeded system rows store their capability lists and are never
-- overwritten at boot, so existing workspaces need the capability added in place. Custom roles
-- are untouched: an administrator grants it to them.
UPDATE "role"
SET "capabilities" = "capabilities" || '["organisation:manage"]'::jsonb, "updated_at" = now()
WHERE "scope" = 'workspace'
  AND "is_system" = true
  AND "key" IN ('owner', 'admin', 'manager')
  AND NOT ("capabilities" ? 'organisation:manage');
