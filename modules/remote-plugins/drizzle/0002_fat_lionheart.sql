CREATE TABLE "remote_external_tool_executions" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"app_id" text NOT NULL,
	"app_slug" text NOT NULL,
	"tool_name" text NOT NULL,
	"source" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"approval_id" text,
	"actor" jsonb NOT NULL,
	"input" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"result" jsonb,
	"error" text,
	"external_link_id" text,
	"started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "remote_external_tool_executions_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "remote_external_apps" ADD COLUMN "base_url_override" text;--> statement-breakpoint
ALTER TABLE "remote_external_apps" ADD COLUMN "trust_tier" text DEFAULT 'custom' NOT NULL;--> statement-breakpoint
ALTER TABLE "remote_external_apps" ADD COLUMN "inbound_hook_token_hash" text;--> statement-breakpoint
ALTER TABLE "remote_external_apps" ADD COLUMN "enabled_webhook_events" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "remote_external_apps" ADD COLUMN "confirmed_verified_reads" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "remote_external_apps" ADD COLUMN "pinned_mcp_tools" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "remote_external_apps" ADD COLUMN "tool_approval_overrides" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "remote_external_tool_executions_idempotency_idx" ON "remote_external_tool_executions" USING btree ("organization_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "remote_external_tool_executions_queue_idx" ON "remote_external_tool_executions" USING btree ("organization_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "remote_external_apps_hook_token_idx" ON "remote_external_apps" USING btree ("inbound_hook_token_hash") WHERE inbound_hook_token_hash is not null and removed_at is null;