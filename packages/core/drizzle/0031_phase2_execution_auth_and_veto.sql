CREATE TABLE "workspace_execution_authorizations" (
	"organization_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"action" text NOT NULL,
	"requester_kind" text NOT NULL,
	"requester_id" text NOT NULL,
	"responsible_member_id" text NOT NULL,
	"basis" text NOT NULL,
	"approval_id" text,
	"grant_id" text,
	"grant_content_hash" text,
	"revocation_generation" integer,
	"target_record_ref" jsonb,
	"content_fingerprint" text NOT NULL,
	"facts_json" jsonb,
	"reservation_id" uuid,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_execution_authorizations_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "workspace_grant_reservations" (
	"organization_id" text NOT NULL,
	"reservation_id" uuid NOT NULL,
	"grant_id" text NOT NULL,
	"grant_content_hash" text NOT NULL,
	"status" text NOT NULL,
	"window_start_at" timestamp with time zone NOT NULL,
	"window_end_at" timestamp with time zone NOT NULL,
	"scheduled_for_at" timestamp with time zone,
	"executions_count" integer DEFAULT 1 NOT NULL,
	"recipients_count" integer DEFAULT 0 NOT NULL,
	"amount_minor" integer DEFAULT 0 NOT NULL,
	"currency" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "workspace_grant_reservations_organization_id_reservation_id_pk" PRIMARY KEY("organization_id","reservation_id")
);
--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "reservation_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "execution_authorization_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "veto_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "veto_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "delivery_escalation_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "workspace_exec_auth_grant_idx" ON "workspace_execution_authorizations" USING btree ("organization_id","grant_id");--> statement-breakpoint
CREATE INDEX "workspace_exec_auth_approval_idx" ON "workspace_execution_authorizations" USING btree ("organization_id","approval_id");--> statement-breakpoint
CREATE INDEX "workspace_grant_res_window_idx" ON "workspace_grant_reservations" USING btree ("organization_id","grant_id","status","window_start_at","window_end_at");--> statement-breakpoint
CREATE INDEX "workspace_approvals_veto_wake_idx" ON "workspace_approvals" USING btree ("organization_id","veto_expires_at") WHERE status = 'pending_veto' and veto_expires_at is not null;