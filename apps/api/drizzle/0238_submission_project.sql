ALTER TABLE "instance_setting" ADD COLUMN "portal_submission_daily_cap" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "submission" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN "general_request_type_seeded_at" timestamp;--> statement-breakpoint
ALTER TABLE "submission" ADD CONSTRAINT "submission_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "submission_project_idx" ON "submission" USING btree ("project_id") WHERE (project_id IS NOT NULL);--> statement-breakpoint
ALTER TABLE "instance_setting" ADD CONSTRAINT "instance_setting_portal_submission_daily_cap_range" CHECK (portal_submission_daily_cap >= 1 AND portal_submission_daily_cap <= 1000);