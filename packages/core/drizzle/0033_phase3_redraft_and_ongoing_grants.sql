ALTER TABLE "workspace_approvals" ADD COLUMN "redraft_attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "redrafted_from_approval_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "redraft_feedback" text;--> statement-breakpoint
ALTER TABLE "workspace_grant_state" ADD COLUMN "next_check_in_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_grant_state" ADD COLUMN "degraded_to_veto_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_grant_state" ADD COLUMN "degraded_reason" text;--> statement-breakpoint
ALTER TABLE "workspace_grant_state" ADD COLUMN "dormant_expired_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "workspace_grant_state_checkin_due_idx" ON "workspace_grant_state" USING btree ("organization_id","next_check_in_due_at") WHERE next_check_in_due_at is not null and paused_at is null;