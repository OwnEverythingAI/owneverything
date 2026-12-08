CREATE TABLE "messaging_notifications" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"reason" text NOT NULL,
	"read" integer DEFAULT 0 NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "messaging_notifications_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "messaging_messages" ADD COLUMN "mentions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "messaging_notifications" ADD CONSTRAINT "messaging_notification_message_fk" FOREIGN KEY ("organization_id","channel_id","message_id") REFERENCES "public"."messaging_messages"("organization_id","channel_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_notification_recipient_idx" ON "messaging_notifications" USING btree ("organization_id","message_id","user_id");--> statement-breakpoint
CREATE INDEX "messaging_inbox_idx" ON "messaging_notifications" USING btree ("organization_id","user_id","read","created_at","id");