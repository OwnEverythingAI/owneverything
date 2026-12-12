ALTER TABLE "workspace_approvals" ADD COLUMN "checkpoint_json" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "checkpoint_state" text;