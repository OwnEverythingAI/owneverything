import { z } from "zod";
import { CaptureUtmTouch } from "./capture.ts";
import { Id } from "./entities.ts";

/** Stable transport contracts: shared by UI adapters, plugins, and agents. */
export const RecordId = z.uuid();
export const CrmSlug = z
  .string()
  .trim()
  .min(2)
  .max(48)
  .regex(/^[a-z][a-z0-9_]*$/);
export const CrmAttributeKey = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/);
export const CrmTargetKind = z.enum([
  "company",
  "contact",
  "deal",
  "custom_record",
]);
export const CrmAttributeScopeKind = z.enum(["object", "list"]);
export const CrmAttributeType = z.enum([
  "text",
  "number",
  "currency",
  "select",
  "multi_select",
  "date",
  "checkbox",
  "url",
  "email",
  "member",
  "record_ref",
]);
export const CrmCustomAttributes = z.record(CrmAttributeKey, z.json());
export const CrmAttributeOption = z.strictObject({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  color: z.string().trim().min(1).max(24).optional(),
  position: z.number().int().min(0).optional(),
});
export const CrmAttributeConfig = z.strictObject({
  options: z.array(CrmAttributeOption).max(100).optional(),
  currencyCode: z.string().trim().length(3).optional(),
  targetObjectSlug: CrmSlug.optional(),
  targetKind: CrmTargetKind.optional(),
  placeholder: z.string().max(120).optional(),
});
export const CrmFilterOperator = z.enum([
  "eq",
  "neq",
  "contains",
  "in",
  "gt",
  "lt",
  "is_empty",
  "is_not_empty",
]);
export const CrmFilterRule = z.strictObject({
  id: z.string().min(1).max(64),
  field: z.string().min(1).max(80),
  operator: CrmFilterOperator,
  value: z
    .union([z.string(), z.number(), z.boolean(), z.array(z.string())])
    .nullable()
    .optional(),
});
export const CrmFilterGroup = z.strictObject({
  conjunction: z.enum(["and", "or"]),
  rules: z.array(CrmFilterRule).max(25),
});
export const CrmSortSpec = z.strictObject({
  field: z.string().min(1).max(80),
  direction: z.enum(["asc", "desc"]),
});
export const AttributesInput = z.record(
  z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$/),
  z.json(),
);
export const Attributes = AttributesInput.default({});
const name = z.string().trim().min(1).max(200);
const optionalText = (max: number) => z.string().trim().max(max).nullable();
/** A hostname such as `example.com`; callers strip any scheme or path first. */
export const CompanyDomain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/);
export const CompanySizeBand = z.enum([
  "1-10",
  "11-50",
  "51-200",
  "201-1000",
  "1001-5000",
  "5001+",
]);
export type CompanySizeBand = z.infer<typeof CompanySizeBand>;
const addressLine = (max: number) => z.string().trim().max(max).default("");
export const PostalAddress = z.strictObject({
  line1: addressLine(200),
  line2: addressLine(200),
  city: addressLine(120),
  region: addressLine(120),
  postalCode: addressLine(20),
  country: addressLine(80),
});
export type PostalAddress = z.infer<typeof PostalAddress>;
/**
 * `allow` (default) creates regardless of possible duplicates. `reject` fails
 * with CONFLICT when a company shares the normalized domain or a contact
 * shares any normalized email address (ADR 0047).
 */
