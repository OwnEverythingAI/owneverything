CREATE TABLE "run_credentials" (
	"organization_id" text NOT NULL,
	"run_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"secret_hash" text,
	"permissions" jsonb NOT NULL,
	"actions" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "run_credentials_organization_id_run_id_pk" PRIMARY KEY("organization_id","run_id"),
	CONSTRAINT "run_credentials_secret_hash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
ALTER TABLE "run_credentials" ADD CONSTRAINT "run_credentials_organization_id_agent_id_managed_agents_organization_id_agent_id_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "public"."managed_agents"("organization_id","agent_id") ON DELETE cascade ON UPDATE no action;