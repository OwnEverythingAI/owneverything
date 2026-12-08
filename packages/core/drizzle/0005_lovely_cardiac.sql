CREATE TABLE "configuration_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"key" text NOT NULL,
	"revision" integer NOT NULL,
	"schema_version" integer NOT NULL,
	"content" jsonb NOT NULL,
	"actor" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"receipt_key" text NOT NULL,
	CONSTRAINT "configuration_revisions_organization_id_key_revision_unique" UNIQUE("organization_id","key","revision")
);
