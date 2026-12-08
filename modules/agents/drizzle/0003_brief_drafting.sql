CREATE TABLE "agents_drafting_bindings" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"agent_id" text NOT NULL,
	"memory_channel_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"responsible_user_id" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"model" text NOT NULL,
	"automatic" boolean DEFAULT false NOT NULL,
	"enabled" boolean NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "agents_drafting_bindings_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "agents_drafting_runs" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"agent_id" text NOT NULL,
	"brief_id" uuid NOT NULL,
	"brief_version" integer NOT NULL,
	"project_id" uuid NOT NULL,
	"responsible_user_id" text NOT NULL,
	"binding_version" integer NOT NULL,
	"trigger" text NOT NULL,
	"state" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"error" text,
	"provider" text,
	"model" text,
	"request_id" uuid,
	"proposal_request_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "agents_drafting_runs_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "agents_attempts" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents_attempts" ADD COLUMN "drafting_run_id" uuid;--> statement-breakpoint
ALTER TABLE "agents_drafting_bindings" ADD CONSTRAINT "agents_drafting_bindings_connection_fkey" FOREIGN KEY ("organization_id","connection_id") REFERENCES "public"."agents_connections"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents_drafting_runs" ADD CONSTRAINT "agents_drafting_runs_binding_fkey" FOREIGN KEY ("organization_id","binding_id") REFERENCES "public"."agents_drafting_bindings"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agents_drafting_bindings_agent" ON "agents_drafting_bindings" USING btree ("organization_id","agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_drafting_runs_active" ON "agents_drafting_runs" USING btree ("organization_id","binding_id","brief_id","brief_version") WHERE "agents_drafting_runs"."state" in ('queued','running','drafted');--> statement-breakpoint
CREATE INDEX "agents_drafting_runs_queue" ON "agents_drafting_runs" USING btree ("organization_id","state","created_at");--> statement-breakpoint
CREATE INDEX "agents_drafting_runs_brief" ON "agents_drafting_runs" USING btree ("organization_id","brief_id");--> statement-breakpoint
ALTER TABLE "agents_attempts" ADD CONSTRAINT "agents_attempts_drafting_run_fkey" FOREIGN KEY ("organization_id","drafting_run_id") REFERENCES "public"."agents_drafting_runs"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents_attempts" ADD CONSTRAINT "agents_attempts_one_run" CHECK (("agents_attempts"."run_id" is null) <> ("agents_attempts"."drafting_run_id" is null));