CREATE TABLE "messaging_reactions" (
	"organization_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"emoji" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "messaging_reactions_organization_id_message_id_user_id_emoji_pk" PRIMARY KEY("organization_id","message_id","user_id","emoji")
);
--> statement-breakpoint
ALTER TABLE "messaging_messages" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "messaging_messages" ADD COLUMN "edited_at" text;--> statement-breakpoint
ALTER TABLE "messaging_messages" ADD COLUMN "deleted_at" text;--> statement-breakpoint
ALTER TABLE "messaging_reactions" ADD CONSTRAINT "messaging_reaction_message_fk" FOREIGN KEY ("organization_id","channel_id","message_id") REFERENCES "public"."messaging_messages"("organization_id","channel_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messaging_reaction_message_idx" ON "messaging_reactions" USING btree ("organization_id","message_id","created_at");