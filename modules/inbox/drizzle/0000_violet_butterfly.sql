CREATE TABLE "inbox_mailboxes" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"member_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"credential" text,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"capture_since" text NOT NULL,
	"cursor" jsonb NOT NULL,
	"sync_requested" boolean DEFAULT false NOT NULL,
	"next_sync_at" text NOT NULL,
	"last_synced_at" text,
	"error" text,
	"lease_token" uuid,
	"lease_expires_at" text,
	CONSTRAINT "inbox_mailboxes_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "inbox_messages" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"provider_id" text NOT NULL,
	"from" text NOT NULL,
	"to" text NOT NULL,
	"subject" text NOT NULL,
	"text" text NOT NULL,
	"sent_at" text NOT NULL,
	"direction" text NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"internet_message_id" text,
	"has_attachments" boolean DEFAULT false NOT NULL,
	CONSTRAINT "inbox_messages_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "inbox_oauth_states" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"credential_version" integer NOT NULL,
	"verifier" text NOT NULL,
	"expires_at" text NOT NULL,
	"consumed" boolean DEFAULT false NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "inbox_oauth_states_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "inbox_replies" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"to" text NOT NULL,
	"body" text NOT NULL,
	"subject" text NOT NULL,
	"in_reply_to" text,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"approved_by" text,
	"approved_at" text,
	"credential_version" integer,
	"provider_id" text,
	"error" text,
	"created_at" text NOT NULL,
	CONSTRAINT "inbox_replies_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "inbox_threads" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"provider_id" text NOT NULL,
	"subject" text NOT NULL,
	"snippet" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"assignee_id" text,
	"company_id" uuid,
	"project_id" uuid,
	"ticket_id" uuid,
	"task_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "inbox_threads_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "inbox_tombstones" (
	"organization_id" text NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"provider_id" text NOT NULL,
	CONSTRAINT "inbox_tombstones_organization_id_mailbox_id_provider_id_pk" PRIMARY KEY("organization_id","mailbox_id","provider_id")
);
--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_messages_organization_id_thread_id_inbox_threads_organization_id_id_fk" FOREIGN KEY ("organization_id","thread_id") REFERENCES "public"."inbox_threads"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_oauth_states" ADD CONSTRAINT "inbox_oauth_states_organization_id_mailbox_id_inbox_mailboxes_organization_id_id_fk" FOREIGN KEY ("organization_id","mailbox_id") REFERENCES "public"."inbox_mailboxes"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_replies" ADD CONSTRAINT "inbox_replies_organization_id_thread_id_inbox_threads_organization_id_id_fk" FOREIGN KEY ("organization_id","thread_id") REFERENCES "public"."inbox_threads"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_threads_organization_id_mailbox_id_inbox_mailboxes_organization_id_id_fk" FOREIGN KEY ("organization_id","mailbox_id") REFERENCES "public"."inbox_mailboxes"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inbox_mailbox_owner" ON "inbox_mailboxes" USING btree ("organization_id","owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_message_provider" ON "inbox_messages" USING btree ("organization_id","mailbox_id","provider_id");--> statement-breakpoint
CREATE INDEX "inbox_reply_queue" ON "inbox_replies" USING btree ("organization_id","mailbox_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_thread_provider" ON "inbox_threads" USING btree ("organization_id","mailbox_id","provider_id");--> statement-breakpoint
CREATE INDEX "inbox_thread_mailbox" ON "inbox_threads" USING btree ("organization_id","mailbox_id","id");