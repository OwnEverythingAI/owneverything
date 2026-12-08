CREATE TABLE "remote_inbound_webhook_deliveries" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"app_id" text NOT NULL,
	"webhook_id" text,
	"delivery_key" text NOT NULL,
	"event_type" text NOT NULL,
	"status" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "remote_inbound_webhook_deliveries_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "remote_inbound_webhook_deliveries_dedupe_idx" ON "remote_inbound_webhook_deliveries" USING btree ("organization_id","app_id","delivery_key");