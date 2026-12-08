CREATE TABLE "workspace_approvals" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"agent_id" text NOT NULL,
	"run_id" text,
	"action" text NOT NULL,
	"risk_tier" text NOT NULL,
	"input" jsonb NOT NULL,
	"permissions" jsonb NOT NULL,
	"allowed_actions" jsonb,
	"reason" text,
	"idempotency_key" text,
	"fingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_by" text,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	"execution_receipt_key" text,
	CONSTRAINT "workspace_approvals_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "autonomy_policy" jsonb DEFAULT '{"read":"auto","internal_write":"auto","external_effect":"approve","admin":"deny","actionOverrides":{}}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "workspace_approvals_status_idx" ON "workspace_approvals" USING btree ("organization_id","status","requested_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_approvals_idempotency_idx" ON "workspace_approvals" USING btree ("organization_id","idempotency_key") WHERE idempotency_key is not null;