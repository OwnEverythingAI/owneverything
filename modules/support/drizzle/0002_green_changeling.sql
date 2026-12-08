CREATE TABLE "support_canned_replies" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"author" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "support_canned_replies_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "support_ticket_relations" (
	"organization_id" text NOT NULL,
	"low_id" uuid NOT NULL,
	"high_id" uuid NOT NULL,
	"created_by" jsonb NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "support_ticket_relations_organization_id_low_id_high_id_pk" PRIMARY KEY("organization_id","low_id","high_id"),
	CONSTRAINT "support_ticket_relations_order" CHECK ("support_ticket_relations"."low_id" < "support_ticket_relations"."high_id")
);
--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "status_category" text DEFAULT 'new' NOT NULL;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "sla_policy" jsonb;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "first_response_due_at" text;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "resolution_due_at" text;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "first_responded_at" text;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "resolved_at" text;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "sla_paused_at" text;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "sla_paused_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "first_response_breached_at" text;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "resolution_breached_at" text;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "merged_into_id" uuid;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "merged_from_status" text;--> statement-breakpoint
ALTER TABLE "support_ticket_relations" ADD CONSTRAINT "support_ticket_relations_organization_id_low_id_support_tickets_organization_id_id_fk" FOREIGN KEY ("organization_id","low_id") REFERENCES "public"."support_tickets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_ticket_relations" ADD CONSTRAINT "support_ticket_relations_organization_id_high_id_support_tickets_organization_id_id_fk" FOREIGN KEY ("organization_id","high_id") REFERENCES "public"."support_tickets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_canned_replies_title_idx" ON "support_canned_replies" USING btree ("organization_id","archived","title");--> statement-breakpoint
CREATE INDEX "support_ticket_relations_high_idx" ON "support_ticket_relations" USING btree ("organization_id","high_id");--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_organization_id_merged_into_id_support_tickets_organization_id_id_fk" FOREIGN KEY ("organization_id","merged_into_id") REFERENCES "public"."support_tickets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_tickets_category_idx" ON "support_tickets" USING btree ("organization_id","status_category","id");--> statement-breakpoint
CREATE INDEX "support_tickets_queue_created_idx" ON "support_tickets" USING btree ("organization_id","queue","created_at");--> statement-breakpoint
CREATE INDEX "support_tickets_first_response_due_idx" ON "support_tickets" USING btree ("organization_id","first_response_due_at");--> statement-breakpoint
CREATE INDEX "support_tickets_resolution_due_idx" ON "support_tickets" USING btree ("organization_id","resolution_due_at");--> statement-breakpoint
CREATE INDEX "support_tickets_merged_idx" ON "support_tickets" USING btree ("organization_id","merged_into_id");--> statement-breakpoint
UPDATE "support_tickets" SET "status_category" = CASE "status" WHEN 'waiting' THEN 'pending' WHEN 'resolved' THEN 'resolved' ELSE 'open' END, "resolved_at" = CASE WHEN "status" = 'resolved' THEN "updated_at" END;
