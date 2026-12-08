CREATE TABLE "remote_plugins" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"name" text NOT NULL,
	"agent_id" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"state" text NOT NULL,
	"registered_by" text NOT NULL,
	"responsible_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"version" integer NOT NULL,
	CONSTRAINT "remote_plugins_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "remote_plugin_runs" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"plugin_id" text NOT NULL,
	"plugin_name" text NOT NULL,
	"plugin_version" integer NOT NULL,
	"manifest" jsonb NOT NULL,
	"command" text NOT NULL,
	"input" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"adapter" text,
	"handle" jsonb,
	"result" jsonb,
	"error" jsonb,
	"usage" jsonb,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "remote_plugin_runs_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "remote_plugins_name_idx" ON "remote_plugins" USING btree ("organization_id","name") WHERE removed_at is null;--> statement-breakpoint
CREATE INDEX "remote_plugin_runs_status_idx" ON "remote_plugin_runs" USING btree ("organization_id","status","created_at");--> statement-breakpoint
CREATE INDEX "remote_plugin_runs_plugin_idx" ON "remote_plugin_runs" USING btree ("organization_id","plugin_id","created_at");