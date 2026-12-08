CREATE TABLE "workspace_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"domain" text NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"kind" text NOT NULL,
	"scope" text DEFAULT 'workspace' NOT NULL,
	"owner_user_id" text,
	"external_account_id" text,
	"external_account_label" text,
	"broker" text DEFAULT 'direct' NOT NULL,
	"broker_connection_id" text,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"encrypted_secrets" text,
	"secret_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"secret_version" integer DEFAULT 1 NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"last_refreshed_at" timestamp with time zone,
	"last_error" text,
	"refresh_locked_until" timestamp with time zone,
	"refresh_lock_owner" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "workspace_connections_org_domain_idx" ON "workspace_connections" USING btree ("organization_id","domain");--> statement-breakpoint
CREATE INDEX "workspace_connections_org_provider_idx" ON "workspace_connections" USING btree ("organization_id","provider");--> statement-breakpoint
CREATE INDEX "workspace_connections_org_owner_idx" ON "workspace_connections" USING btree ("organization_id","owner_user_id");