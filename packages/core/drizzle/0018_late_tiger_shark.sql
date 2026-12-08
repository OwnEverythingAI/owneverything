CREATE TABLE "mcp_oauth_clients" (
	"organization_id" text NOT NULL,
	"client_id" text NOT NULL,
	"client_name" text NOT NULL,
	"redirect_uris" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_oauth_clients_organization_id_client_id_pk" PRIMARY KEY("organization_id","client_id")
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_codes" (
	"organization_id" text NOT NULL,
	"code_hash" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"client_name" text NOT NULL,
	"user_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"resource" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "personal_mcp_tokens" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"auth_method" text DEFAULT 'token' NOT NULL,
	"client_id" text,
	"secret_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "personal_mcp_tokens_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "personal_mcp_tokens_secret_hash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "original_input" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "edited_by" text;--> statement-breakpoint
CREATE INDEX "mcp_oauth_codes_expires_idx" ON "mcp_oauth_codes" USING btree ("organization_id","expires_at");--> statement-breakpoint
CREATE INDEX "personal_mcp_tokens_user_idx" ON "personal_mcp_tokens" USING btree ("organization_id","user_id","created_at");