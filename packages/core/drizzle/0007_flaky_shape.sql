CREATE TABLE "managed_agent_grants" (
	"organization_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_id" text NOT NULL,
	CONSTRAINT "managed_agent_grants_organization_id_agent_id_resource_kind_resource_id_pk" PRIMARY KEY("organization_id","agent_id","resource_kind","resource_id")
);
--> statement-breakpoint
CREATE TABLE "managed_agents" (
	"organization_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"enabled" boolean NOT NULL,
	CONSTRAINT "managed_agents_organization_id_agent_id_pk" PRIMARY KEY("organization_id","agent_id")
);
--> statement-breakpoint
ALTER TABLE "managed_agent_grants" ADD CONSTRAINT "managed_agent_grants_organization_id_agent_id_managed_agents_organization_id_agent_id_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "public"."managed_agents"("organization_id","agent_id") ON DELETE cascade ON UPDATE no action;