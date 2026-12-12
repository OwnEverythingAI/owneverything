CREATE TABLE "automations_scheduled_jobs" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"paused_at" text,
	"paused_reason" text,
	"schedule_kind" text NOT NULL,
	"cron_expression" text,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"run_at" text,
	"mode" text NOT NULL,
	"execution_target" text DEFAULT 'cloud' NOT NULL,
	"owner_user_id" text,
	"agent_id" text,
	"thread_mode" text DEFAULT 'fresh' NOT NULL,
	"thread_key" text,
	"prompt" text DEFAULT '' NOT NULL,
	"script_config_json" jsonb,
	"next_run_at" text,
	"last_run_at" text,
	"last_outcome" text,
	"responsible_member_id" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "automations_scheduled_jobs_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "automations_scheduled_runs" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"schedule_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"trigger_kind" text NOT NULL,
	"scheduled_for" text NOT NULL,
	"mode" text NOT NULL,
	"execution_target" text NOT NULL,
	"status" text NOT NULL,
	"agent_run_id" uuid,
	"approval_id" uuid,
	"exit_code" integer,
	"stdout_summary" text,
	"error" text,
	"lease_token" uuid,
	"lease_expires_at" text,
	"started_at" text,
	"finished_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "automations_scheduled_runs_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE INDEX "automations_scheduled_jobs_wake_idx" ON "automations_scheduled_jobs" USING btree ("organization_id","enabled","next_run_at");--> statement-breakpoint
CREATE UNIQUE INDEX "automations_scheduled_runs_idem_idx" ON "automations_scheduled_runs" USING btree ("organization_id","schedule_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "automations_scheduled_runs_schedule_idx" ON "automations_scheduled_runs" USING btree ("organization_id","schedule_id","created_at");--> statement-breakpoint
CREATE INDEX "automations_scheduled_runs_lease_idx" ON "automations_scheduled_runs" USING btree ("organization_id","status","lease_expires_at");