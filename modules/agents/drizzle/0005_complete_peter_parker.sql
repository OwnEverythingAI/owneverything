CREATE TABLE "agents_action_windows" (
	"organization_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"window_bucket" text NOT NULL,
	"action_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "agents_action_windows_organization_id_agent_id_window_bucket_pk" PRIMARY KEY("organization_id","agent_id","window_bucket")
);
--> statement-breakpoint
CREATE TABLE "agents_profiles" (
	"organization_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"runner_kind" text DEFAULT 'builtin' NOT NULL,
	"role_template_id" text,
	"connection_id" uuid,
	"model" text,
	"system_instructions" text DEFAULT '' NOT NULL,
	"triggers_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"memory_scopes_json" jsonb DEFAULT '["workspace"]'::jsonb NOT NULL,
	"allowed_actions_json" jsonb,
	"permissions_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"allow_web_fetch" boolean DEFAULT false NOT NULL,
	"webhook_config_json" jsonb,
	"encrypted_webhook_secret" text,
	"cli_config_json" jsonb,
	"monthly_micro_usd_cap" bigint,
	"max_concurrent_runs" integer DEFAULT 2 NOT NULL,
	"max_runs_per_hour" integer DEFAULT 30 NOT NULL,
	"max_actions_per_run" integer DEFAULT 25 NOT NULL,
	"max_actions_per_hour" integer DEFAULT 200 NOT NULL,
	"paused_at" text,
	"paused_reason" text,
	"last_heartbeat_at" text,
	"next_heartbeat_at" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "agents_profiles_organization_id_agent_id_pk" PRIMARY KEY("organization_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "agents_runs" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"agent_id" text NOT NULL,
	"runner_kind" text NOT NULL,
	"trigger_kind" text NOT NULL,
	"trigger_ref" text,
	"trigger_event_id" text,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"prompt_context" text DEFAULT '' NOT NULL,
	"summary" text,
	"error_message" text,
	"pending_approval_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"action_count" integer DEFAULT 0 NOT NULL,
	"max_actions" integer DEFAULT 25 NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost_micro_usd" bigint,
	"usage_self_reported" boolean DEFAULT false NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" text,
	"started_at" text,
	"finished_at" text,
	"created_by" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "agents_runs_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "agents_attempts" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents_attempts" ADD COLUMN "agent_id" text;--> statement-breakpoint
ALTER TABLE "agents_attempts" ADD COLUMN "runner_kind" text;--> statement-breakpoint
ALTER TABLE "agents_connections" ADD COLUMN "base_url" text;--> statement-breakpoint
CREATE INDEX "agents_profiles_heartbeat" ON "agents_profiles" USING btree ("organization_id","next_heartbeat_at");--> statement-breakpoint
CREATE INDEX "agents_runs_agent_created" ON "agents_runs" USING btree ("organization_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "agents_runs_status_created" ON "agents_runs" USING btree ("organization_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_runs_trigger_event_idx" ON "agents_runs" USING btree ("organization_id","agent_id","trigger_event_id") WHERE "agents_runs"."trigger_event_id" is not null;--> statement-breakpoint
CREATE INDEX "agents_attempts_agent_budget" ON "agents_attempts" USING btree ("organization_id","agent_id","created_at");