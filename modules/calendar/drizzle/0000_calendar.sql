CREATE TABLE "calendar_attendees" (
	"organization_id" text NOT NULL,
	"event_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"attendee_id" text NOT NULL,
	"response" text DEFAULT 'needs_action' NOT NULL,
	"responded_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "calendar_attendees_organization_id_event_id_kind_attendee_id_pk" PRIMARY KEY("organization_id","event_id","kind","attendee_id")
);
--> statement-breakpoint
CREATE TABLE "calendar_events" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"calendar_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"all_day" boolean NOT NULL,
	"time_zone" text NOT NULL,
	"start_date" text NOT NULL,
	"start_time" text,
	"end_date" text NOT NULL,
	"end_time" text,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"series_end_at" timestamp with time zone,
	"location" text NOT NULL,
	"recurrence" jsonb NOT NULL,
	"reminder_minutes" integer,
	"links" jsonb NOT NULL,
	"organizer_id" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "calendar_events_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "calendar_feeds" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"calendar_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"token_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "calendar_feeds_organization_id_user_id_calendar_id_version_pk" PRIMARY KEY("organization_id","user_id","calendar_id","version")
);
--> statement-breakpoint
CREATE TABLE "calendar_grants" (
	"organization_id" text NOT NULL,
	"calendar_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"access" text NOT NULL,
	"granted_by" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calendar_grants_organization_id_calendar_id_user_id_pk" PRIMARY KEY("organization_id","calendar_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "calendar_overrides" (
	"organization_id" text NOT NULL,
	"event_id" uuid NOT NULL,
	"occurrence_date" text NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	"title" text,
	"location" text,
	"start_date" text,
	"start_time" text,
	"end_date" text,
	"end_time" text,
	CONSTRAINT "calendar_overrides_organization_id_event_id_occurrence_date_pk" PRIMARY KEY("organization_id","event_id","occurrence_date")
);
--> statement-breakpoint
CREATE TABLE "calendar_calendars" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"owner_id" text,
	"visibility" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "calendar_calendars_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "calendar_attendees" ADD CONSTRAINT "calendar_attendees_organization_id_event_id_calendar_events_organization_id_id_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "public"."calendar_events"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_events" ADD CONSTRAINT "calendar_events_organization_id_calendar_id_calendar_calendars_organization_id_id_fk" FOREIGN KEY ("organization_id","calendar_id") REFERENCES "public"."calendar_calendars"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_feeds" ADD CONSTRAINT "calendar_feeds_organization_id_calendar_id_calendar_calendars_organization_id_id_fk" FOREIGN KEY ("organization_id","calendar_id") REFERENCES "public"."calendar_calendars"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_grants" ADD CONSTRAINT "calendar_grants_organization_id_calendar_id_calendar_calendars_organization_id_id_fk" FOREIGN KEY ("organization_id","calendar_id") REFERENCES "public"."calendar_calendars"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_overrides" ADD CONSTRAINT "calendar_overrides_organization_id_event_id_calendar_events_organization_id_id_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "public"."calendar_events"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calendar_attendee_idx" ON "calendar_attendees" USING btree ("organization_id","kind","attendee_id");--> statement-breakpoint
CREATE INDEX "calendar_event_range_idx" ON "calendar_events" USING btree ("organization_id","calendar_id","start_at");--> statement-breakpoint
CREATE INDEX "calendar_event_series_end_idx" ON "calendar_events" USING btree ("organization_id","series_end_at");--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_feed_token_idx" ON "calendar_feeds" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_feed_active_idx" ON "calendar_feeds" USING btree ("organization_id","user_id","calendar_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "calendar_grant_user_idx" ON "calendar_grants" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_team_idx" ON "calendar_calendars" USING btree ("organization_id") WHERE kind = 'team';--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_personal_idx" ON "calendar_calendars" USING btree ("organization_id","owner_id") WHERE kind = 'personal';