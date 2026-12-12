ALTER TABLE "inbox_mailboxes" ADD COLUMN "provider" text DEFAULT 'gmail' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "outbound_provider" text;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "provider_inbox_id" text;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "webhook_secret_encrypted" text;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "api_key_encrypted" text;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "aliases_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD COLUMN "delivered_to" text;--> statement-breakpoint
ALTER TABLE "inbox_replies" ADD COLUMN "from_address" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "matched_alias" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "route_tag" text;