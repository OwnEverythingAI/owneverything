ALTER TABLE "inbox_mailboxes" ADD COLUMN "consecutive_errors" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "watch_expiration" text;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "watch_topic_name" text;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "last_push_at" text;--> statement-breakpoint
ALTER TABLE "inbox_mailboxes" ADD COLUMN "pushed_history_id" text;--> statement-breakpoint
ALTER TABLE "inbox_replies" ADD COLUMN "kind" text DEFAULT 'reply' NOT NULL;