CREATE TABLE "documents" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"title" text NOT NULL,
	"folder" text NOT NULL,
	"kind" text NOT NULL,
	"body" text NOT NULL,
	"company_id" uuid,
	"project_id" uuid,
	"ticket_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "documents_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "document_space_grants" (
	"organization_id" text NOT NULL,
	"space_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	CONSTRAINT "document_space_grants_organization_id_space_id_user_id_pk" PRIMARY KEY("organization_id","space_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "document_revisions" (
	"organization_id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"file_name" text,
	"data" text,
	"created_at" text NOT NULL,
	"author" jsonb NOT NULL,
	CONSTRAINT "document_revisions_organization_id_document_id_version_pk" PRIMARY KEY("organization_id","document_id","version")
);
--> statement-breakpoint
CREATE TABLE "document_spaces" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"visibility" text NOT NULL,
	"owner_id" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "document_spaces_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_organization_id_space_id_document_spaces_organization_id_id_fk" FOREIGN KEY ("organization_id","space_id") REFERENCES "public"."document_spaces"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_space_grants" ADD CONSTRAINT "document_space_grants_organization_id_space_id_document_spaces_organization_id_id_fk" FOREIGN KEY ("organization_id","space_id") REFERENCES "public"."document_spaces"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_organization_id_document_id_documents_organization_id_id_fk" FOREIGN KEY ("organization_id","document_id") REFERENCES "public"."documents"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "documents_space_idx" ON "documents" USING btree ("organization_id","space_id","id");