export const DuplicatePolicy = z.enum(["allow", "reject"]).default("allow");
/** Omitted profile fields keep their stored values on update (ADR 0047). */
const companyProfileInput = {
  domain: CompanyDomain.nullable().optional(),
  industry: optionalText(80).optional(),
  sizeBand: CompanySizeBand.nullable().optional(),
  address: PostalAddress.nullable().optional(),
  phone: optionalText(40).optional(),
  placeId: optionalText(200).optional(),
  description: optionalText(2000).optional(),
  customAttributes: CrmCustomAttributes.optional(),
  /** Read-only; accepted so a read record can be sent back, and ignored. */
  faviconUrl: z.string().nullable().optional(),
  /** Read-only; accepted so a read record can be sent back, and ignored. */
  enrichedAt: z.iso.datetime({ offset: true }).nullable().optional(),
};
const companyProfileOutput = {
  domain: z.string().nullable(),
  industry: z.string().nullable(),
  sizeBand: CompanySizeBand.nullable(),
  address: PostalAddress.nullable(),
  phone: z.string().nullable().optional(),
  placeId: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  faviconUrl: z.string().nullable().optional(),
  enrichedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  customAttributes: CrmCustomAttributes.optional(),
};
export const CompanyFields = z.strictObject({
  name,
  attributes: Attributes,
  ...companyProfileInput,
});
export const ContactEmail = z.strictObject({
  address: z.email().max(320),
  label: z.string().trim().max(40).default(""),
});
export const ContactPhone = z.strictObject({
  number: z
    .string()
    .trim()
    .min(3)
    .max(40)
    .regex(/^\+?[0-9().\s-]+(?:\s*(?:x|ext\.?)\s*[0-9]{1,6})?$/i),
  label: z.string().trim().max(40).default(""),
});
/** Omitted profile fields keep their stored values on update (ADR 0047). */
const contactProfileInput = {
  title: optionalText(120).optional(),
  /** Addresses in addition to the primary `email`. */
  additionalEmails: z.array(ContactEmail).max(10).optional(),
  phones: z.array(ContactPhone).max(10).optional(),
  /** Read-only; accepted so a read record can be sent back, and ignored. */
  mergedIntoId: z.uuid().nullable().optional(),
  customAttributes: CrmCustomAttributes.optional(),
  /** Read-only; accepted so a read record can be sent back, and ignored. */
  enrichedAt: z.iso.datetime({ offset: true }).nullable().optional(),
};
const contactProfileOutput = {
  title: z.string().nullable(),
  additionalEmails: z.array(ContactEmail),
  phones: z.array(ContactPhone),
  /** Set when this contact was merged into another; the ID stays resolvable. */
  mergedIntoId: z.uuid().nullable(),
  enrichedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  customAttributes: CrmCustomAttributes.optional(),
};
export const ContactFields = z.strictObject({
  displayName: name,
  email: z.email().max(320).nullable().default(null),
  companyId: RecordId.nullable().default(null),
  attributes: Attributes,
  ...contactProfileInput,
});
/** The six original stages. `stage` keeps this compatibility family (ADR 0047). */
export const DealStageFamily = z.enum([
  "discovery",
  "qualified",
  "proposal",
  "negotiation",
  "won",
  "lost",
]);
export const PipelineStageKey = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const PipelineStageCategory = z.enum(["open", "won", "lost"]);
export const DealContactRoleName = z.enum([
  "champion",
  "decision_maker",
  "economic_buyer",
  "influencer",
  "technical_evaluator",
  "end_user",
  "blocker",
  "other",
]);
export const DealContactRole = z.strictObject({
  contactId: RecordId,
  role: DealContactRoleName,
});
const dealBase = {
  name,
  companyId: RecordId,
  contactId: RecordId.nullable().default(null),
  valueMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/),
  stage: DealStageFamily.default("discovery"),
  attributes: Attributes,
};
/** Omitted fields keep their stored values on update (ADR 0047). */
const dealExtraInput = {
  /** Configured pipeline stage. When present, `stage` must be its family. */
  stageKey: PipelineStageKey.optional(),
  ownerId: Id.nullable().optional(),
  expectedCloseDate: z.iso.date().nullable().optional(),
  /** Null uses the stage probability. */
  probability: z.number().int().min(0).max(100).nullable().optional(),
  source: optionalText(80).optional(),
  /** Required when the deal enters the lost stage. */
  lostReason: optionalText(500).optional(),
  contactRoles: z.array(DealContactRole).max(20).optional(),
  /** Read-only; accepted so a read record can be sent back, and ignored. */
  stageCategory: PipelineStageCategory.optional(),
  customAttributes: CrmCustomAttributes.optional(),
};
const dealExtraOutput = {
  stageKey: PipelineStageKey,
  stageCategory: PipelineStageCategory,
  ownerId: Id.nullable(),
  expectedCloseDate: z.iso.date().nullable(),
  probability: z.number().int().min(0).max(100).nullable(),
  source: z.string().nullable(),
  lostReason: z.string().nullable(),
  contactRoles: z.array(DealContactRole),
  customAttributes: CrmCustomAttributes.optional(),
};
export const DealPatchFields = z.strictObject({
  name: name.optional(),
  companyId: RecordId.optional(),
  contactId: RecordId.nullable().optional(),
  valueMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  stage: DealStageFamily.optional(),
  attributes: AttributesInput.optional(),
  ...dealExtraInput,
});
export const DealFields = z.strictObject({ ...dealBase, ...dealExtraInput });
const identity = { id: RecordId, version: z.number().int().positive() };
export const CompanyRecord = z.object({
  name,
  attributes: Attributes,
  ...identity,
  ...companyProfileOutput,
});
export const ContactRecord = z.object({
  displayName: name,
  email: z.email().max(320).nullable().default(null),
  companyId: RecordId.nullable().default(null),
  attributes: Attributes,
  ...identity,
  ...contactProfileOutput,
});
export const DealRecord = z.object({
  ...dealBase,
  ...identity,
  ...dealExtraOutput,
});
export const CreateCompany = CompanyFields.extend({
  onDuplicate: DuplicatePolicy,
});
export const CreateContact = ContactFields.extend({
  onDuplicate: DuplicatePolicy,
});
export const ListRecords = z.strictObject({
  limit: z.number().int().min(1).max(100).default(50),
  after: RecordId.optional(),
});
export const SearchCompanies = ListRecords.extend({
  query: z.string().trim().max(200).default(""),
  filter: CrmFilterGroup.optional(),
  sort: CrmSortSpec.optional(),
  offset: z.number().int().min(0).max(5000).optional(),
});
export const SearchContacts = SearchCompanies.extend({
  companyId: RecordId.optional(),
});
const minor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Server-side deal list filters. Value ranges apply within one currency. */
export const DealListFilters = z.strictObject({
  query: z.string().trim().max(200).default(""),
  stageKey: PipelineStageKey.optional(),
  /** `mine` is relative to the person viewing. */
  ownership: z.enum(["any", "mine", "unassigned"]).default("any"),
  ownerId: Id.optional(),
  companyId: RecordId.optional(),
  closeFrom: z.iso.date().optional(),
  closeThrough: z.iso.date().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  minValueMinor: minor.optional(),
  maxValueMinor: minor.optional(),
});
export type DealListFilters = z.infer<typeof DealListFilters>;
export const SearchDeals = SearchContacts.extend({
  stage: DealStageFamily.optional(),
  ...DealListFilters.omit({ query: true, companyId: true }).shape,
});
export const CompanySearchPage = z.object({
  rows: z.array(CompanyRecord),
  nextCursor: RecordId.nullable(),
  nextOffset: z.number().int().min(0).nullable().optional(),
});
export const ContactSearchRow = ContactRecord.extend({
  companyName: z.string().nullable(),
});
export const ContactSearchPage = z.object({
  rows: z.array(ContactSearchRow),
  nextCursor: RecordId.nullable(),
  nextOffset: z.number().int().min(0).nullable().optional(),
});
export const DealSearchRow = DealRecord.extend({
  companyName: z.string().nullable(),
  contactName: z.string().nullable(),
  ownerName: z.string().nullable(),
});
export const DealSearchPage = z.object({
  rows: z.array(DealSearchRow),
  nextCursor: RecordId.nullable(),
  nextOffset: z.number().int().min(0).nullable().optional(),
});
export const UpdateCompany = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  name: name.optional(),
  attributes: AttributesInput.optional(),
  ...companyProfileInput,
});
export const UpdateContact = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  displayName: name.optional(),
  email: z.email().max(320).nullable().optional(),
  companyId: RecordId.nullable().optional(),
  attributes: AttributesInput.optional(),
  ...contactProfileInput,
});
/**
 * Payload of the `crm.deal.won` event. CRM publishes it and subscribers such
 * as Projects parse it; both use this one schema. Actor identity is in the
 * event envelope.
 */
