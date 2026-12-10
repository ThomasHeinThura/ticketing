CREATE TABLE "instance_branding_logo" (
	"id" text PRIMARY KEY NOT NULL,
	"singleton_key" text DEFAULT 'singleton' NOT NULL,
	"mime_type" text NOT NULL,
	"size" integer NOT NULL,
	"data" "bytea" NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instance_branding_logo_singleton_key_unique" UNIQUE("singleton_key"),
	CONSTRAINT "instance_branding_logo_singleton_key_check" CHECK ("instance_branding_logo"."singleton_key" = 'singleton'),
	CONSTRAINT "instance_branding_logo_mime_type_check" CHECK ("instance_branding_logo"."mime_type" IN ('image/png', 'image/jpeg', 'image/webp')),
	CONSTRAINT "instance_branding_logo_size_check" CHECK ("instance_branding_logo"."size" > 0 AND "instance_branding_logo"."size" <= 524288)
);
--> statement-breakpoint
ALTER TABLE "instance_branding_logo" ADD CONSTRAINT "instance_branding_logo_updated_by_person_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."person"("id") ON DELETE set null ON UPDATE cascade;