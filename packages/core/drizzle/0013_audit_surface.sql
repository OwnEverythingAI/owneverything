CREATE TABLE "action_failures" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor" jsonb NOT NULL,
	"outcome" text NOT NULL,
	"key_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "action_failures_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "action_receipts" ADD COLUMN "touched" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "action_failures_created_idx" ON "action_failures" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "outbox_organization_occurred_idx" ON "outbox" USING btree ("organization_id","occurred_at");--> statement-breakpoint
CREATE INDEX "action_receipts_created_idx" ON "action_receipts" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "action_receipts_touched_idx" ON "action_receipts" USING gin ("touched" jsonb_path_ops);