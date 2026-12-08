CREATE TABLE "agents_attempts" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"connection_version" integer NOT NULL,
	"model" text NOT NULL,
	"input_rate" integer NOT NULL,
	"output_rate" integer NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"reserved_micro_usd" bigint NOT NULL,
	"cost_micro_usd" bigint,
	"input_tokens" integer,
	"output_tokens" integer,
	"outcome" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"lease_token" uuid NOT NULL,
	"lease_expires_at" text NOT NULL,
	CONSTRAINT "agents_attempts_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "agents_budgets" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"monthly_micro_usd" bigint NOT NULL,
	"max_concurrent" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agents_connections" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"models" jsonb NOT NULL,
	"encrypted_key" text,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text NOT NULL,
	"checked_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" text,
	CONSTRAINT "agents_connections_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "agents_worker_health" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"worker_id" text NOT NULL,
	"last_seen_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents_onboarding" ADD COLUMN "connection_id" uuid;--> statement-breakpoint
ALTER TABLE "agents_onboarding" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "agents_attempts" ADD CONSTRAINT "agents_attempts_organization_id_run_id_agents_runs_organization_id_id_fk" FOREIGN KEY ("organization_id","run_id") REFERENCES "public"."agents_runs"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents_attempts" ADD CONSTRAINT "agents_attempts_organization_id_connection_id_agents_connections_organization_id_id_fk" FOREIGN KEY ("organization_id","connection_id") REFERENCES "public"."agents_connections"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agents_attempts_budget" ON "agents_attempts" USING btree ("organization_id","created_at");