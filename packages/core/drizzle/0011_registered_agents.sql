ALTER TABLE "managed_agent_grants" ADD COLUMN "access" text DEFAULT 'write' NOT NULL;--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "kind" text DEFAULT 'module' NOT NULL;--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "briefs" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "created_by" text;--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "created_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "managed_agents" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now();