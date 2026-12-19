CREATE TABLE "github_installations" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"github_installation_id" text NOT NULL,
	"account_login" text,
	"account_type" text,
	"repository_selection" text DEFAULT 'selected' NOT NULL,
	"suspended_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "github_installations_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "github_repositories" ADD COLUMN "installation_id" uuid;--> statement-breakpoint
ALTER TABLE "github_repositories" ADD COLUMN "external_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "github_installation_external_idx" ON "github_installations" USING btree ("organization_id","github_installation_id");--> statement-breakpoint
ALTER TABLE "github_repositories" ADD CONSTRAINT "github_repositories_installation_fk" FOREIGN KEY ("organization_id","installation_id") REFERENCES "public"."github_installations"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_repository_installation_idx" ON "github_repositories" USING btree ("organization_id","installation_id");--> statement-breakpoint
CREATE INDEX "github_repository_external_idx" ON "github_repositories" USING btree ("organization_id","external_id");