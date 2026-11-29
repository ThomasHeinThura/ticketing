CREATE TABLE "oauth_access_token" (
	"hash" text PRIMARY KEY NOT NULL,
	"grant_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_auth_code" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"user_id" text NOT NULL,
	"person_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"resource" text NOT NULL,
	"capabilities" jsonb NOT NULL,
	"step_up_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_authorization_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"resource" text NOT NULL,
	"state" text,
	"bound_user_id" text,
	"consumed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_client" (
	"id" text PRIMARY KEY NOT NULL,
	"client_name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"is_public" boolean NOT NULL,
	"secret_hash" text,
	"created_via" text DEFAULT 'admin' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "oauth_client_secret_matches_kind" CHECK (("oauth_client"."is_public" AND "oauth_client"."secret_hash" IS NULL) OR (NOT "oauth_client"."is_public" AND "oauth_client"."secret_hash" IS NOT NULL)),
	CONSTRAINT "oauth_client_redirect_uris_present" CHECK (cardinality("oauth_client"."redirect_uris") BETWEEN 1 AND 10),
	CONSTRAINT "oauth_client_created_via_allowed" CHECK ("oauth_client"."created_via" = 'admin'),
	CONSTRAINT "oauth_client_name_bounded" CHECK (char_length("oauth_client"."client_name") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "oauth_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text NOT NULL,
	"person_id" text NOT NULL,
	"api_key_id" text NOT NULL,
	"family_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"refresh_idle_expires_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "oauth_grant_api_key_id_unique" UNIQUE("api_key_id"),
	CONSTRAINT "oauth_grant_revoked_reason_allowed" CHECK ("oauth_grant"."revoked_reason" IS NULL OR "oauth_grant"."revoked_reason" IN ('user', 'admin', 'deactivation', 'security', 'reuse')),
	CONSTRAINT "oauth_grant_revoked_has_reason" CHECK (("oauth_grant"."revoked_at" IS NULL) = ("oauth_grant"."revoked_reason" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "oauth_refresh_token" (
	"hash" text PRIMARY KEY NOT NULL,
	"grant_id" uuid NOT NULL,
	"family_id" uuid NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_step_up" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" text NOT NULL,
	"client_id" text NOT NULL,
	"capabilities_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "request_rate_limit_counter" DROP CONSTRAINT "request_rate_limit_counter_bucket_check";--> statement-breakpoint
ALTER TABLE "api_key" ADD COLUMN "oauth_grant_id" uuid;--> statement-breakpoint
ALTER TABLE "api_key" ADD COLUMN "origin" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "instance_setting" ADD COLUMN "mcp_remote_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "instance_setting" ADD COLUMN "mcp_oauth_allowed_origins" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "instance_setting" ADD COLUMN "mcp_oauth_access_ttl_sec" integer DEFAULT 900 NOT NULL;--> statement-breakpoint
ALTER TABLE "instance_setting" ADD COLUMN "mcp_oauth_refresh_idle_sec" integer DEFAULT 604800 NOT NULL;--> statement-breakpoint
ALTER TABLE "instance_setting" ADD COLUMN "mcp_oauth_absolute_sec" integer DEFAULT 2592000 NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_grant_id_oauth_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_auth_code" ADD CONSTRAINT "oauth_auth_code_client_id_oauth_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_client"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_auth_code" ADD CONSTRAINT "oauth_auth_code_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_auth_code" ADD CONSTRAINT "oauth_auth_code_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_auth_code" ADD CONSTRAINT "oauth_auth_code_step_up_id_oauth_step_up_id_fk" FOREIGN KEY ("step_up_id") REFERENCES "public"."oauth_step_up"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_authorization_request" ADD CONSTRAINT "oauth_authorization_request_client_id_oauth_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_client"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_authorization_request" ADD CONSTRAINT "oauth_authorization_request_bound_user_id_user_id_fk" FOREIGN KEY ("bound_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_client_id_oauth_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_client"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_api_key_id_apikey_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."apikey"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_grant_id_oauth_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_step_up" ADD CONSTRAINT "oauth_step_up_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_step_up" ADD CONSTRAINT "oauth_step_up_client_id_oauth_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_client"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_access_token_grant_idx" ON "oauth_access_token" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_expiry_idx" ON "oauth_access_token" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_auth_code_expiry_idx" ON "oauth_auth_code" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_authorization_request_expiry_idx" ON "oauth_authorization_request" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_grant_person_idx" ON "oauth_grant" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "oauth_grant_client_idx" ON "oauth_grant" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_grant_idx" ON "oauth_refresh_token" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "oauth_step_up_person_idx" ON "oauth_step_up" USING btree ("person_id");--> statement-breakpoint
ALTER TABLE "api_key" ADD CONSTRAINT "api_key_origin_allowed" CHECK (origin IN ('manual', 'oauth'));--> statement-breakpoint
ALTER TABLE "api_key" ADD CONSTRAINT "api_key_oauth_origin_has_grant" CHECK ((origin = 'oauth') = (oauth_grant_id IS NOT NULL));--> statement-breakpoint
ALTER TABLE "instance_setting" ADD CONSTRAINT "instance_setting_mcp_oauth_lifetimes_range" CHECK (mcp_oauth_access_ttl_sec BETWEEN 1 AND 900 AND mcp_oauth_refresh_idle_sec BETWEEN 1 AND 604800 AND mcp_oauth_absolute_sec BETWEEN 1 AND 2592000);--> statement-breakpoint
ALTER TABLE "request_rate_limit_counter" ADD CONSTRAINT "request_rate_limit_counter_bucket_check" CHECK ("request_rate_limit_counter"."bucket" IN ('anonymous_scim_failure', 'scim_connection', 'anonymous_invitation', 'anonymous_csp_report', 'step_up_challenge', 'step_up_proof_failure', 'mcp_oauth_ip', 'mcp_oauth_client'));