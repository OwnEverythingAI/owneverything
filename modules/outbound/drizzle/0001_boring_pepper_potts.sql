ALTER TABLE "outbound_deliveries" ADD COLUMN "email_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "outbound_deliveries" ADD COLUMN "provider_inbox_id" text;--> statement-breakpoint
ALTER TABLE "outbound_mailboxes" ADD COLUMN "email_connection_id" uuid;