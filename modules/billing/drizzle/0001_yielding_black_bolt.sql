CREATE TABLE "billing_unapplied_payments" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"invoice_id" uuid,
	"external_ref" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"method" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution_note" text,
	"received_at" text NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"resolved_at" text,
	"resolved_by" text,
	CONSTRAINT "billing_unapplied_payments_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "billing_unapplied_payments_amount_chk" CHECK ("billing_unapplied_payments"."amount_minor" > 0),
	CONSTRAINT "billing_unapplied_payments_method_chk" CHECK ("billing_unapplied_payments"."method" in ('manual', 'card', 'ach', 'wire', 'other')),
	CONSTRAINT "billing_unapplied_payments_status_chk" CHECK ("billing_unapplied_payments"."status" in ('open', 'resolved'))
);
--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD COLUMN "payment_link_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_unapplied_payments_external_ref_uidx" ON "billing_unapplied_payments" USING btree ("organization_id","external_ref");--> statement-breakpoint
CREATE INDEX "billing_unapplied_payments_status_idx" ON "billing_unapplied_payments" USING btree ("organization_id","status","received_at","id");--> statement-breakpoint
CREATE INDEX "billing_unapplied_payments_invoice_idx" ON "billing_unapplied_payments" USING btree ("organization_id","invoice_id","id");