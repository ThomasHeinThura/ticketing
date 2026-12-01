CREATE TABLE "general_request_type_offer" (
	"organisation_id" text NOT NULL,
	"request_type_id" text NOT NULL,
	"offered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "general_request_type_offer_organisation_id_request_type_id_pk" PRIMARY KEY("organisation_id","request_type_id")
);
--> statement-breakpoint
ALTER TABLE "instance_setting" ADD COLUMN "portal_submission_daily_cap" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "submission" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN "general_request_type_seeded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "general_request_type_offer" ADD CONSTRAINT "general_request_type_offer_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "general_request_type_offer" ADD CONSTRAINT "general_request_type_offer_request_type_id_request_type_id_fk" FOREIGN KEY ("request_type_id") REFERENCES "public"."request_type"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "general_request_type_offer_request_type_idx" ON "general_request_type_offer" USING btree ("request_type_id");--> statement-breakpoint
ALTER TABLE "submission" ADD CONSTRAINT "submission_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "submission_project_idx" ON "submission" USING btree ("project_id") WHERE (project_id IS NOT NULL);--> statement-breakpoint
ALTER TABLE "instance_setting" ADD CONSTRAINT "instance_setting_portal_submission_daily_cap_range" CHECK (portal_submission_daily_cap >= 1 AND portal_submission_daily_cap <= 1000);