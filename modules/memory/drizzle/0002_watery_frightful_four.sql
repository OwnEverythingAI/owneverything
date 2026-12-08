CREATE TABLE "memory_entries" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"scope_kind" text DEFAULT 'workspace' NOT NULL,
	"scope_id" text,
	"scope_label" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tags_text" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source_kind" text NOT NULL,
	"source_ref" text,
	"thread_id" uuid,
	"created_by_kind" text NOT NULL,
	"created_by_id" text NOT NULL,
	"created_by_name" text,
	"created_run_id" text,
	"updated_by_kind" text NOT NULL,
	"updated_by_id" text NOT NULL,
	"updated_by_name" text,
	"updated_run_id" text,
	"archived_by_kind" text,
	"archived_by_id" text,
	"archived_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(tags_text, '')), 'B') || setweight(to_tsvector('english', coalesce(body, '')), 'C') || setweight(to_tsvector('english', coalesce(scope_label, '')), 'D')) STORED,
	CONSTRAINT "memory_entries_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "memory_entry_revisions" (
	"organization_id" text NOT NULL,
	"entry_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"change_kind" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_id" text,
	"scope_label" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_ref" text,
	"author_actor_kind" text NOT NULL,
	"author_actor_id" text NOT NULL,
	"author_name" text,
	"run_id" text,
	"change_note" text,
	"created_at" text NOT NULL,
	CONSTRAINT "memory_entry_revisions_organization_id_entry_id_version_pk" PRIMARY KEY("organization_id","entry_id","version")
);
--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_organization_id_thread_id_memory_threads_organization_id_id_fk" FOREIGN KEY ("organization_id","thread_id") REFERENCES "public"."memory_threads"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_revisions" ADD CONSTRAINT "memory_entry_revisions_organization_id_entry_id_memory_entries_organization_id_id_fk" FOREIGN KEY ("organization_id","entry_id") REFERENCES "public"."memory_entries"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_entries_scope_idx" ON "memory_entries" USING btree ("organization_id","status","kind","scope_kind","scope_id","updated_at");--> statement-breakpoint
CREATE INDEX "memory_entries_thread_idx" ON "memory_entries" USING btree ("organization_id","thread_id");--> statement-breakpoint
CREATE INDEX "memory_entries_tags_gin_idx" ON "memory_entries" USING gin ("tags" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "memory_entries_search_gin_idx" ON "memory_entries" USING gin ("search_vector");--> statement-breakpoint
CREATE INDEX "memory_entry_revisions_entry_idx" ON "memory_entry_revisions" USING btree ("organization_id","entry_id","version");