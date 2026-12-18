CREATE TABLE "workspace_approval_runtime_state" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"emergency_paused_at" timestamp with time zone,
	"emergency_paused_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_grant_state" (
	"organization_id" text NOT NULL,
	"grant_id" text NOT NULL,
	"paused_at" timestamp with time zone,
	"pause_reason" text,
	"auto_paused_by_breaker" boolean DEFAULT false NOT NULL,
	"revocation_generation" integer DEFAULT 1 NOT NULL,
	"last_checked_in_at" timestamp with time zone,
	"last_executed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_grant_state_organization_id_grant_id_pk" PRIMARY KEY("organization_id","grant_id")
);
--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "policy_decision" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "required_approver_role" text;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "require_four_eyes" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "requested_by_member_id" text;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "origin_kind" text;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "origin_ref_id" text;--> statement-breakpoint
CREATE INDEX "workspace_approvals_expires_idx" ON "workspace_approvals" USING btree ("organization_id","expires_at") WHERE status = 'pending' and expires_at is not null;