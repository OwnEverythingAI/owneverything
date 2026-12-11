CREATE TABLE "support_messages" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"status" text NOT NULL,
	"from" text NOT NULL,
	"from_address" text,
	"sender_mismatch" boolean DEFAULT false NOT NULL,
	"to" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"has_attachments" boolean DEFAULT false NOT NULL,
	"provider" text,
	"provider_message_id" text,
	"internet_message_id" text,
	"in_reply_to" text,
	"references" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provider_thread_id" text,
	"reply_to_provider_message_id" text,
	"created_by" jsonb NOT NULL,
	"edited_by" text,
	"approved_by" text,
	"approved_at" text,
	"sent_at" text,
	"lease_token" uuid,
	"lease_expires_at" text,
	"error" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "support_messages_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "requester_email" text;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "requester_contact_id" uuid;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "channel" text DEFAULT 'internal' NOT NULL;--> statement-breakpoint
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_organization_id_ticket_id_support_tickets_organization_id_id_fk" FOREIGN KEY ("organization_id","ticket_id") REFERENCES "public"."support_tickets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_messages_ticket_idx" ON "support_messages" USING btree ("organization_id","ticket_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "support_messages_provider_message_idx" ON "support_messages" USING btree ("organization_id","provider_message_id") WHERE "support_messages"."provider_message_id" is not null;--> statement-breakpoint
CREATE INDEX "support_messages_internet_message_idx" ON "support_messages" USING btree ("organization_id","internet_message_id");--> statement-breakpoint
CREATE INDEX "support_messages_provider_thread_idx" ON "support_messages" USING btree ("organization_id","provider_thread_id");--> statement-breakpoint
CREATE INDEX "support_messages_status_idx" ON "support_messages" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "support_messages_direction_idx" ON "support_messages" USING btree ("organization_id","direction","created_at");