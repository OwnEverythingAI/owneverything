ALTER TABLE "agents_runs" ADD COLUMN "schedule_id" uuid;--> statement-breakpoint
ALTER TABLE "agents_runs" ADD COLUMN "schedule_run_id" uuid;--> statement-breakpoint
ALTER TABLE "agents_runs" ADD COLUMN "schedule_definition_hash" text;--> statement-breakpoint
ALTER TABLE "agents_runs" ADD COLUMN "schedule_trigger_kind" text;