export const DealWonPayload = z.object({
  dealId: RecordId,
  customerId: RecordId,
  valueMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export const UpdateDeal = DealPatchFields.extend({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
});

/* Zero-DDL Custom Objects, Typed Attributes, Lists, CSV & Enrichment (ADR 0068). */

export const CrmObject = z.strictObject({
  id: RecordId,
  slug: CrmSlug,
  name: z.string().trim().min(1).max(80),
  singularName: z.string().trim().min(1).max(60),
  pluralName: z.string().trim().min(1).max(60),
  icon: z.string().trim().max(40).nullable().optional(),
  isSystem: z.boolean(),
  archivedAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export const CrmObjectCreate = z.strictObject({
  slug: CrmSlug.optional(),
  name: z.string().trim().min(1).max(80),
  singularName: z.string().trim().min(1).max(60).optional(),
  pluralName: z.string().trim().min(1).max(60).optional(),
  icon: z.string().trim().max(40).optional(),
});
export const CrmObjectUpdate = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(80).optional(),
  singularName: z.string().trim().min(1).max(60).optional(),
  pluralName: z.string().trim().min(1).max(60).optional(),
  icon: z.string().trim().max(40).nullable().optional(),
});
export const CrmObjectArchive = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  archived: z.boolean().optional(),
});
export const CrmObjectList = z.strictObject({
  includeArchived: z.boolean().optional(),
});

