CREATE TABLE "remote_external_app_deliveries" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"app_id" text NOT NULL,
	"event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"aggregate_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"actor" jsonb NOT NULL,
	"payload" jsonb,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"http_status" integer,
	"last_error" text,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "remote_external_app_deliveries_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "remote_external_apps" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"slug" text NOT NULL,
	"agent_id" text NOT NULL,
	"manifest_url" text,
	"manifest" jsonb NOT NULL,
	"state" text NOT NULL,
	"config_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"encrypted_secrets" text,
	"secret_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"has_webhook_secret" boolean DEFAULT false NOT NULL,
	"webhook_secret_version" integer DEFAULT 0 NOT NULL,
	"secrets_version" integer DEFAULT 1 NOT NULL,
	"registered_by" text NOT NULL,
	"responsible_user_id" text,
	"last_health_status" text DEFAULT 'unknown' NOT NULL,
	"last_health_at" timestamp with time zone,
	"last_health_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"version" integer NOT NULL,
	CONSTRAINT "remote_external_apps_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "remote_external_app_deliveries_event_idx" ON "remote_external_app_deliveries" USING btree ("organization_id","app_id","event_id");--> statement-breakpoint
CREATE INDEX "remote_external_app_deliveries_queue_idx" ON "remote_external_app_deliveries" USING btree ("organization_id","status","next_attempt_at","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "remote_external_apps_slug_idx" ON "remote_external_apps" USING btree ("organization_id","slug") WHERE removed_at is null;