import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { companies, contacts } from "@owneverything/core";
import type {
  Actor,
  ActivityContent,
  DealListFilters,
} from "@owneverything/contracts";

const at = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

export const deals = pgTable(
  "crm_deals",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    companyId: uuid("company_id").notNull(),
    contactId: uuid("contact_id"),
    valueMinor: bigint("value_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    /** Compatibility family: one of the six original stages (ADR 0047). */
    stage: text("stage").notNull(),
    /** Configured pipeline stage key. */
    stageKey: text("stage_key").notNull(),
    ownerId: text("owner_id"),
    expectedCloseDate: date("expected_close_date", { mode: "string" }),
    probability: integer("probability"),
    source: text("source"),
    lostReason: text("lost_reason"),
    version: integer("version").notNull().default(1),
    attributes: jsonb("attributes")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    customAttributes: jsonb("custom_attributes")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }),
    index("crm_deals_stage_key_idx").on(t.organizationId, t.stageKey, t.id),
    index("crm_deals_owner_idx").on(t.organizationId, t.ownerId, t.id),
    index("crm_deals_company_idx").on(t.organizationId, t.companyId, t.id),
    index("crm_deals_close_idx").on(
      t.organizationId,
      t.expectedCloseDate,
      t.id,
    ),
  ],
);

export const dealContacts = pgTable(
  "crm_deal_contacts",
  {
    organizationId: text("organization_id").notNull(),
    dealId: uuid("deal_id").notNull(),
    contactId: uuid("contact_id").notNull(),
    role: text("role").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.dealId, t.contactId] }),
    foreignKey({
      columns: [t.organizationId, t.dealId],
      foreignColumns: [deals.organizationId, deals.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }),
    index("crm_deal_contacts_contact_idx").on(t.organizationId, t.contactId),
  ],
);

/** CRM-owned profile of a shared company (ADR 0047). Core owns the company row. */
export const companyProfiles = pgTable(
  "crm_company_profiles",
  {
    organizationId: text("organization_id").notNull(),
    companyId: uuid("company_id").notNull(),
    domain: text("domain"),
    /** Normalized domain without a leading `www.`, for duplicate checks. */
    domainKey: text("domain_key"),
    industry: text("industry"),
    sizeBand: text("size_band"),
    address: jsonb("address").$type<Record<string, string>>(),
    phone: text("phone"),
    placeId: text("place_id"),
    description: text("description"),
    faviconUrl: text("favicon_url"),
    enrichedAt: at("enriched_at"),
    attributes: jsonb("attributes")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.companyId] }),
    foreignKey({
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }),
    index("crm_company_profiles_domain_idx").on(t.organizationId, t.domainKey),
  ],
);

/** CRM-owned profile of a shared contact (ADR 0047). Core owns the contact row. */
export const contactProfiles = pgTable(
  "crm_contact_profiles",
  {
    organizationId: text("organization_id").notNull(),
    contactId: uuid("contact_id").notNull(),
    title: text("title"),
    additionalEmails: jsonb("additional_emails")
      .$type<{ address: string; label: string }[]>()
      .notNull()
      .default([]),
    /** Lowercased primary and additional addresses, for duplicate checks. */
    emailKeys: text("email_keys").array().notNull().default([]),
    phones: jsonb("phones")
      .$type<{ number: string; label: string }[]>()
      .notNull()
      .default([]),
    mergedIntoId: uuid("merged_into_id"),
    mergedAt: at("merged_at"),
    enrichedAt: at("enriched_at"),
    attributes: jsonb("attributes")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.contactId] }),
    foreignKey({
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }),
    index("crm_contact_profiles_email_idx").using("gin", t.emailKeys),
  ],
);

/** Contact company changes made through CRM. */
export const contactCompanyHistory = pgTable(
  "crm_contact_company_history",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    contactId: uuid("contact_id").notNull(),
    fromCompanyId: uuid("from_company_id"),
    toCompanyId: uuid("to_company_id"),
    actor: jsonb("actor").$type<Actor>().notNull(),
    changedAt: at("changed_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("crm_contact_history_contact_idx").on(
      t.organizationId,
      t.contactId,
      t.changedAt,
    ),
    index("crm_contact_history_from_idx").on(t.organizationId, t.fromCompanyId),
    index("crm_contact_history_to_idx").on(t.organizationId, t.toCompanyId),
  ],
);