export const CrmAttributeDefinition = z.strictObject({
  id: RecordId,
  scopeKind: CrmAttributeScopeKind,
  scopeId: RecordId,
  key: CrmAttributeKey,
  label: z.string().trim().min(1).max(80),
  type: CrmAttributeType,
  config: CrmAttributeConfig,
  required: z.boolean(),
  position: z.number().int().min(0),
  archivedAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export const CrmAttributeCreate = z.strictObject({
  scopeKind: CrmAttributeScopeKind,
  scopeId: RecordId,
  key: CrmAttributeKey.optional(),
  label: z.string().trim().min(1).max(80),
  type: CrmAttributeType,
  config: CrmAttributeConfig.optional(),
  required: z.boolean().optional(),
  position: z.number().int().min(0).optional(),
});
export const CrmAttributeUpdate = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  label: z.string().trim().min(1).max(80).optional(),
  config: CrmAttributeConfig.optional(),
  required: z.boolean().optional(),
  position: z.number().int().min(0).optional(),
});
export const CrmAttributeArchive = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  archived: z.boolean().optional(),
});
export const CrmAttributeList = z.strictObject({
  scopeKind: CrmAttributeScopeKind.optional(),
  scopeId: RecordId.optional(),
  includeArchived: z.boolean().optional(),
});

export const CrmCustomRecord = z.strictObject({
  id: RecordId,
  objectId: RecordId,
  objectSlug: CrmSlug,
  title: z.string().trim().min(1).max(160),
  attributes: CrmCustomAttributes,
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export const CrmCustomRecordCreate = z.strictObject({
  objectId: RecordId.optional(),
  objectSlug: CrmSlug.optional(),
  title: z.string().trim().min(1).max(160),
  attributes: CrmCustomAttributes.optional(),
});
export const CrmCustomRecordUpdate = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  title: z.string().trim().min(1).max(160).optional(),
  attributes: CrmCustomAttributes.optional(),
});
export const CrmCustomRecordGet = z.strictObject({
  id: RecordId,
});
export const CrmCustomRecordList = z.strictObject({
  objectId: RecordId.optional(),
  objectSlug: CrmSlug.optional(),
  query: z.string().trim().max(120).optional(),
  filter: CrmFilterGroup.optional(),
  sort: CrmSortSpec.optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).max(5000).optional(),
});
export const CrmCustomRecordPage = z.strictObject({
  rows: z.array(CrmCustomRecord),
  nextOffset: z.number().int().min(0).nullable(),
});
export const CrmRecordBulkUpdate = z.strictObject({
  targetKind: CrmTargetKind,
  ids: z.array(RecordId).min(1).max(100),
  customAttributes: CrmCustomAttributes,
});
export const CrmRecordBulkUpdateResult = z.strictObject({
  updatedCount: z.number().int().min(0),
});

