CREATE TABLE "support_notes" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"body" text NOT NULL,
	"author" jsonb NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "support_notes_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "support_tickets" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"subject" text NOT NULL,
	"description" text NOT NULL,
	"company_id" uuid,
	"project_id" uuid,
	"status" text NOT NULL,
	"priority" text NOT NULL,
	"queue" text NOT NULL,
	"assignee_id" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"policy" jsonb NOT NULL,
	CONSTRAINT "support_tickets_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "support_notes" ADD CONSTRAINT "support_notes_organization_id_ticket_id_support_tickets_organization_id_id_fk" FOREIGN KEY ("organization_id","ticket_id") REFERENCES "public"."support_tickets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_organization_id_company_id_companies_organization_id_id_fk" FOREIGN KEY ("organization_id","company_id") REFERENCES "public"."companies"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_notes_ticket_idx" ON "support_notes" USING btree ("organization_id","ticket_id","id");--> statement-breakpoint
CREATE INDEX "support_tickets_status_idx" ON "support_tickets" USING btree ("organization_id","status","id");