export const activities = pgTable(
  "crm_activities",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    subjectType: text("subject_type", {
      enum: ["company", "contact", "deal"],
    }).notNull(),
    subjectId: uuid("subject_id").notNull(),
    kind: text("kind", {
      enum: ["note", "call", "meeting", "reminder"],
    }).notNull(),
    content: jsonb("content").$type<ActivityContent>().notNull(),
    /** Timeline position: creation for notes/reminders, when it happened for calls/meetings. */
    occurredAt: at("occurred_at").notNull(),
    participantIds: uuid("participant_ids").array().notNull().default([]),
    dueDate: date("due_date", { mode: "string" }),
    assigneeId: text("assignee_id"),
    completedAt: at("completed_at"),
    author: jsonb("author").$type<Actor>().notNull(),
    authorId: text("author_id").notNull(),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
    deletedAt: at("deleted_at"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("crm_activities_subject_idx").on(
      t.organizationId,
      t.subjectType,
      t.subjectId,
      t.occurredAt,
    ),
    index("crm_activities_participants_idx").using("gin", t.participantIds),
    index("crm_activities_reminder_idx").on(
      t.organizationId,
      t.assigneeId,
      t.dueDate,
      t.id,
    ),
  ],
);

/** Retained content of every activity version. */
export const activityRevisions = pgTable(
  "crm_activity_revisions",
  {
    organizationId: text("organization_id").notNull(),
    activityId: uuid("activity_id").notNull(),
    version: integer("version").notNull(),
    content: jsonb("content").$type<ActivityContent>().notNull(),
    editor: jsonb("editor").$type<Actor>().notNull(),
    editedAt: at("edited_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.activityId, t.version] }),
    foreignKey({
      columns: [t.organizationId, t.activityId],
      foreignColumns: [activities.organizationId, activities.id],
    }),
  ],
);

/** References from a CRM record to another module's record. Never a copy of its content. */
export const recordLinks = pgTable(
  "crm_record_links",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    subjectType: text("subject_type", {
      enum: ["company", "contact", "deal"],
    }).notNull(),
    subjectId: uuid("subject_id").notNull(),
    targetModule: text("target_module").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    origin: text("origin", { enum: ["created", "linked"] }).notNull(),
    actor: jsonb("actor").$type<Actor>().notNull(),
    createdAt: at("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("crm_record_links_unique_idx").on(
      t.organizationId,
      t.subjectType,
      t.subjectId,
      t.targetModule,
      t.targetType,
      t.targetId,
    ),
    index("crm_record_links_subject_idx").on(
      t.organizationId,
      t.subjectType,
      t.subjectId,
      t.createdAt,
    ),
  ],
);

/** Personal filters; never a cached or independently authorized result. */
export const dealViews = pgTable(
  "crm_deal_views",
  {
    organizationId: text("organization_id").notNull(),
    userId: text("user_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    layout: text("layout", { enum: ["list", "board"] }).notNull(),
    filters: jsonb("filters").$type<DealListFilters>().notNull(),
    version: integer("version").notNull().default(1),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.userId, t.id] })],
);

/* Zero-DDL Custom Objects, Typed Attributes, Lists, & Enrichment (ADR 0068). */

export const crmObjects = pgTable(
  "crm_objects",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    singularName: text("singular_name").notNull(),
    pluralName: text("plural_name").notNull(),
    icon: text("icon"),
    isSystem: boolean("is_system").notNull().default(false),
    archivedAt: at("archived_at"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "crm_objects_pk", columns: [t.organizationId, t.id] }),
    uniqueIndex("crm_objects_slug_uidx").on(t.organizationId, t.slug),
  ],
);

export const crmAttributeDefinitions = pgTable(
  "crm_attribute_definitions",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    scopeKind: text("scope_kind").notNull(),
    scopeId: uuid("scope_id").notNull(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    type: text("type").notNull(),
    config: jsonb("config")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    required: boolean("required").notNull().default(false),
    position: integer("position").notNull().default(0),
    archivedAt: at("archived_at"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "crm_attr_defs_pk",
      columns: [t.organizationId, t.id],
    }),
    uniqueIndex("crm_attr_defs_scope_key_uidx").on(
      t.organizationId,
      t.scopeKind,
      t.scopeId,
      t.key,
    ),
    index("crm_attr_defs_scope_pos_idx").on(
      t.organizationId,
      t.scopeKind,
      t.scopeId,
      t.position,
    ),
  ],
);

export const crmCustomRecords = pgTable(
  "crm_custom_records",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    objectId: uuid("object_id").notNull(),
    title: text("title").notNull(),
    attributes: jsonb("attributes")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "crm_custom_rec_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "crm_custom_rec_obj_fk",
      columns: [t.organizationId, t.objectId],
      foreignColumns: [crmObjects.organizationId, crmObjects.id],
    }),
    index("crm_custom_rec_obj_idx").on(
      t.organizationId,
      t.objectId,
      t.updatedAt,
      t.id,
    ),
  ],
);

