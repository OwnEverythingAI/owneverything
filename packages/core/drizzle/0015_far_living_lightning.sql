CREATE TABLE "workspace_apps" (
	"organization_id" text NOT NULL,
	"app_id" text NOT NULL,
	"enabled" boolean NOT NULL,
	"config_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"encrypted_secrets" text,
	"secret_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"configured_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_apps_organization_id_app_id_pk" PRIMARY KEY("organization_id","app_id")
);
--> statement-breakpoint
CREATE INDEX "workspace_apps_org_enabled_idx" ON "workspace_apps" USING btree ("organization_id","enabled");