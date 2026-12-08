CREATE TABLE "memory_channels" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"team_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"name" text NOT NULL,
	"workspace_url" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "memory_channels_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "memory_messages" (
	"organization_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"ts" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"revision" text NOT NULL,
	"author_id" text,
	"text" text NOT NULL,
	"deleted" boolean NOT NULL,
	CONSTRAINT "memory_messages_organization_id_channel_id_ts_pk" PRIMARY KEY("organization_id","channel_id","ts")
);
--> statement-breakpoint
CREATE TABLE "memory_threads" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"root_ts" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source_version" integer DEFAULT 1 NOT NULL,
	"updated_at" text NOT NULL,
	"brief" jsonb,
	"approved_source_version" integer,
	"approved_by" text,
	"approved_at" text,
	"agent_id" text,
	"ticket_id" uuid,
	CONSTRAINT "memory_threads_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "memory_messages" ADD CONSTRAINT "memory_messages_organization_id_thread_id_memory_threads_organization_id_id_fk" FOREIGN KEY ("organization_id","thread_id") REFERENCES "public"."memory_threads"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_threads" ADD CONSTRAINT "memory_threads_organization_id_channel_id_memory_channels_organization_id_id_fk" FOREIGN KEY ("organization_id","channel_id") REFERENCES "public"."memory_channels"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "memory_channel_source_idx" ON "memory_channels" USING btree ("organization_id","team_id","channel_id");--> statement-breakpoint
CREATE INDEX "memory_message_thread_idx" ON "memory_messages" USING btree ("organization_id","thread_id","ts");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_thread_source_idx" ON "memory_threads" USING btree ("organization_id","channel_id","root_ts");--> statement-breakpoint
CREATE INDEX "memory_thread_agent_idx" ON "memory_threads" USING btree ("organization_id","agent_id","id");