export const CrmList = z.strictObject({
  id: RecordId,
  name: z.string().trim().min(1).max(80),
  slug: CrmSlug,
  targetKind: CrmTargetKind,
  targetObjectId: RecordId.nullable(),
  description: z.string().max(400).nullable().optional(),
  archivedAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export const CrmListCreate = z.strictObject({
  name: z.string().trim().min(1).max(80),
  slug: CrmSlug.optional(),
  targetKind: CrmTargetKind,
  targetObjectId: RecordId.optional(),
  description: z.string().max(400).optional(),
});
export const CrmListUpdate = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(400).nullable().optional(),
});
export const CrmListGet = z.strictObject({
  id: RecordId,
});
export const CrmListList = z.strictObject({
  includeArchived: z.boolean().optional(),
});
export const CrmListDelete = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  permanent: z.boolean().optional(),
});
export const CrmListEntry = z.strictObject({
  id: RecordId,
  listId: RecordId,
  targetKind: CrmTargetKind,
  targetId: RecordId,
  targetTitle: z.string(),
  targetSubtitle: z.string().nullable().optional(),
  stageOptionId: z.string().nullable(),
  attributes: CrmCustomAttributes,
  position: z.number().int().min(0),
  createdBy: z.string(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export const CrmListEntryAdd = z.strictObject({
  listId: RecordId,
  targetKind: CrmTargetKind,
  targetId: RecordId,
  stageOptionId: z.string().min(1).max(64).optional(),
  attributes: CrmCustomAttributes.optional(),
});
export const CrmListEntryUpdate = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  stageOptionId: z.string().min(1).max(64).nullable().optional(),
  attributes: CrmCustomAttributes.optional(),
  position: z.number().int().min(0).optional(),
});
export const CrmListEntryRemove = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
});
export const CrmListEntryList = z.strictObject({
  listId: RecordId,
  filter: CrmFilterGroup.optional(),
  sort: CrmSortSpec.optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).max(5000).optional(),
});
export const CrmListEntryPage = z.strictObject({
  rows: z.array(CrmListEntry),
  nextOffset: z.number().int().min(0).nullable(),
});
export const CrmListViewConfig = z.strictObject({
  filter: CrmFilterGroup.optional(),
  sort: CrmSortSpec.optional(),
  visibleAttributeKeys: z.array(z.string()).max(100).optional(),
  columnOrder: z.array(z.string()).max(100).optional(),
  groupByAttributeKey: z.string().optional(),
});
export const CrmListView = z.strictObject({
  id: RecordId,
  listId: RecordId,
  name: z.string().trim().min(1).max(80),
  scope: z.enum(["personal", "shared"]),
  ownerId: z.string(),
  layout: z.enum(["table", "kanban"]),
  config: CrmListViewConfig,
  version: z.number().int().positive(),
});
export const CrmListViewCreate = z.strictObject({
  listId: RecordId,
  name: z.string().trim().min(1).max(80),
  scope: z.enum(["personal", "shared"]).optional(),
  layout: z.enum(["table", "kanban"]).optional(),
  config: CrmListViewConfig.optional(),
});
export const CrmListViewUpdate = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(80).optional(),
  scope: z.enum(["personal", "shared"]).optional(),
  layout: z.enum(["table", "kanban"]).optional(),
  config: CrmListViewConfig.optional(),
});
export const CrmListViewDelete = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
});
export const CrmListViewList = z.strictObject({
  listId: RecordId,
});
export const CrmListEntryChangedPayload = z.strictObject({
  listId: RecordId,
  listName: z.string(),
  entryId: RecordId,
  targetKind: CrmTargetKind,
  targetId: RecordId,
  change: z.enum(["added", "updated", "removed"]),
  previousStageOptionId: z.string().nullable().optional(),
  stageOptionId: z.string().nullable().optional(),
});

export const CrmSchemaGetInput = z.strictObject({
  includeArchived: z.boolean().optional(),
});
export const CrmSchemaSnapshot = z.strictObject({
  objects: z.array(CrmObject),
  attributes: z.array(CrmAttributeDefinition),
  lists: z.array(CrmList),
});

export const CrmCsvTargetKind = z.enum([
  "company",
  "contact",
  "deal",
  "custom_record",
]);
export const CrmImportCsvInput = z.strictObject({
  targetKind: CrmCsvTargetKind,
  objectId: RecordId.optional(),
  csv: z.string().min(1).max(2_000_000),
  mapping: z.record(z.string(), z.string()),
  duplicatePolicy: z.enum(["skip", "update", "create"]).optional(),
});
export const CrmImportCsvResult = z.strictObject({
  created: z.number().int().min(0),
  updated: z.number().int().min(0),
  skipped: z.number().int().min(0),
  errors: z
    .array(
      z.strictObject({
        row: z.number().int().min(1),
        message: z.string(),
      }),
    )
    .max(100),
});
export const CrmExportCsvInput = z.strictObject({
  targetKind: CrmCsvTargetKind,
  objectId: RecordId.optional(),
  listId: RecordId.optional(),
  filter: CrmFilterGroup.optional(),
  sort: CrmSortSpec.optional(),
  columns: z.array(z.string()).max(60).optional(),
  ids: z.array(RecordId).max(1000).optional(),
});
export const CrmExportCsvResult = z.strictObject({
  filename: z.string(),
  rowCount: z.number().int().min(0),
  csv: z.string(),
});

