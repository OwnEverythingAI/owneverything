CREATE TABLE "messaging_channel_services" (
	"organization_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"service_id" text NOT NULL,
	CONSTRAINT "messaging_channel_services_organization_id_channel_id_service_id_pk" PRIMARY KEY("organization_id","channel_id","service_id")
);
--> statement-breakpoint
ALTER TABLE "messaging_channel_services" ADD CONSTRAINT "messaging_channel_services_organization_id_channel_id_messaging_channels_organization_id_id_fk" FOREIGN KEY ("organization_id","channel_id") REFERENCES "public"."messaging_channels"("organization_id","id") ON DELETE no action ON UPDATE no action;