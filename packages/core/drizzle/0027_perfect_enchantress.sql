CREATE TABLE "workspace_email_connections" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"api_key_encrypted" text,
	"webhook_secret_encrypted" text,
	"webhook_secret_version" integer DEFAULT 1 NOT NULL,
	"webhook_mode" text,
	"webhook_provider_id" text,
	"webhook_event_types" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"webhook_verified_at" timestamp with time zone,
	"webhook_lease_token" uuid,
	"webhook_lease_expires_at" timestamp with time zone,
	"discovery_json" jsonb,
	"discovered_at" timestamp with time zone,
	"last_error_code" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"key_holder_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_email_connections_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE INDEX "workspace_email_connections_provider_idx" ON "workspace_email_connections" USING btree ("organization_id","provider");