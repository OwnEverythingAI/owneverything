CREATE TABLE "messaging_channel_members" (
	"organization_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "messaging_channel_members_organization_id_channel_id_user_id_pk" PRIMARY KEY("organization_id","channel_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "messaging_channels" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"visibility" text NOT NULL,
	"owner_id" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"last_sequence" integer DEFAULT 0 NOT NULL,
	"project_id" uuid,
	"direct_key" text,
	"created_at" text NOT NULL,
	CONSTRAINT "messaging_channels_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "messaging_messages" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"parent_id" uuid,
	"author" jsonb NOT NULL,
	"author_name" text NOT NULL,
	"body" text NOT NULL,
	"document_id" uuid,
	"created_at" text NOT NULL,
	CONSTRAINT "messaging_messages_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "messaging_read_positions" (
	"organization_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"sequence" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "messaging_read_positions_organization_id_channel_id_user_id_pk" PRIMARY KEY("organization_id","channel_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "messaging_channel_members" ADD CONSTRAINT "messaging_channel_members_organization_id_channel_id_messaging_channels_organization_id_id_fk" FOREIGN KEY ("organization_id","channel_id") REFERENCES "public"."messaging_channels"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_messages" ADD CONSTRAINT "messaging_messages_organization_id_channel_id_messaging_channels_organization_id_id_fk" FOREIGN KEY ("organization_id","channel_id") REFERENCES "public"."messaging_channels"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_read_positions" ADD CONSTRAINT "messaging_read_positions_organization_id_channel_id_messaging_channels_organization_id_id_fk" FOREIGN KEY ("organization_id","channel_id") REFERENCES "public"."messaging_channels"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_direct_pair_idx" ON "messaging_channels" USING btree ("organization_id","direct_key");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_sequence_idx" ON "messaging_messages" USING btree ("organization_id","channel_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_message_channel_idx" ON "messaging_messages" USING btree ("organization_id","channel_id","id");--> statement-breakpoint
CREATE INDEX "messaging_thread_idx" ON "messaging_messages" USING btree ("organization_id","channel_id","parent_id","sequence");