export const crmAttributeValues = pgTable(
  "crm_attribute_values",
  {
    organizationId: text("organization_id").notNull(),
    targetKind: text("target_kind").notNull(),
    targetId: uuid("target_id").notNull(),
    attributeId: uuid("attribute_id").notNull(),
    valueOrder: integer("value_order").notNull().default(0),
    textVal: text("text_val"),
    numVal: doublePrecision("num_val"),
    dateVal: at("date_val"),
    boolVal: boolean("bool_val"),
    refVal: uuid("ref_val"),
    refKind: text("ref_kind"),
  },
  (t) => [
    primaryKey({
      name: "crm_attr_vals_pk",
      columns: [
        t.organizationId,
        t.targetKind,
        t.targetId,
        t.attributeId,
        t.valueOrder,
      ],
    }),
    foreignKey({
      name: "crm_attr_vals_def_fk",
      columns: [t.organizationId, t.attributeId],
      foreignColumns: [
        crmAttributeDefinitions.organizationId,
        crmAttributeDefinitions.id,
      ],
    }),
    index("crm_attr_vals_text_idx").on(
      t.organizationId,
      t.attributeId,
      t.textVal,
      t.targetId,
    ),
    index("crm_attr_vals_num_idx").on(
      t.organizationId,
      t.attributeId,
      t.numVal,
      t.targetId,
    ),
    index("crm_attr_vals_date_idx").on(
      t.organizationId,
      t.attributeId,
      t.dateVal,
      t.targetId,
    ),
    index("crm_attr_vals_bool_idx").on(
      t.organizationId,
      t.attributeId,
      t.boolVal,
      t.targetId,
    ),
    index("crm_attr_vals_ref_idx").on(
      t.organizationId,
      t.attributeId,
      t.refVal,
      t.targetId,
    ),
  ],
);

export const crmLists = pgTable(
  "crm_lists",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    targetKind: text("target_kind").notNull(),
    targetObjectId: uuid("target_object_id"),
    description: text("description"),
    archivedAt: at("archived_at"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "crm_lists_pk", columns: [t.organizationId, t.id] }),
    uniqueIndex("crm_lists_slug_uidx").on(t.organizationId, t.slug),
  ],
);

export const crmListEntries = pgTable(
  "crm_list_entries",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    listId: uuid("list_id").notNull(),
    targetKind: text("target_kind").notNull(),
    targetId: uuid("target_id").notNull(),
    stageOptionId: text("stage_option_id"),
    attributes: jsonb("attributes")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    position: integer("position").notNull().default(0),
    createdBy: text("created_by").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "crm_list_entries_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "crm_list_entries_list_fk",
      columns: [t.organizationId, t.listId],
      foreignColumns: [crmLists.organizationId, crmLists.id],
    }).onDelete("cascade"),
    uniqueIndex("crm_list_entries_target_uidx").on(
      t.organizationId,
      t.listId,
      t.targetKind,
      t.targetId,
    ),
    index("crm_list_entries_stage_idx").on(
      t.organizationId,
      t.listId,
      t.stageOptionId,
      t.position,
    ),
  ],
);

export const crmListViews = pgTable(
  "crm_list_views",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    listId: uuid("list_id").notNull(),
    name: text("name").notNull(),
    scope: text("scope").notNull(),
    ownerId: text("owner_id").notNull(),
    layout: text("layout").notNull(),
    config: jsonb("config")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "crm_list_views_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "crm_list_views_list_fk",
      columns: [t.organizationId, t.listId],
      foreignColumns: [crmLists.organizationId, crmLists.id],
    }).onDelete("cascade"),
  ],
);

export const crmEnrichmentJobs = pgTable(
  "crm_enrichment_jobs",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    targetKind: text("target_kind").notNull(),
    targetId: uuid("target_id").notNull(),
    domain: text("domain"),
    adapter: text("adapter").notNull().default("domain_html"),
    query: text("query"),
    csvRow: jsonb("csv_row").$type<Record<string, string> | null>(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    leaseExpiresAt: at("lease_expires_at"),
    error: text("error"),
    result: jsonb("result").$type<Record<string, unknown> | null>(),
    requestedBy: text("requested_by").notNull(),
    createdAt: at("created_at").notNull(),
    completedAt: at("completed_at"),
  },
  (t) => [
    primaryKey({
      name: "crm_enrich_jobs_pk",
      columns: [t.organizationId, t.id],
    }),
    index("crm_enrich_jobs_status_idx").on(
      t.status,
      t.leaseExpiresAt,
      t.createdAt,
    ),
    index("crm_enrich_jobs_target_idx").on(
      t.organizationId,
      t.targetKind,
      t.targetId,
      t.createdAt,
    ),
    uniqueIndex("crm_enrich_jobs_active_uidx")
      .on(t.organizationId, t.targetKind, t.targetId)
      .where(sql`status in ('pending', 'running')`),
  ],
);
