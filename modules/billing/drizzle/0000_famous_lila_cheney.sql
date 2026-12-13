CREATE TABLE "billing_counters" (
	"organization_id" text NOT NULL,
	"counter_key" text NOT NULL,
	"last_number" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "billing_counters_pk" PRIMARY KEY("organization_id","counter_key"),
	CONSTRAINT "billing_counters_last_number_chk" CHECK ("billing_counters"."last_number" >= 0)
);
--> statement-breakpoint
CREATE TABLE "billing_invoices" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"invoice_number" text NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid,
	"status" text DEFAULT 'draft' NOT NULL,
	"currency" text NOT NULL,
	"issue_date" text NOT NULL,
	"due_date" text NOT NULL,
	"subtotal_minor" bigint NOT NULL,
	"total_minor" bigint NOT NULL,
	"paid_minor" bigint DEFAULT 0 NOT NULL,
	"balance_due_minor" bigint NOT NULL,
	"line_items" jsonb NOT NULL,
	"note" text,
	"recipient_email" text,
	"recipient_name" text,
	"payment_link_url" text,
	"payment_link_provider_id" text,
	"payment_link_status" text DEFAULT 'none' NOT NULL,
	"payment_link_request_key" text,
	"payment_link_deactivate_id" text,
	"payment_link_attempted_by_actor_kind" text,
	"payment_link_attempted_by_actor_id" text,
	"payment_link_lease_expires_at" text,
	"payment_link_lease_token" uuid,
	"payment_link_error_code" text,
	"email_status" text DEFAULT 'none' NOT NULL,
	"email_message_id" text,
	"email_provider" text,
	"email_attempted_by_actor_kind" text,
	"email_attempted_by_actor_id" text,
	"email_lease_expires_at" text,
	"email_lease_token" uuid,
	"email_error_code" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"sent_at" text,
	"paid_at" text,
	"voided_at" text,
	CONSTRAINT "billing_invoices_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "billing_invoices_subtotal_chk" CHECK ("billing_invoices"."subtotal_minor" >= 0),
	CONSTRAINT "billing_invoices_total_chk" CHECK ("billing_invoices"."total_minor" >= 0),
	CONSTRAINT "billing_invoices_paid_chk" CHECK ("billing_invoices"."paid_minor" >= 0),
	CONSTRAINT "billing_invoices_balance_due_chk" CHECK ("billing_invoices"."balance_due_minor" >= 0),
	CONSTRAINT "billing_invoices_balance_eq_chk" CHECK ("billing_invoices"."balance_due_minor" = "billing_invoices"."total_minor" - "billing_invoices"."paid_minor"),
	CONSTRAINT "billing_invoices_status_chk" CHECK ("billing_invoices"."status" in ('draft', 'sent', 'partially_paid', 'paid', 'void')),
	CONSTRAINT "billing_invoices_payment_link_status_chk" CHECK ("billing_invoices"."payment_link_status" in ('none', 'queued', 'created', 'failed')),
	CONSTRAINT "billing_invoices_email_status_chk" CHECK ("billing_invoices"."email_status" in ('none', 'queued', 'sending', 'sent', 'rejected', 'failed', 'blocked')),
	CONSTRAINT "billing_invoices_version_chk" CHECK ("billing_invoices"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "billing_payments" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"method" text NOT NULL,
	"external_ref" text,
	"note" text,
	"received_at" text NOT NULL,
	"created_by" text,
	"created_at" text NOT NULL,
	CONSTRAINT "billing_payments_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "billing_payments_amount_chk" CHECK ("billing_payments"."amount_minor" > 0),
	CONSTRAINT "billing_payments_method_chk" CHECK ("billing_payments"."method" in ('manual', 'card', 'ach', 'wire', 'other'))
);
--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_company_fk" FOREIGN KEY ("organization_id","company_id") REFERENCES "public"."companies"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "public"."contacts"("organization_id","id") ON DELETE set null ("contact_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_payments" ADD CONSTRAINT "billing_payments_invoice_fk" FOREIGN KEY ("organization_id","invoice_id") REFERENCES "public"."billing_invoices"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_invoices_number_uidx" ON "billing_invoices" USING btree ("organization_id","invoice_number");--> statement-breakpoint
CREATE INDEX "billing_invoices_status_due_idx" ON "billing_invoices" USING btree ("organization_id","status","due_date","id");--> statement-breakpoint
CREATE INDEX "billing_invoices_company_idx" ON "billing_invoices" USING btree ("organization_id","company_id","id");--> statement-breakpoint
CREATE INDEX "billing_invoices_updated_idx" ON "billing_invoices" USING btree ("organization_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "billing_invoices_email_status_idx" ON "billing_invoices" USING btree ("organization_id","email_status","email_lease_expires_at");--> statement-breakpoint
CREATE INDEX "billing_invoices_payment_link_status_idx" ON "billing_invoices" USING btree ("organization_id","payment_link_status","payment_link_lease_expires_at");--> statement-breakpoint
CREATE INDEX "billing_invoices_deactivate_idx" ON "billing_invoices" USING btree ("organization_id","payment_link_deactivate_id") WHERE "billing_invoices"."payment_link_deactivate_id" is not null;--> statement-breakpoint
CREATE INDEX "billing_payments_invoice_idx" ON "billing_payments" USING btree ("organization_id","invoice_id","received_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_payments_external_ref_uidx" ON "billing_payments" USING btree ("organization_id","external_ref") WHERE "billing_payments"."external_ref" is not null;