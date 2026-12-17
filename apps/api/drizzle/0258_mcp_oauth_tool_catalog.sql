ALTER TABLE "oauth_auth_code" ADD COLUMN "tool_catalog_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_authorization_request" ADD COLUMN "tool_catalog_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD COLUMN "tool_catalog_version" integer DEFAULT 0 NOT NULL;