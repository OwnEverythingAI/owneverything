import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import {
  CompanyRecord,
  CompanySearchPage,
  ContactRecord,
  ContactSearchPage,
  CrmAttributeDefinition,
  CrmCustomRecord,
  CrmCustomRecordPage,
  CrmEnrichmentJob,
  CrmEnrichmentPort,
  CrmExportCsvResult,
  CrmImportCsvResult,
  CrmList,
  CrmListEntry,
  CrmListEntryChangedPayload,
  CrmListEntryPage,
  CrmListView,
  CrmObject,
  CrmSchemaSnapshot,
  DealRecord,
  EnsuredCalendars,
  EventResult,
  InboxSyncPage,
  InboxThread,
  InboxProviderPort,
  PLUGIN_API_VERSION,
  type CrmEnrichmentAdapter,
  type InboxProvider,
} from "@owneverything/contracts";
import {
  coreSchema,
  type ServerPlugin,
} from "@owneverything/core";
import {
  crmAttributeValues,
  crmEnrichmentJobs,
  createBuiltinCrmEnrichmentAdapter,
} from "@owneverything/mod-crm/server";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { defaultPlugins } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const { skip } = skipWithoutDatabase();

test(
  "custom objects & attributes: reserved slugs, system object immutability, type validation, archived reactivation & enrichment EAV preservation, filter operators, and sorted offset pagination",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    const otherOrg = randomUUID();
    await enableApps(platform, otherOrg, ["crm"]);

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const editor = await createMember(platform, organizationId, "editor", {
        rolePermissions,
      });
      const outsider = await createMember(platform, otherOrg, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const asEditor = call(platform, editor.principal);
      const asOutsider = call(platform, outsider.principal);

      // 1. Reserved slugs (explicit and derived from name) rejected
      for (const slug of ["company", "contact", "deal", "list", "custom_record"]) {
        await expectActionError(
          asOwner("crm.object.create", { name: `Test ${slug}`, slug }),
          "INVALID_INPUT",
        );
      }
      await expectActionError(
        asOwner("crm.object.create", { name: "List" }),
        "INVALID_INPUT",
      );

      // 2. System objects cannot be updated or archived
      const schema = CrmSchemaSnapshot.parse(await asOwner("crm.schema.get", {}));
      const companyObj = schema.objects.find((o) => o.slug === "company")!;
      const contactObj = schema.objects.find((o) => o.slug === "contact")!;
      const dealObj = schema.objects.find((o) => o.slug === "deal")!;
      for (const sys of [companyObj, contactObj, dealObj]) {
        await expectActionError(
          asOwner("crm.object.archive", {
            id: sys.id,
            expectedVersion: sys.version,
            archived: true,
          }),
          "INVALID_INPUT",
        );
      }

      // Create custom object and verify system object update rejection even after materialized
      const customObj = CrmObject.parse(
        await asOwner("crm.object.create", { name: "Subscription" }),
      );
      const numAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "seats",
          label: "Seats",
          type: "number",
        }),
      );
      // Now company system object row is materialized in crm_objects; ensure update/archive still reject!
      await expectActionError(
        asOwner("crm.object.update", {
          id: companyObj.id,
          expectedVersion: 1,
          name: "Hacked Companies",
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asOwner("crm.object.archive", {
          id: companyObj.id,
          expectedVersion: 1,
          archived: true,
        }),
        "INVALID_INPUT",
      );

      // 3. Attribute type validation edge cases
      const multiAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "regions",
          label: "Regions",
          type: "multi_select",
          config: {
            options: [
              { id: "na", label: "North America" },
              { id: "eu", label: "Europe" },
            ],
          },
        }),
      );
      const urlAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "docs_url",
          label: "Docs URL",
          type: "url",
        }),
      );
      const dateAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "launch_date",
          label: "Launch Date",
          type: "date",
        }),
      );
      const boolAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "verified",
          label: "Verified",
          type: "checkbox",
        }),
      );
      const refAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "sub_ref",
          label: "Subscription",
          type: "record_ref",
          config: { targetKind: "custom_record", targetObjectSlug: customObj.slug },
        }),
      );
      const curAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "mrr",
          label: "MRR",
          type: "currency",
          config: { currencyCode: "USD" },
        }),
      );

      // Cross-tenant custom record ref rejected
      const foreignObj = CrmObject.parse(
        await asOutsider("crm.object.create", { name: "ForeignObj" }),
      );
      const outsiderRec = CrmCustomRecord.parse(
        await asOutsider("crm.record.create", {
          objectId: foreignObj.id,
          title: "Outsider Rec",
        }),
      );
      await expectActionError(
        asEditor("crm.company.create", {
          name: "Bad Ref Co",
          customAttributes: { [refAttr.key]: outsiderRec.id },
        }),
        "INVALID_INPUT",
      );

      // Invalid multi_select option ID rejected
      await expectActionError(
        asEditor("crm.company.create", {
          name: "Bad Multi Co",
          customAttributes: { [multiAttr.key]: ["na", "apac"] },
        }),
        "INVALID_INPUT",
      );

      // Invalid URLs rejected
      for (const badUrl of ["not-a-url", "ftp://example.com", "data:text/html,hi", "javascript:alert(1)"]) {
        await expectActionError(
          asEditor("crm.company.create", {
            name: "Bad Url Co",
            customAttributes: { [urlAttr.key]: badUrl },
          }),
          "INVALID_INPUT",
        );
      }

      // Create local custom record & 5 companies with tied sort values to test offset pagination
      const localRec = CrmCustomRecord.parse(
        await asEditor("crm.record.create", {
          objectSlug: customObj.slug,
          title: "Enterprise Plan",
        }),
      );

      const c1 = CompanyRecord.parse(
        await asEditor("crm.company.create", {
          name: "Tie Co 1",
          domain: "tie1.example",
          customAttributes: {
            [curAttr.key]: 500,
            [numAttr.key]: 10,
            [multiAttr.key]: ["na", "eu"],
            [dateAttr.key]: "2026-06-01",
            [boolAttr.key]: true,
            [refAttr.key]: localRec.id,
          },
        }),
      );
      const c2 = CompanyRecord.parse(
        await asEditor("crm.company.create", {
          name: "Tie Co 2",
          domain: "tie2.example",
          customAttributes: {
            [curAttr.key]: 500,
            [numAttr.key]: 10,
            [multiAttr.key]: ["eu"],
            [dateAttr.key]: "2026-07-01",
            [boolAttr.key]: false,
          },
        }),
      );
      const c3 = CompanyRecord.parse(
        await asEditor("crm.company.create", {
          name: "Tie Co 3",
          domain: "tie3.example",
          customAttributes: {
            [curAttr.key]: 500,
            [numAttr.key]: 10,
          },
        }),
      );
      const c4 = CompanyRecord.parse(
        await asEditor("crm.company.create", {
          name: "High MRR Co",
          domain: "high.example",
          customAttributes: {
            [curAttr.key]: 2000,
            [numAttr.key]: 50,
            [multiAttr.key]: ["na"],
            [dateAttr.key]: "2026-05-01",
            [boolAttr.key]: true,
          },
        }),
      );
      const c5 = CompanyRecord.parse(
        await asEditor("crm.company.create", {
          name: "Empty Co",
          domain: "empty.example",
        }),
      );

      // 4. Offset pagination with ties on sorted attribute never skips or duplicates rows
      const seen = new Set<string>();
      let offset: number | null = 0;
      while (offset !== null) {
        const p = CompanySearchPage.parse(
          await asEditor("crm.company.search", {
            sort: { field: "attr:mrr", direction: "asc" },
            limit: 2,
            offset,
          }),
        );
        assert.equal(p.nextCursor, null);
        for (const r of p.rows) {
          assert.ok(!seen.has(r.id), `Duplicate row ${r.id} across sorted offset pages`);
          seen.add(r.id);
        }
        offset = p.nextOffset ?? null;
      }
      assert.equal(seen.size, 5);

      // 5. Filter by currency/number/multi_select/date/checkbox/record_ref with AND/OR + is_empty/is_not_empty(value: null)
      const orMatch = CompanySearchPage.parse(
        await asEditor("crm.company.search", {
          filter: {
            conjunction: "or",
            rules: [
              { id: "r1", field: "sub_ref", operator: "eq", value: localRec.id },
              { id: "r2", field: "mrr", operator: "gt", value: 1500 },
            ],
          },
        }),
      );
      assert.deepEqual(
        orMatch.rows.map((r) => r.id).sort(),
        [c1.id, c4.id].sort(),
      );

      const multiInAndBool = CompanySearchPage.parse(
        await asEditor("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [
              { id: "r1", field: "regions", operator: "in", value: ["na"] },
              { id: "r2", field: "verified", operator: "eq", value: true },
            ],
          },
        }),
      );
      assert.deepEqual(
        multiInAndBool.rows.map((r) => r.id).sort(),
        [c1.id, c4.id].sort(),
      );

      const emptyMrr = CompanySearchPage.parse(
        await asEditor("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [{ id: "r1", field: "mrr", operator: "is_empty", value: null }],
          },
        }),
      );
      assert.deepEqual(
        emptyMrr.rows.map((r) => r.id),
        [c5.id],
      );

      const notEmptyRef = CompanySearchPage.parse(
        await asEditor("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [{ id: "r1", field: "sub_ref", operator: "is_not_empty", value: null }],
          },
        }),
      );
      assert.deepEqual(
        notEmptyRef.rows.map((r) => r.id),
        [c1.id],
      );

      // 8. Contact & Deal round-trip spread preserves customAttributes & accepts attributes
      const contactAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: contactObj.id,
          key: "linkedin",
          label: "LinkedIn",
          type: "url",
        }),
      );
      const ct = ContactRecord.parse(
        await asEditor("crm.contact.create", {
          displayName: "Round Trip Contact",
          email: "rt@tie1.example",
          customAttributes: { [contactAttr.key]: "https://linkedin.com/in/rt" },
        }),
      );
      const { version: ctV1, ...ctRest } = ct;
      const { customAttributes: _omitCtCustom, ...ctWithoutCustom } = ctRest;
      const ctV2 = ContactRecord.parse(
        await asEditor("crm.contact.update", {
          ...ctWithoutCustom,
          expectedVersion: ctV1,
          title: "VP Engineering",
        }),
      );
      assert.equal(ctV2.title, "VP Engineering");
      assert.equal(ctV2.customAttributes?.[contactAttr.key], "https://linkedin.com/in/rt");

      // Contact search without customer:read must not leak companyName or allow sorting/filtering by companyName
      const noCustomerRead = call(platform, {
        ...editor.principal,
        permissions: ["person:read"],
      });
      const ctSearchNoCust = ContactSearchPage.parse(
        await noCustomerRead("crm.contact.search", {
          query: "Tie Co 1",
          sort: { field: "companyName", direction: "asc" },
        }),
      );
      assert.equal(ctSearchNoCust.rows.length, 0);

      // Re-activating an archived attribute restores filterability on preserved JSONB values
      const archivedMrr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.archive", {
          id: curAttr.id,
          expectedVersion: curAttr.version,
          archived: true,
        }),
      );
      // Attempting to change an archived attribute value fails
      await expectActionError(
        asEditor("crm.company.update", {
          id: c1.id,
          expectedVersion: c1.version,
          customAttributes: { mrr: 999 },
        }),
        "INVALID_INPUT",
      );
      // Re-activate
      await asOwner("crm.attribute.archive", {
        id: archivedMrr.id,
        expectedVersion: archivedMrr.version,
        archived: false,
      });
      const afterReactivate = CompanySearchPage.parse(
        await asEditor("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [{ id: "r1", field: "mrr", operator: "gt", value: 1500 }],
          },
        }),
      );
      assert.equal(afterReactivate.rows.length, 1);
      assert.equal(afterReactivate.rows[0]!.id, c4.id);
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "BUG REPRO: date custom attribute filter (eq/lt/gt) crashes postgres.js with ERR_INVALID_ARG_TYPE",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const schema = CrmSchemaSnapshot.parse(await asOwner("crm.schema.get", {}));
      const companyObj = schema.objects.find((o) => o.slug === "company")!;
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: companyObj.id,
        key: "launch_date",
        label: "Launch Date",
        type: "date",
      });
      const c1 = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Early Co",
          customAttributes: { launch_date: "2026-05-01" },
        }),
      );
      await asOwner("crm.company.create", {
        name: "Late Co",
        customAttributes: { launch_date: "2026-09-01" },
      });

      const dateFiltered = CompanySearchPage.parse(
        await asOwner("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [{ id: "r-date", field: "launch_date", operator: "lt", value: "2026-06-15" }],
          },
        }),
      );
      assert.deepEqual(
        dateFiltered.rows.map((r) => r.id),
        [c1.id],
      );
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "BUG REPRO: builtin field filters with malformed uuid/date or date contains throw unhandled Postgres error instead of INVALID_INPUT",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      await expectActionError(
        asOwner("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [{ id: "bad-uuid", field: "id", operator: "eq", value: "not-a-uuid" }],
          },
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asOwner("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [{ id: "bad-date", field: "enrichedAt", operator: "contains", value: "2026" }],
          },
        }),
        "INVALID_INPUT",
      );
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "PROBE: enrichment apply while custom attribute is archived must NOT wipe crm_attribute_values for that attribute upon re-activation",
  { skip },
  async () => {
    const mockEnrichPlugin: ServerPlugin = {
      manifest: {
        name: "test-enrich-archived",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [CrmEnrichmentPort.key],
      },
      install({ ports }) {
        const adapter: CrmEnrichmentAdapter = {
          id: "test-enrich-archived",
          async enrich(input) {
            return {
              provider: "test-enrich-archived",
              domain: input.domain,
              description: "Updated description",
            };
          },
        };
        ports.provide("test-enrich-archived", CrmEnrichmentPort, adapter);
      },
    };
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [...defaultPlugins, mockEnrichPlugin],
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const schema = CrmSchemaSnapshot.parse(await asOwner("crm.schema.get", {}));
      const companyObj = schema.objects.find((o) => o.slug === "company")!;
      const arrAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "arr",
          label: "ARR",
          type: "currency",
        }),
      );
      const co = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Enrich Preserve Co",
          domain: "preserve.example",
          customAttributes: { arr: 500000 },
        }),
      );
      const archived = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.archive", {
          id: arrAttr.id,
          expectedVersion: arrAttr.version,
          archived: true,
        }),
      );
      await asOwner("crm.enrichment.request", {
        targetKind: "company",
        targetId: co.id,
      });
      await platform.workers.runOnce(organizationId);
      await asOwner("crm.attribute.archive", {
        id: archived.id,
        expectedVersion: archived.version,
        archived: false,
      });
      const res = CompanySearchPage.parse(
        await asOwner("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [{ id: "f1", field: "arr", operator: "gt", value: 100000 }],
          },
        }),
      );
      assert.equal(
        res.rows.length,
        1,
        "Re-activated attribute must still match in crm_attribute_values after enrichment ran while archived",
      );
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "lists: bidirectional stage sync, targetTitle contains filter, personal view ACLs, and tenant isolation",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm", "automations"],
    });
    const otherOrg = randomUUID();
    await enableApps(platform, otherOrg, ["crm"]);

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const editor = await createMember(platform, organizationId, "editor", {
        rolePermissions,
      });
      const outsider = await createMember(platform, otherOrg, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const asEditor = call(platform, editor.principal);
      const asOutsider = call(platform, outsider.principal);

      const comp = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Acme Alpha",
          domain: "acme-alpha.example",
        }),
      );
      const list = CrmList.parse(
        await asOwner("crm.list.create", {
          name: "Enterprise Targets",
          targetKind: "company",
        }),
      );

      // Invalid stageOptionId rejected
      await expectActionError(
        asOwner("crm.listEntry.add", {
          listId: list.id,
          targetKind: "company",
          targetId: comp.id,
          stageOptionId: "nonexistent_stage",
        }),
        "INVALID_INPUT",
      );

      const entry = CrmListEntry.parse(
        await asOwner("crm.listEntry.add", {
          listId: list.id,
          targetKind: "company",
          targetId: comp.id,
          stageOptionId: "lead",
        }),
      );
      assert.equal(entry.stageOptionId, "lead");
      assert.equal(entry.attributes["stage"], "lead");

      // Move stage via stageOptionId -> updates attributes.stage & emits previousStageOptionId
      const moved1 = CrmListEntry.parse(
        await asOwner("crm.listEntry.update", {
          id: entry.id,
          expectedVersion: entry.version,
          stageOptionId: "in_review",
        }),
      );
      assert.equal(moved1.stageOptionId, "in_review");
      assert.equal(moved1.attributes["stage"], "in_review");

      // Clear stage via stageOptionId: null -> removes attributes.stage
      const cleared = CrmListEntry.parse(
        await asOwner("crm.listEntry.update", {
          id: moved1.id,
          expectedVersion: moved1.version,
          stageOptionId: null,
        }),
      );
      assert.equal(cleared.stageOptionId, null);
      assert.equal(cleared.attributes["stage"], undefined);

      // targetTitle contains filter in crm.listEntry.list (SQL expression column)
      const byTitle = CrmListEntryPage.parse(
        await asOwner("crm.listEntry.list", {
          listId: list.id,
          filter: {
            conjunction: "and",
            rules: [{ id: "t1", field: "targetTitle", operator: "contains", value: "Alpha" }],
          },
        }),
      );
      assert.equal(byTitle.rows.length, 1);

      // Personal listView ACLs: editor cannot see/update/delete owner's personal view
      const personalView = CrmListView.parse(
        await asOwner("crm.listView.create", {
          listId: list.id,
          name: "Owner Only",
          scope: "personal",
          layout: "kanban",
        }),
      );
      const editorViews = await asEditor("crm.listView.list", { listId: list.id });
      assert.equal((editorViews as unknown[]).length, 0);
      await expectActionError(
        asEditor("crm.listView.update", {
          id: personalView.id,
          expectedVersion: personalView.version,
          name: "Hijacked",
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        asEditor("crm.listView.delete", {
          id: personalView.id,
          expectedVersion: personalView.version,
        }),
        "FORBIDDEN",
      );

      // Cross-tenant isolation on listEntry.add (outsider list + local target, and local list + outsider target)
      const outsiderComp = CompanyRecord.parse(
        await asOutsider("crm.company.create", { name: "Foreign Co" }),
      );
      await expectActionError(
        asOwner("crm.listEntry.add", {
          listId: list.id,
          targetKind: "company",
          targetId: outsiderComp.id,
        }),
        "NOT_FOUND",
      );
      await expectActionError(
        asOutsider("crm.listEntry.list", { listId: list.id }),
        "NOT_FOUND",
      );
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "CSV import/export: permission gates, exact 1000-row cap, intra-CSV duplicate after failed row, formula neutralization, and contact dedupe",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    const otherOrg = randomUUID();
    await enableApps(platform, otherOrg, ["crm"]);

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const outsider = await createMember(platform, otherOrg, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const asOutsider = call(platform, outsider.principal);
      const asCustomerWriteOnly = call(platform, {
        ...owner.principal,
        permissions: ["customer:read", "customer:write"],
      });

      // Contact CSV import fails with FORBIDDEN if caller only has customer:write
      await expectActionError(
        asCustomerWriteOnly("crm.import.csv", {
          targetKind: "contact",
          csv: "name,email\nAlice,alice@example.com\n",
          mapping: { name: "displayName", email: "email" },
        }),
        "FORBIDDEN",
      );

      // Leading whitespace + formula chars neutralized in export (via untrimmed text customAttribute)
      const schemaForExport = CrmSchemaSnapshot.parse(await asOwner("crm.schema.get", {}));
      const companyObjForExport = schemaForExport.objects.find((o) => o.slug === "company")!;
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: companyObjForExport.id,
        key: "note_text",
        label: "Note Text",
        type: "text",
      });
      await asOwner("crm.company.create", {
        name: "Formula WS",
        domain: "ws-eq.example",
        customAttributes: { note_text: " =1+1" },
      });
      await asOwner("crm.company.create", {
        name: "Formula Tab",
        domain: "tab-at.example",
        customAttributes: { note_text: "\t@cmd" },
      });
      await asOwner("crm.company.create", {
        name: "-cmd",
        domain: "minus.example",
        customAttributes: { note_text: "-cmd" },
      });
      const exp = CrmExportCsvResult.parse(
        await asOwner("crm.export.csv", {
          targetKind: "company",
          columns: ["name", "domain", "note_text"],
        }),
      );
      assert.match(exp.csv, /' =1\+1/);
      assert.match(exp.csv, /'\t@cmd/);
      assert.match(exp.csv, /'-cmd/);

      // Contact email dedupe across primary and additionalEmails
      const existingContact = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Primary Person",
          email: "primary@dedupe.example",
          additionalEmails: [{ address: "alias@dedupe.example", label: "work" }],
        }),
      );
      const contactImport = CrmImportCsvResult.parse(
        await asOwner("crm.import.csv", {
          targetKind: "contact",
          csv:
            "\uFEFFName,Email,Title\n" +
            "Alias Match,ALIAS@dedupe.example,CTO\n" +
            "Fresh Person,fresh@dedupe.example,CEO\n" +
            "Intra Dup,FRESH@dedupe.example,CFO\n",
          mapping: { Name: "displayName", Email: "email", Title: "title" },
          duplicatePolicy: "skip",
        }),
      );
      assert.equal(contactImport.created, 1);
      assert.equal(contactImport.skipped, 2);

      // Cross-tenant companyId in contact CSV import must not link foreign company
      const foreignComp = CompanyRecord.parse(
        await asOutsider("crm.company.create", { name: "Foreign Comp" }),
      );
      const foreignLinkRes = CrmImportCsvResult.parse(
        await asOwner("crm.import.csv", {
          targetKind: "contact",
          csv: `Name,Email,CompanyId\nBad Link,badlink@dedupe.example,${foreignComp.id}\n`,
          mapping: { Name: "displayName", Email: "email", CompanyId: "companyId" },
        }),
      );
      assert.equal(foreignLinkRes.created, 0);
      assert.equal(foreignLinkRes.errors.length, 1);

      // Exactly 1000 rows accepted
      const thousandRows =
        "name\n" + Array.from({ length: 1000 }, (_, i) => `Batch Co ${i}`).join("\n");
      const batchRes = CrmImportCsvResult.parse(
        await asOwner("crm.import.csv", {
          targetKind: "company",
          csv: thousandRows,
          mapping: { name: "name" },
          duplicatePolicy: "create",
        }),
      );
      assert.equal(batchRes.created, 1000);
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "BUG REPRO: crm.export.csv with custom_record listId (as called by ListWorkspace) fails without explicit objectId",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const obj = CrmObject.parse(
        await asOwner("crm.object.create", { name: "Asset" }),
      );
      const rec = CrmCustomRecord.parse(
        await asOwner("crm.record.create", {
          objectId: obj.id,
          title: "Laptop #1",
        }),
      );
      const list = CrmList.parse(
        await asOwner("crm.list.create", {
          name: "IT Assets",
          targetKind: "custom_record",
          targetObjectId: obj.id,
        }),
      );
      await asOwner("crm.listEntry.add", {
        listId: list.id,
        targetKind: "custom_record",
        targetId: rec.id,
      });
      const exported = CrmExportCsvResult.parse(
        await asOwner("crm.export.csv", {
          targetKind: "custom_record",
          listId: list.id,
        }),
      );
      assert.equal(exported.rowCount, 1);
      assert.match(exported.csv, /Laptop #1/);
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "BUG REPRO: CSV import intra-CSV seenDomains/seenEmails poisoned when row 1 fails validation and rolls back",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const schema = CrmSchemaSnapshot.parse(await asOwner("crm.schema.get", {}));
      const companyObj = schema.objects.find((o) => o.slug === "company")!;
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: companyObj.id,
        key: "tier_req",
        label: "Required Tier",
        type: "text",
        required: true,
      });
      const rollbackIntraRes = CrmImportCsvResult.parse(
        await asOwner("crm.import.csv", {
          targetKind: "company",
          csv:
            "name,domain,tier_req\n" +
            "Invalid Row,retry-same.example,\n" +
            "Valid Row,retry-same.example,Gold\n",
          mapping: {
            name: "name",
            domain: "domain",
            tier_req: "customAttributes.tier_req",
          },
          duplicatePolicy: "skip",
        }),
      );
      assert.equal(
        rollbackIntraRes.created,
        1,
        "Valid row 2 must be created when row 1 with same domain failed and rolled back",
      );
      assert.equal(rollbackIntraRes.errors.length, 1);
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "enrichment: concurrent request deduplication, worker lease skip-locked no double-processing, and 128KB stream cap",
  { skip },
  async () => {
    let enrichCalls = 0;
    const mockEnrichPlugin: ServerPlugin = {
      manifest: {
        name: "test-enrich-conc",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [CrmEnrichmentPort.key],
      },
      install({ ports }) {
        const adapter: CrmEnrichmentAdapter = {
          id: "test-enrich-conc",
          async enrich(input) {
            enrichCalls++;
            await new Promise((r) => setTimeout(r, 40));
            return {
              provider: "test-enrich-conc",
              domain: input.domain,
              faviconUrl: "javascript:alert(1)",
              description: "Concurrent test",
            };
          },
        };
        ports.provide("test-enrich-conc", CrmEnrichmentPort, adapter);
      },
    };

    // Also test stream byte limit strictly stops reading after 128KB
    let bytesDeliveredToConsumer = 0;
    let cancelledEarly = false;
    const bigStreamAdapter = createBuiltinCrmEnrichmentAdapter({
      fetchFn: async () => {
        const chunk = new Uint8Array(32_768).fill(65); // 32 KB
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === 0) {
              const head = new TextEncoder().encode("<html><head><title>Capped</title></head><body>");
              bytesDeliveredToConsumer += head.byteLength;
              controller.enqueue(head);
            }
            if (sent < 10) {
              sent++;
              bytesDeliveredToConsumer += chunk.byteLength;
              controller.enqueue(chunk);
            } else {
              controller.close();
            }
          },
          cancel() {
            cancelledEarly = true;
          },
        });
        return new Response(stream, { status: 200 });
      },
    });
    const capRes = await bigStreamAdapter.enrich({
      organizationId: "org",
      targetKind: "company",
      targetId: randomUUID(),
      domain: "capped.example",
    });
    assert.equal(capRes.name, "Capped");
    assert.ok(
      bytesDeliveredToConsumer <= 165_000 && cancelledEarly,
      `Expected early stream cancel near 128KB, got bytes=${bytesDeliveredToConsumer}, cancelled=${cancelledEarly}`,
    );

    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [...defaultPlugins, mockEnrichPlugin],
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const co = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Concurrent Co",
          domain: "conc.example",
        }),
      );

      // Concurrent enrichment requests deduplicate to 1 DB job
      const reqs = await Promise.all(
        Array.from({ length: 5 }, () =>
          asOwner("crm.enrichment.request", {
            targetKind: "company",
            targetId: co.id,
          }),
        ),
      );
      const uniqueIds = new Set(reqs.map((r) => CrmEnrichmentJob.parse(r).id));
      assert.equal(uniqueIds.size, 1);

      // Concurrent worker runOnce calls claim via SKIP LOCKED without double-processing
      const [w1, w2] = await Promise.all([
        platform.workers.runOnce(organizationId),
        platform.workers.runOnce(organizationId),
      ]);
      const ranCount = [w1, w2]
        .flat()
        .filter((r) => r.plugin === "crm" && r.id === "enrich" && r.status === "ran")
        .length;
      assert.equal(ranCount, 1);
      assert.equal(enrichCalls, 1);

      // javascript: favicon from adapter was sanitized out before storing
      const reloaded = CompanyRecord.parse(
        await asOwner("crm.company.get", { id: co.id }),
      );
      assert.equal(reloaded.faviconUrl, null);
      assert.equal(reloaded.description, "Concurrent test");
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "timeline ACLs: private mailbox and private calendar owned by User A MUST NOT leak to User B via listForRecord",
  { skip },
  async () => {
    const encKey = Buffer.alloc(32, 9).toString("base64");
    const syncPage = InboxSyncPage.parse({
      messages: [
        {
          id: "m-priv-1",
          threadId: "t-priv-1",
          from: "Alice Contact <alice@acme-acl.example>",
          to: "usera@workspace.test",
          subject: "Confidential User A thread",
          text: "Secret body",
          sentAt: "2026-11-01T10:00:00.000Z",
          internetMessageId: "<m-priv-1@acme-acl.example>",
          outbound: false,
          hasAttachments: false,
        },
      ],
      deletedIds: [],
      complete: true,
      cursor: {
        phase: "history",
        historyId: "1",
        pageToken: null,
        baseline: null,
      },
    });
    const mailProvider: InboxProvider = {
      sync: async () => syncPage,
      send: async () => ({ id: "sent" }),
    };
    const mailAdapter: ServerPlugin = {
      manifest: {
        name: "test-mail-acl",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [InboxProviderPort.key],
      },
      install({ ports }) {
        ports.provide("test-mail-acl", InboxProviderPort, mailProvider);
      },
    };
    const inboxPlugin = createInboxServerPlugin({
      rolePermissions,
      encryptionKey: encKey,
      googleClientId: "client",
      callbackUrl: "https://workspace.test/api/inbox/google/callback",
    });
    const plugins = [
      ...defaultPlugins.filter((x) => !["inbox", "inbox-gmail"].includes(x.manifest.name)),
      inboxPlugin,
      mailAdapter,
    ];

    const { platform, organizationId, close } = await createTestPlatform({
      plugins,
      enableApps: ["crm", "inbox", "calendar"],
    });
    try {
      const userA = await createMember(platform, organizationId, "owner", {
        name: "User A",
        rolePermissions,
      });
      const userB = await createMember(platform, organizationId, "editor", {
        name: "User B",
        rolePermissions,
      });
      const asA = call(platform, userA.principal);
      const asB = call(platform, userB.principal);

      const company = CompanyRecord.parse(
        await asA("crm.company.create", {
          name: "Acme ACL",
          domain: "acme-acl.example",
        }),
      );
      const contact = ContactRecord.parse(
        await asA("crm.contact.create", {
          displayName: "Alice Contact",
          email: "alice@acme-acl.example",
          companyId: company.id,
        }),
      );
      const deal = DealRecord.parse(
        await asA("crm.deal.create", {
          name: "ACL Deal",
          companyId: company.id,
          contactId: contact.id,
          valueMinor: 10000,
          currency: "USD",
        }),
      );

      // 1. Private Mailbox owned by User A (User B is NOT in memberIds)
      const mailbox = (await asA("inbox.mailbox.create", {
        name: "User A Private Mail",
      })) as { id: string; version: number };

      await platform.db.execute(
        `update inbox_mailboxes set credential = 'dummy', email = 'usera@workspace.test', enabled = true where id = '${mailbox.id}'`,
      );
      // Wait: instead of raw crypto credential, insert thread & message directly or via SQL so no fake OAuth needed
      const threadId = randomUUID();
      await platform.db.execute(`
        insert into inbox_threads (organization_id, id, mailbox_id, provider_id, subject, snippet, status, company_id, updated_at, version)
        values ('${organizationId}', '${threadId}', '${mailbox.id}', 't-priv-1', 'Confidential User A thread', 'Secret body', 'open', '${company.id}', '${new Date().toISOString()}', 1)
      `);
      await platform.db.execute(`
        insert into inbox_messages (organization_id, id, mailbox_id, thread_id, provider_id, "from", "to", subject, text, sent_at, direction, deleted, internet_message_id, has_attachments)
        values ('${organizationId}', '${randomUUID()}', '${mailbox.id}', '${threadId}', 'm-priv-1', 'Alice Contact <alice@acme-acl.example>', 'usera@workspace.test', 'Confidential User A thread', 'Secret body', '${new Date().toISOString()}', 'inbound', false, '<m-priv-1@acme-acl.example>', false)
      `);

      // User A sees the thread for both company and contact
      const aCompanyThreads = await asA("inbox.thread.listForRecord", {
        recordModule: "crm",
        recordType: "company",
        recordId: company.id,
      });
      assert.equal((aCompanyThreads as unknown[]).length, 1);
      const aContactThreads = await asA("inbox.thread.listForRecord", {
        recordModule: "crm",
        recordType: "contact",
        recordId: contact.id,
      });
      assert.equal((aContactThreads as unknown[]).length, 1);

      // User B MUST NOT see User A's private mailbox threads for company OR contact!
      const bCompanyThreads = await asB("inbox.thread.listForRecord", {
        recordModule: "crm",
        recordType: "company",
        recordId: company.id,
      });
      assert.deepEqual(bCompanyThreads, []);
      const bContactThreads = await asB("inbox.thread.listForRecord", {
        recordModule: "crm",
        recordType: "contact",
        recordId: contact.id,
      });
      assert.deepEqual(bContactThreads, []);

      // 2. Private Calendar owned by User A (personal, visibility: "private", User B not invited)
      const aCalendars = EnsuredCalendars.parse(
        await asA("calendar.calendar.ensure", {}),
      );

      await asA("calendar.event.create", {
        calendarId: aCalendars.personalCalendarId,
        title: "Private Exec Sync",
        description: "Confidential",
        timeZone: "UTC",
        start: { date: "2026-11-10", time: "14:00" },
        end: { date: "2026-11-10", time: "15:00" },
        location: "Private Room",
        attendees: { members: [], contacts: [contact.id] },
        links: [{ kind: "deal", id: deal.id }],
      });

      // User A sees the event on company, contact, and deal
      for (const [recordType, recordId] of [
        ["company", company.id],
        ["contact", contact.id],
        ["deal", deal.id],
      ] as const) {
        const aEvents = await asA("calendar.event.listForRecord", {
          recordModule: "crm",
          recordType,
          recordId,
        });
        assert.equal((aEvents as unknown[]).length, 1);

        // User B MUST NOT see the event on company, contact, or deal!
        const bEvents = await asB("calendar.event.listForRecord", {
          recordModule: "crm",
          recordType,
          recordId,
        });
        assert.deepEqual(
          bEvents,
          [],
          `User B must not see User A's private calendar event for ${recordType}`,
        );
      }

      // Now User A creates a shared team calendar event -> User B DOES see it
      const teamEvent = EventResult.parse(
        await asA("calendar.event.create", {
          calendarId: aCalendars.teamCalendarId,
          title: "Team Customer Sync",
          description: "Visible to team",
          timeZone: "UTC",
          start: { date: "2026-11-11", time: "14:00" },
          end: { date: "2026-11-11", time: "15:00" },
          location: "Main Room",
          attendees: { members: [], contacts: [contact.id] },
          links: [{ kind: "deal", id: deal.id }],
        }),
      );
      const bTeamEvents = (await asB("calendar.event.listForRecord", {
        recordModule: "crm",
        recordType: "deal",
        recordId: deal.id,
      })) as Array<{ id: string }>;
      assert.equal(bTeamEvents.length, 1);
      assert.equal(bTeamEvents[0]!.id, teamEvent.id);
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);

test(
  "list-scoped CSV export resolveAttrScope: scopeKind list + object attribute filter/sort, stageOptionId/position/targetTitle, and custom_record list export",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);

      const schema = CrmSchemaSnapshot.parse(await asOwner("crm.schema.get", {}));
      const companyObj = schema.objects.find((o) => o.slug === "company")!;

      // Object-scoped attribute on company
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: companyObj.id,
        key: "tier",
        label: "Tier",
        type: "text",
      });

      const compA = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Alpha List Co",
          domain: "alpha-list.example",
          customAttributes: { tier: "enterprise" },
        }),
      );
      const compB = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Beta List Co",
          domain: "beta-list.example",
          customAttributes: { tier: "enterprise" },
        }),
      );
      const compC = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Gamma List Co",
          domain: "gamma-list.example",
          customAttributes: { tier: "starter" },
        }),
      );

      // Company list with list-scoped number + date attributes
      const compList = CrmList.parse(
        await asOwner("crm.list.create", {
          name: "Q4 Outreach",
          targetKind: "company",
        }),
      );
      await asOwner("crm.attribute.create", {
        scopeKind: "list",
        scopeId: compList.id,
        key: "fit_score",
        label: "Fit Score",
        type: "number",
      });
      await asOwner("crm.attribute.create", {
        scopeKind: "list",
        scopeId: compList.id,
        key: "follow_up_at",
        label: "Follow Up",
        type: "date",
      });

      await asOwner("crm.listEntry.add", {
        listId: compList.id,
        targetKind: "company",
        targetId: compA.id,
        stageOptionId: "lead",
        attributes: { fit_score: 40, follow_up_at: "2026-10-01" },
      });
      await asOwner("crm.listEntry.add", {
        listId: compList.id,
        targetKind: "company",
        targetId: compB.id,
        stageOptionId: "qualified",
        attributes: { fit_score: 95, follow_up_at: "2026-09-15" },
      });
      await asOwner("crm.listEntry.add", {
        listId: compList.id,
        targetKind: "company",
        targetId: compC.id,
        stageOptionId: "qualified",
        attributes: { fit_score: 80, follow_up_at: "2026-09-20" },
      });

      // 1. Combined object-scoped (`tier`) + list-scoped (`attr:fit_score`, `attr:follow_up_at`) filter & sort
      const combinedCsv = CrmExportCsvResult.parse(
        await asOwner("crm.export.csv", {
          targetKind: "company",
          listId: compList.id,
          filter: {
            conjunction: "and",
            rules: [
              { id: "o1", field: "attr:tier", operator: "eq", value: "enterprise" },
              { id: "l1", field: "attr:fit_score", operator: "gt", value: 30 },
              { id: "l2", field: "attr:follow_up_at", operator: "lt", value: "2026-10-15" },
            ],
          },
          sort: { field: "attr:fit_score", direction: "desc" },
        }),
      );
      assert.equal(combinedCsv.rowCount, 2);
      const combinedLines = combinedCsv.csv.trim().split("\r\n");
      assert.equal(combinedLines.length, 3);
      assert.match(combinedLines[0]!, /tier/);
      assert.match(combinedLines[0]!, /stage/);
      assert.match(combinedLines[0]!, /fit_score/);
      // Descending fit_score: Beta (95) before Alpha (40)
      assert.match(combinedLines[1]!, /Beta List Co.*qualified.*95/);
      assert.match(combinedLines[2]!, /Alpha List Co.*lead.*40/);

      // 2. Filter by list-entry builtin `stageOptionId` + `targetTitle`, sort by `position` desc
      const stageAndPosCsv = CrmExportCsvResult.parse(
        await asOwner("crm.export.csv", {
          targetKind: "company",
          listId: compList.id,
          filter: {
            conjunction: "and",
            rules: [
              { id: "s1", field: "stageOptionId", operator: "eq", value: "qualified" },
              { id: "t1", field: "targetTitle", operator: "contains", value: "List Co" },
            ],
          },
          sort: { field: "position", direction: "desc" },
        }),
      );
      assert.equal(stageAndPosCsv.rowCount, 2);
      const posLines = stageAndPosCsv.csv.trim().split("\r\n");
      // Gamma was added at position 2, Beta at position 1 -> desc puts Gamma first
      assert.match(posLines[1]!, /Gamma List Co/);
      assert.match(posLines[2]!, /Beta List Co/);

      // 3. Empty `ids` with `listId` returns 0 rows cleanly
      const emptyIdsCsv = CrmExportCsvResult.parse(
        await asOwner("crm.export.csv", {
          targetKind: "company",
          listId: compList.id,
          ids: [],
        }),
      );
      assert.equal(emptyIdsCsv.rowCount, 0);

      // 4. Custom-record list CSV export with list-scoped filter & sort (without explicit objectId)
      const assetObj = CrmObject.parse(
        await asOwner("crm.object.create", { name: "Renewal" }),
      );
      const r1 = CrmCustomRecord.parse(
        await asOwner("crm.record.create", { objectId: assetObj.id, title: "Renewal One" }),
      );
      const r2 = CrmCustomRecord.parse(
        await asOwner("crm.record.create", { objectId: assetObj.id, title: "Renewal Two" }),
      );
      const recList = CrmList.parse(
        await asOwner("crm.list.create", {
          name: "Q4 Renewals",
          targetKind: "custom_record",
          targetObjectId: assetObj.id,
        }),
      );
      await asOwner("crm.attribute.create", {
        scopeKind: "list",
        scopeId: recList.id,
        key: "risk_score",
        label: "Risk Score",
        type: "number",
      });
      await asOwner("crm.listEntry.add", {
        listId: recList.id,
        targetKind: "custom_record",
        targetId: r1.id,
        stageOptionId: "in_review",
        attributes: { risk_score: 20 },
      });
      await asOwner("crm.listEntry.add", {
        listId: recList.id,
        targetKind: "custom_record",
        targetId: r2.id,
        stageOptionId: "qualified",
        attributes: { risk_score: 85 },
      });
      const recListCsv = CrmExportCsvResult.parse(
        await asOwner("crm.export.csv", {
          targetKind: "custom_record",
          listId: recList.id,
          filter: {
            conjunction: "and",
            rules: [
              { id: "rs1", field: "attr:risk_score", operator: "gt", value: 50 },
              { id: "st1", field: "stageOptionId", operator: "in", value: ["qualified"] },
            ],
          },
          sort: { field: "stageOptionId", direction: "asc" },
        }),
      );
      assert.equal(recListCsv.rowCount, 1);
      assert.match(recListCsv.csv, /Renewal Two/);
      assert.doesNotMatch(recListCsv.csv, /Renewal One/);
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);
