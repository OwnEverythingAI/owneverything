CREATE TABLE "agent_credentials" (
	"organization_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"version" integer NOT NULL,
	"secret_hash" text,
	"permissions" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "agent_credentials_organization_id_agent_id_version_pk" PRIMARY KEY("organization_id","agent_id","version"),
	CONSTRAINT "agent_credentials_secret_hash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
ALTER TABLE "agent_credentials" ADD CONSTRAINT "agent_credentials_organization_id_agent_id_managed_agents_organization_id_agent_id_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "public"."managed_agents"("organization_id","agent_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_credentials_active_idx" ON "agent_credentials" USING btree ("organization_id","agent_id") WHERE revoked_at is null;