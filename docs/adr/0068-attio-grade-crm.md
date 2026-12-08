# 0068. Attio-grade CRM: zero-DDL custom objects & attributes, lists, cross-module record timeline, CSV I/O, and enrichment port

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0002 (Module isolation), ADR 0004 (Postgres outbox for events), ADR 0023 (Capability ports and adapter plugins), ADR 0043 (Typed automations as configuration), ADR 0047 (CRM pipelines, activities and forecasting), ADR 0065 (Shared UI primitives and scale-to-zero SSE sync)

## Context

ADR 0047 established core-backed companies and contacts (`companies`, `contacts`), CRM-owned deals (`crm_deals`), configurable pipelines, activities, and a permission-filtered timeline. To reach Attio-grade flexibility without breaking multi-tenant upgrade safety, module isolation, or existing plugin contracts (`PLUGIN_API_VERSION = "0.5.0"`), CRM needed workspace-defined custom objects and typed attributes, Attio-style Lists with list-local stages and saved views, CSV import/export, domain enrichment, and a unified cross-module record timeline aggregating signals from Inbox, Calendar, Support, and Documents.

## Options considered

1. **Runtime `ALTER TABLE` / DDL per tenant and direct SQL joins across module tables.** Breaks zero-downtime Drizzle migrations, causes per-tenant schema divergence across upgrades, and violates ADR 0002 module boundaries by coupling CRM to Inbox, Calendar, Support, and Documents tables.
2. **Zero-DDL custom objects + typed JSONB/EAV index (`crm_attribute_values`), isolated `crm_deals.custom_attributes`, host `WebRecordTimelineContribution`, and `crm.enrichment` worker/port (chosen).** Keeps Postgres schema static and upgrade-safe, preserves `AttributeRegistry` namespaced plugin attributes on `crm_deals.attributes`, maintains strict zero module-to-module imports, and moves outbound domain enrichment outside action transactions.

## Decision

Option 2:

1. **Zero-DDL Custom Objects & Typed Custom Attributes:**
   - Added `crm_objects`, `crm_attribute_definitions` (soft-archived via `archivedAt`, never hard-deleted), `crm_custom_records`, and synchronous typed EAV index `crm_attribute_values` (`textVal`, `numVal`, `dateVal`, `boolVal`, `refVal`, `refKind`) supporting 11 attribute types (`text`, `number`, `currency`, `select`, `multi_select`, `date`, `checkbox`, `url`, `email`, `member`, `record_ref`) with server-side `AND`/`OR` filtering and sorting.
   - Builtin objects (`company`, `contact`, `deal`) use fixed deterministic UUIDs synthesized in read actions (`crm.schema.get`, `crm.object.list`) and materialized on write (`crm.attribute.create`), avoiding writes inside read-only transactions.
   - Workspace-defined custom attributes are exposed as `customAttributes` on `CompanyRecord`/`ContactRecord`/`DealRecord` and stored in `crm_company_profiles.attributes`, `crm_contact_profiles.attributes`, and `crm_deals.custom_attributes`, keeping `crm_deals.attributes` exclusively for core `AttributeRegistry` plugin-namespaced attributes.

2. **Attio-Style Lists, Saved List Views & `crm.listEntry.changed`:**
   - Added `crm_lists`, `crm_list_entries`, and `crm_list_views` (`personal` / `shared`, `table` / `kanban`). Creating a list seeds a list-local `stage` select attribute synchronized bidirectionally with `stageOptionId`.
   - Entry additions, stage/attribute updates, and removals publish typed `crm.listEntry.changed` events via the transactional outbox, exposing them as typed automation triggers in `modules/automations`.

3. **Cross-Module Record Timeline (`WebRecordTimelineContribution`):**
   - Added `WebRecordTimelineItem`, `WebRecordTimelineContribution`, `WebModule.recordTimeline`, and `RecordPageProps.timelineContributions` in `@owneverything/core/web` and `@owneverything/host` (`composeModules` validates entries while preserving `readonly WebModule[]`).
   - Four modules contribute isolated timeline feeds for CRM records using their own authorized actions (`inbox.thread.listForRecord` with mailbox ACLs, `calendar.event.listForRecord` with calendar/grant/private ACLs, `support.ticket.list` via resolved `companyId`, and `documents.backlink.list`) with zero module-to-module imports.

4. **CSV Import/Export & SSRF-Safe Enrichment (`crm.enrichment` Port + `crm:enrich` Worker):**
   - Added bounded RFC-4180 CSV import/export (`<= 1000` rows) with intra-CSV/DB deduplication and OWASP formula-injection neutralization on export (`'`).
   - Added `CrmEnrichmentPort` (`crm.enrichment`), `crm_enrichment_jobs` with active-target deduplication (`crm_enrich_jobs_active_uidx`), built-in `safeOutboundFetch` HTML metadata adapter (4s timeout, 128 KiB bounded stream read, `http:`/`https:` URL validation), and leased `crm:enrich` worker loop executing outbound fetches outside DB transactions and persisting via service-only `crm.enrichment.apply`.

5. **Spreadsheet Workspace & Two-Column Record Canvas (`@owneverything/ui`):**
   - Upgraded `modules/crm` with lazy-loaded `@owneverything/ui` `DataTable` (`rowClassName`/`getRowProps` preserving row selection & keyboard shortcuts), `FilterChipBar`, inline `Popover`/`Combobox` cell editing with `useOptimisticMutation`, floating multi-select Bulk Action Bar, Lists Table/Kanban views, and a two-column full-page Record Canvas using a FIFO mutation queue + latest `version` ref while preserving existing Peek Drawer tabs and E2E selectors.

## Consequences

- Workspaces can model arbitrary objects, typed attributes, and workflow lists at runtime without migrations or table locks.
- `crm.schema.get` gives Personal AI and workspace tools a live, permission-gated view of CRM schema while respecting managed-agent read boundaries (`agentInvocable: false`).
- Timeline aggregation scales cleanly as additional modules contribute `recordTimeline` adapters without introducing cross-module dependencies.
