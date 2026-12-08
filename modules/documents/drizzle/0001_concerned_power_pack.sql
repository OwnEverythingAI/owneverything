CREATE TABLE "document_comments" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"author_id" text NOT NULL,
	"author_name" text NOT NULL,
	"body" text NOT NULL,
	"mentions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" text NOT NULL,
	"edited_at" text,
	"deleted_at" text,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "document_comments_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "document_comment_mentions" (
	"organization_id" text NOT NULL,
	"comment_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"created_at" text NOT NULL,
	"read_at" text,
	CONSTRAINT "document_comment_mentions_pk" PRIMARY KEY("organization_id","comment_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "document_references" (
	"organization_id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"target_module" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	CONSTRAINT "document_references_pk" PRIMARY KEY("organization_id","document_id","target_module","target_type","target_id")
);
--> statement-breakpoint
CREATE TABLE "document_comment_threads" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"status" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL,
	"last_activity_at" text NOT NULL,
	"resolved_by" text,
	"resolved_at" text,
	"comment_count" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "document_comment_threads_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "is_template" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "document_comments" ADD CONSTRAINT "document_comments_thread_fk" FOREIGN KEY ("organization_id","thread_id") REFERENCES "public"."document_comment_threads"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_comment_mentions" ADD CONSTRAINT "document_mentions_comment_fk" FOREIGN KEY ("organization_id","comment_id") REFERENCES "public"."document_comments"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_references" ADD CONSTRAINT "document_references_document_fk" FOREIGN KEY ("organization_id","document_id") REFERENCES "public"."documents"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_comment_threads" ADD CONSTRAINT "document_threads_document_fk" FOREIGN KEY ("organization_id","document_id") REFERENCES "public"."documents"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_comments_thread_idx" ON "document_comments" USING btree ("organization_id","thread_id","created_at");--> statement-breakpoint
CREATE INDEX "document_mentions_user_idx" ON "document_comment_mentions" USING btree ("organization_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "document_references_target_idx" ON "document_references" USING btree ("organization_id","target_module","target_type","target_id");--> statement-breakpoint
CREATE INDEX "document_threads_document_idx" ON "document_comment_threads" USING btree ("organization_id","document_id","last_activity_at");