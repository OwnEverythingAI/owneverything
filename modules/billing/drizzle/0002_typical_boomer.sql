ALTER TABLE "billing_invoices" ADD COLUMN "execution_authorization_id" uuid;--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD COLUMN "payment_link_execution_authorization_id" uuid;