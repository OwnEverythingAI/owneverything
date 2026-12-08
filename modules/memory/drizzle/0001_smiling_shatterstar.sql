CREATE TABLE "memory_replies" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"ticket_id" uuid,
	"task_id" uuid,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL,
	"approved_by" text,
	"approved_at" text,
	"approved_source_version" integer,
	"lease_token" uuid,
	"lease_expires_at" text,
	"sent_at" text,
	"message_id" text,
	"error" text,
	CONSTRAINT "memory_replies_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "memory_replies" ADD CONSTRAINT "memory_replies_organization_id_thread_id_memory_threads_organization_id_id_fk" FOREIGN KEY ("organization_id","thread_id") REFERENCES "public"."memory_threads"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_replies" ADD CONSTRAINT "memory_replies_organization_id_channel_id_memory_channels_organization_id_id_fk" FOREIGN KEY ("organization_id","channel_id") REFERENCES "public"."memory_channels"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_reply_thread_idx" ON "memory_replies" USING btree ("organization_id","thread_id","id");--> statement-breakpoint
CREATE INDEX "memory_reply_queue_idx" ON "memory_replies" USING btree ("organization_id","status");