export const CrmEnrichmentTargetKind = z.enum(["company", "contact"]);
export type CrmEnrichmentTargetKind = z.infer<typeof CrmEnrichmentTargetKind>;
export const CrmEnrichmentAdapterKind = z.enum([
  "auto",
  "domain_html",
  "google_places",
  "csv",
]);
export type CrmEnrichmentAdapterKind = z.infer<typeof CrmEnrichmentAdapterKind>;
export const CrmEnrichmentStatus = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
]);
export const CrmEnrichmentJob = z.strictObject({
  id: RecordId,
  targetKind: CrmEnrichmentTargetKind,
  targetId: RecordId,
  domain: z.string().nullable(),
  adapter: CrmEnrichmentAdapterKind.default("domain_html"),
  query: z.string().nullable().default(null),
  status: CrmEnrichmentStatus,
  attempts: z.number().int().min(0),
  error: z.string().nullable(),
  result: z.record(z.string(), z.json()).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
});
export const CrmEnrichmentRequestInputSchema = z.strictObject({
  targetKind: CrmEnrichmentTargetKind,
  targetId: RecordId,
  domain: CompanyDomain.optional(),
  adapter: CrmEnrichmentAdapterKind.default("auto"),
  query: z.string().trim().min(1).max(200).optional(),
  csvRow: z.record(z.string().max(80), z.string().max(1000)).optional(),
});
export const CrmEnrichmentListInput = z.strictObject({
  targetKind: CrmEnrichmentTargetKind,
  targetId: RecordId,
});
export const CrmEnrichmentApplyInput = z.strictObject({
  jobId: RecordId,
  ok: z.boolean(),
  error: z.string().max(500).optional(),
  output: z
    .strictObject({
      provider: z.string(),
      domain: z.string().optional(),
      websiteUrl: z.string().optional(),
      faviconUrl: z.string().optional(),
      name: z.string().optional(),
      description: z.string().optional(),
      industry: z.string().optional(),
      sizeBand: CompanySizeBand.optional(),
      phone: z.string().max(40).optional(),
      address: PostalAddress.optional(),
      placeId: z.string().max(200).optional(),
      title: z.string().optional(),
      customAttributes: CrmCustomAttributes.optional(),
    })
    .optional(),
});

export const CrmLeadIngestInput = z.strictObject({
  sourceModule: z.literal("capture"),
  externalSubmissionId: z.uuid(),
  formSlug: z.string().trim().min(1).max(64),
  email: z.email().max(320),
  displayName: z.string().trim().max(200).nullable().optional(),
  companyName: z.string().trim().max(200).nullable().optional(),
  companyDomain: CompanyDomain.nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  title: z.string().trim().max(120).nullable().optional(),
  noteText: z.string().max(8000).nullable().optional(),
  untrustedText: z.literal(true).default(true),
  targetListId: RecordId.nullable().optional(),
  createDeal: z.boolean().default(false),
  dealStageKey: PipelineStageKey.nullable().optional(),
  dealValueMinor: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .optional(),
  dealCurrency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable()
    .optional(),
  firstTouch: CaptureUtmTouch.nullable().optional(),
  lastTouch: CaptureUtmTouch.nullable().optional(),
});
export type CrmLeadIngestInput = z.infer<typeof CrmLeadIngestInput>;

export const CrmLeadIngestResult = z.strictObject({
  contactId: RecordId,
  contactCreated: z.boolean(),
  companyId: RecordId.nullable(),
  companyCreated: z.boolean(),
  dealId: RecordId.nullable(),
  listEntryId: RecordId.nullable(),
  alreadyIngested: z.boolean(),
});
export type CrmLeadIngestResult = z.infer<typeof CrmLeadIngestResult>;
