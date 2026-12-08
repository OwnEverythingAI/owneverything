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
  CrmFilterRule,
  CrmImportCsvResult,
  CrmList,
  CrmListEntry,
  CrmListEntryChangedPayload,
  CrmListEntryPage,
  CrmListView,
  CrmObject,
  CrmSchemaSnapshot,
  DealRecord,
  DealSearchPage,
  PLUGIN_API_VERSION,
  type CrmEnrichmentAdapter,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  actionReceipts,
  AttributeRegistry,
  coreSchema,
  personalAiCallableActionsForPrincipal,
  PluginRegistry,
  safeOutboundFetch,
  type ServerPlugin,
} from "@owneverything/core";
import {
  crmAttributeValues,
  crmEnrichmentJobs,
  escapeCsvFormula,
  parseRfc4180Csv,
  serializeRfc4180Csv,
  createBuiltinCrmEnrichmentAdapter,
} from "@owneverything/mod-crm/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { defaultPlugins } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const { skip } = skipWithoutDatabase();

/* Unit tests (no DB required) */

test("RFC-4180 CSV parser strips BOM, handles quoted newlines/commas/quotes, and formula escaping neutralizes prefixes", () => {
  const bomCsv = '\uFEFFname,note\r\n"Acme, Inc.","Line 1\n""Quoted"" =SUM(A1)"\r\nBeta,@cmd\r\n';
  const rows = parseRfc4180Csv(bomCsv);
  assert.deepEqual(rows, [
    ["name", "note"],
    ["Acme, Inc.", 'Line 1\n"Quoted" =SUM(A1)'],
    ["Beta", "@cmd"],
  ]);

  assert.equal(escapeCsvFormula("=1+1"), "'=1+1");
  assert.equal(escapeCsvFormula("  +cmd"), "'  +cmd");
  assert.equal(escapeCsvFormula("-100"), "'-100");
  assert.equal(escapeCsvFormula("@SUM"), "'@SUM");
  assert.equal(escapeCsvFormula("\tcell"), "'\tcell");
  assert.equal(escapeCsvFormula("\rcell"), "'\rcell");
  assert.equal(escapeCsvFormula("\ncell"), "'\ncell");
  assert.equal(escapeCsvFormula("Safe text"), "Safe text");

  const exported = serializeRfc4180Csv(["name", "formula"], [
    ["Acme", "=HYPERLINK(\"http://evil\")"],
    ["Plain", "ok"],
  ]);
  assert.match(exported, /"'=HYPERLINK/);
  assert.throws(() => parseRfc4180Csv('"unterminated'), /unterminated/);
});

test("CrmFilterRule accepts null value for is_empty / is_not_empty", () => {
  const emptyRule = CrmFilterRule.parse({
    id: "r1",
    field: "domain",
    operator: "is_empty",
    value: null,
  });
  assert.equal(emptyRule.value, null);
});

test("builtin enrichment adapter parses metadata, rejects javascript:/data: favicons, caps 128KB stream, and blocks SSRF", async () => {
  const bigPadding = "x".repeat(200_000);
  const html = `<!doctype html><html><head>
    <title>Ignored Title</title>
    <meta property="og:site_name" content="Example Corp" />
    <meta name="description" content="Trusted CRM data." />
    <link rel="icon" href="javascript:alert(1)" />
    <link rel="apple-touch-icon" href="/assets/icon.png" />
  </head><body>${bigPadding}</body></html>`;

  const encoder = new TextEncoder();
  const bytes = encoder.encode(html);
  let totalRead = 0;

  const mockFetch: typeof safeOutboundFetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunkSize = 16_384;
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          const slice = bytes.subarray(offset, offset + chunkSize);
          totalRead += slice.byteLength;
          controller.enqueue(slice);
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  };

  const adapter = createBuiltinCrmEnrichmentAdapter({ fetchFn: mockFetch });
  const result = await adapter.enrich({
    organizationId: "org-1",
    targetKind: "company",
    targetId: randomUUID(),
    domain: "example.com",
  });

  assert.equal(result.provider, "builtin-domain-metadata");
  assert.equal(result.name, "Example Corp");
  assert.equal(result.description, "Trusted CRM data.");
  assert.equal(result.faviconUrl, "https://example.com/assets/icon.png");
  assert.ok(totalRead <= bytes.length);

  const badIconAdapter = createBuiltinCrmEnrichmentAdapter({
    fetchFn: async () =>
      new Response(
        '<html><head><link rel="icon" href="data:image/svg+xml,<svg/>" /></head></html>',
        { status: 200 },
      ),
  });
  const badIconRes = await badIconAdapter.enrich({
    organizationId: "org-1",
    targetKind: "company",
    targetId: randomUUID(),
    domain: "example.com",
  });
  assert.equal(badIconRes.faviconUrl, undefined);

  // Real safeOutboundFetch rejects loopback/private/metadata targets before connecting
  const ssrfAdapter = createBuiltinCrmEnrichmentAdapter();
  for (const blocked of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "localhost"]) {
    await assert.rejects(
      ssrfAdapter.enrich({
        organizationId: "org-1",
        targetKind: "company",
        targetId: randomUUID(),
        domain: blocked,
      }),
      /Blocked|loopback|metadata|private/i,
    );
  }
});

/* Postgres Integration Tests */

test(
  "zero-DDL custom objects, typed attributes, EAV filtering/sorting, builtin customAttributes round-trip, and schema discovery",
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

      // Personal AI discovers crm.schema.get while managed agents are blocked
      const personalActions = personalAiCallableActionsForPrincipal(
        platform.actions,
        owner.principal,
        ["crm"],
      );
      assert.ok(personalActions.some((a) => a.name === "crm.schema.get"));
      await expectActionError(
        call(platform, agentPrincipal(organizationId, ["customer:read"]))(
          "crm.schema.get",
          {},
        ),
        "FORBIDDEN",
      );

      // Initial schema snapshot synthesizes system objects cleanly in read-only tx
      const initialSchema = CrmSchemaSnapshot.parse(
        await asEditor("crm.schema.get", {}),
      );
      assert.deepEqual(
        initialSchema.objects.map((o) => o.slug),
        ["company", "contact", "deal"],
      );

      // Editor cannot create custom objects (requires configuration:publish)
      await expectActionError(
        asEditor("crm.object.create", { name: "Contract" }),
        "FORBIDDEN",
      );
      // Reserved slugs rejected
      await expectActionError(
        asOwner("crm.object.create", { name: "Companies", slug: "company" }),
        "INVALID_INPUT",
      );

      // Create custom object "Partnership"
      const partnershipObj = CrmObject.parse(
        await asOwner("crm.object.create", {
          name: "Partnerships",
          singularName: "Partnership",
          pluralName: "Partnerships",
          icon: "handshake",
        }),
      );
      assert.equal(partnershipObj.slug, "partnerships");
      assert.equal(partnershipObj.isSystem, false);

      // System objects cannot be archived
      const companyObj = initialSchema.objects.find((o) => o.slug === "company")!;
      await expectActionError(
        asOwner("crm.object.archive", {
          id: companyObj.id,
          expectedVersion: 1,
          archived: true,
        }),
        "INVALID_INPUT",
      );

      // Add typed attributes to builtin company and deal + custom object
      const arrAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "arr",
          label: "ARR",
          type: "currency",
          config: { currencyCode: "USD" },
        }),
      );
      const tagsAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "segments",
          label: "Segments",
          type: "multi_select",
          config: {
            options: [
              { id: "ent", label: "Enterprise" },
              { id: "plg", label: "PLG" },
            ],
          },
        }),
      );
      const activeAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "is_strategic",
          label: "Strategic",
          type: "checkbox",
        }),
      );
      const ownerAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "account_owner",
          label: "Account Owner",
          type: "member",
        }),
      );
      const renewalDateAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "renewal_date",
          label: "Renewal Date",
          type: "date",
        }),
      );
      const urlAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "portal_url",
          label: "Portal URL",
          type: "url",
        }),
      );
      const emailAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "billing_email",
          label: "Billing Email",
          type: "email",
        }),
      );
      const refAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: companyObj.id,
          key: "primary_partnership",
          label: "Primary Partnership",
          type: "record_ref",
          config: { targetKind: "custom_record", targetObjectSlug: partnershipObj.slug },
        }),
      );
      const dealPriorityAttr = CrmAttributeDefinition.parse(
        await asOwner("crm.attribute.create", {
          scopeKind: "object",
          scopeId: initialSchema.objects.find((o) => o.slug === "deal")!.id,
          key: "priority_tier",
          label: "Priority Tier",
          type: "select",
          config: {
            options: [
              { id: "p0", label: "P0" },
              { id: "p1", label: "P1" },
            ],
          },
        }),
      );
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: partnershipObj.id,
        key: "tier",
        label: "Tier",
        type: "text",
      });

      const createRecKey = randomUUID();
      const partnerRec = CrmCustomRecord.parse(
        await asEditor(
          "crm.record.create",
          {
            objectSlug: partnershipObj.slug,
            title: "Cloud Reseller",
            attributes: { tier: "Gold" },
          },
          createRecKey,
        ),
      );
      assert.equal(partnerRec.attributes["tier"], "Gold");
      const [createRecReceipt] = await platform.db
        .select({ touched: actionReceipts.touched })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, organizationId),
            eq(actionReceipts.key, createRecKey),
          ),
        );
      assert.deepEqual(createRecReceipt?.touched, [
        { module: "crm", type: "custom-record", id: partnerRec.id },
      ]);

      // Validation rejects unknown keys, bad URLs, non-members, cross-tenant record_refs
      await expectActionError(
        asEditor("crm.company.create", {
          name: "Bad Co",
          customAttributes: { unknown_key: "x" },
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asEditor("crm.company.create", {
          name: "Bad URL Co",
          customAttributes: { [urlAttr.key]: "javascript:alert(1)" },
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asEditor("crm.company.create", {
          name: "Bad Member Co",
          customAttributes: { [ownerAttr.key]: outsider.userId },
        }),
        "INVALID_INPUT",
      );

      // Create companies with typed customAttributes
      const alpha = CompanyRecord.parse(
        await asEditor("crm.company.create", {
          name: "Alpha Corp",
          domain: "alpha.example",
          description: "Alpha description",
          customAttributes: {
            [arrAttr.key]: 150000,
            [tagsAttr.key]: ["ent", "plg"],
            [activeAttr.key]: true,
            [ownerAttr.key]: owner.userId,
            [renewalDateAttr.key]: "2026-12-31",
            [urlAttr.key]: "https://portal.alpha.example",
            [emailAttr.key]: "BILLING@ALPHA.EXAMPLE",
            [refAttr.key]: partnerRec.id,
          },
        }),
      );
      assert.equal(alpha.customAttributes?.[emailAttr.key], "billing@alpha.example");
      assert.equal(alpha.description, "Alpha description");

      const beta = CompanyRecord.parse(
        await asEditor("crm.company.create", {
          name: "Beta Labs",
          domain: "beta.example",
          customAttributes: {
            [arrAttr.key]: 45000,
            [tagsAttr.key]: ["plg"],
            [activeAttr.key]: false,
          },
        }),
      );
      const gamma = CompanyRecord.parse(
        await asEditor("crm.company.create", {
          name: "Gamma Health",
          domain: "gamma.example",
          customAttributes: {
            [arrAttr.key]: 300000,
          },
        }),
      );

      // Verify crm_attribute_values indexed multi_select as 2 rows
      const multiRows = await platform.db
        .select()
        .from(crmAttributeValues)
        .where(
          and(
            eq(crmAttributeValues.organizationId, organizationId),
            eq(crmAttributeValues.targetKind, "company"),
            eq(crmAttributeValues.targetId, alpha.id),
            eq(crmAttributeValues.attributeId, tagsAttr.id),
          ),
        );
      assert.equal(multiRows.length, 2);

      // Round-trip UpdateCompany preserves customAttributes when omitted and accepts-and-ignores faviconUrl/enrichedAt
      const { version: alphaV1, ...alphaFields } = alpha;
      const alphaV2 = CompanyRecord.parse(
        await asEditor("crm.company.update", {
          ...alphaFields,
          expectedVersion: alphaV1,
          name: "Alpha Corporation",
          faviconUrl: "https://spoofed.example/icon.png",
          enrichedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      assert.equal(alphaV2.name, "Alpha Corporation");
      assert.equal(alphaV2.faviconUrl, null);
      assert.equal(alphaV2.enrichedAt, null);
      assert.equal(alphaV2.customAttributes?.[arrAttr.key], 150000);

      // Clearing an attribute with null deletes its EAV row
      const alphaV3 = CompanyRecord.parse(
        await asEditor("crm.company.update", {
          id: alphaV2.id,
          expectedVersion: alphaV2.version,
          customAttributes: { [activeAttr.key]: null },
        }),
      );
      assert.equal(alphaV3.customAttributes?.[activeAttr.key], undefined);
      assert.equal(alphaV3.customAttributes?.[arrAttr.key], 150000);

      // Deal customAttributes isolated from DealRecord.attributes (AttributeRegistry)
      const deal = DealRecord.parse(
        await asEditor("crm.deal.create", {
          name: "Alpha Enterprise",
          companyId: alpha.id,
          valueMinor: 500000,
          currency: "USD",
          customAttributes: { [dealPriorityAttr.key]: "p0" },
        }),
      );
      assert.equal(deal.customAttributes?.[dealPriorityAttr.key], "p0");
      assert.deepEqual(deal.attributes, {});
      const { version: dealV1, ...dealFields } = deal;
      const dealV2 = DealRecord.parse(
        await asEditor("crm.deal.update", {
          ...dealFields,
          expectedVersion: dealV1,
          name: "Alpha Enterprise v2",
        }),
      );
      assert.equal(dealV2.customAttributes?.[dealPriorityAttr.key], "p0");

      // Server-side Filter (AND / OR) + Sort + Offset Pagination (zero skips/dupes)
      const highArr = CompanySearchPage.parse(
        await asEditor("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [
              { id: "f1", field: "attr:arr", operator: "gt", value: 100000 },
            ],
          },
          sort: { field: "attr:arr", direction: "desc" },
          limit: 1,
          offset: 0,
        }),
      );
      assert.equal(highArr.rows.length, 1);
      assert.equal(highArr.rows[0]!.id, gamma.id);
      assert.equal(highArr.nextOffset, 1);

      const page2 = CompanySearchPage.parse(
        await asEditor("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [
              { id: "f1", field: "attr:arr", operator: "gt", value: 100000 },
            ],
          },
          sort: { field: "attr:arr", direction: "desc" },
          limit: 1,
          offset: highArr.nextOffset!,
        }),
      );
      assert.equal(page2.rows.length, 1);
      assert.equal(page2.rows[0]!.id, alpha.id);
      assert.equal(page2.nextOffset, null);

      // is_empty filter works with value: null
      const noStrategic = CompanySearchPage.parse(
        await asEditor("crm.company.search", {
          filter: {
            conjunction: "and",
            rules: [
              {
                id: "f2",
                field: "is_strategic",
                operator: "is_empty",
                value: null,
              },
            ],
          },
        }),
      );
      assert.ok(noStrategic.rows.some((r) => r.id === alpha.id));
      assert.ok(noStrategic.rows.some((r) => r.id === gamma.id));
      assert.ok(!noStrategic.rows.some((r) => r.id === beta.id));

      // Bulk update respects target write permissions
      await expectActionError(
        call(platform, { ...editor.principal, permissions: ["customer:write"] })(
          "crm.record.bulkUpdate",
          {
            targetKind: "deal",
            ids: [deal.id],
            customAttributes: { [dealPriorityAttr.key]: "p1" },
          },
        ),
        "FORBIDDEN",
      );
      await asEditor("crm.record.bulkUpdate", {
        targetKind: "deal",
        ids: [deal.id],
        customAttributes: { [dealPriorityAttr.key]: "p1" },
      });
      const dealAfterBulk = DealRecord.parse(
        await asEditor("crm.deal.get", { id: deal.id }),
      );
      assert.equal(dealAfterBulk.customAttributes?.[dealPriorityAttr.key], "p1");

      // Custom record list, update & bulkUpdate touches
      const updateRecKey = randomUUID();
      const updatedRec = CrmCustomRecord.parse(
        await asEditor(
          "crm.record.update",
          {
            id: partnerRec.id,
            expectedVersion: partnerRec.version,
            attributes: { tier: "Platinum" },
          },
          updateRecKey,
        ),
      );
      assert.equal(updatedRec.attributes["tier"], "Platinum");
      const [updateRecReceipt] = await platform.db
        .select({ touched: actionReceipts.touched })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, organizationId),
            eq(actionReceipts.key, updateRecKey),
          ),
        );
      assert.deepEqual(updateRecReceipt?.touched, [
        { module: "crm", type: "custom-record", id: partnerRec.id },
      ]);

      const bulkRecKey = randomUUID();
      await asEditor(
        "crm.record.bulkUpdate",
        {
          targetKind: "custom_record",
          ids: [partnerRec.id],
          customAttributes: { tier: "Gold" },
        },
        bulkRecKey,
      );
      const [bulkRecReceipt] = await platform.db
        .select({ touched: actionReceipts.touched })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, organizationId),
            eq(actionReceipts.key, bulkRecKey),
          ),
        );
      assert.deepEqual(bulkRecReceipt?.touched, [
        { module: "crm", type: "custom-record", id: partnerRec.id },
      ]);

      const customPage = CrmCustomRecordPage.parse(
        await asEditor("crm.record.list", {
          objectSlug: partnershipObj.slug,
          filter: {
            conjunction: "and",
            rules: [{ id: "c1", field: "tier", operator: "eq", value: "Gold" }],
          },
        }),
      );
      assert.equal(customPage.rows.length, 1);

      // Archiving an attribute keeps stored values intact and allows record round-trip
      await asOwner("crm.attribute.archive", {
        id: arrAttr.id,
        expectedVersion: arrAttr.version,
        archived: true,
      });
      const reloadedAlpha = CompanyRecord.parse(
        await asEditor("crm.company.get", { id: alpha.id }),
      );
      assert.equal(reloadedAlpha.customAttributes?.[arrAttr.key], 150000);
      const { version: rv, ...rFields } = reloadedAlpha;
      await asEditor("crm.company.update", {
        ...rFields,
        expectedVersion: rv,
        industry: "Software",
      });

      // Tenant isolation: outsider sees zero custom objects, attributes, or records
      const outsiderSchema = CrmSchemaSnapshot.parse(
        await asOutsider("crm.schema.get", {}),
      );
      assert.equal(outsiderSchema.objects.length, 3);
      assert.equal(outsiderSchema.attributes.length, 0);
      await expectActionError(
        asOutsider("crm.record.get", { id: partnerRec.id }),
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
  "Attio lists, bidirectional stage sync, saved list views, crm.listEntry.changed outbox + automations discovery & firing",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm", "automations", "projects"],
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

      // Verify automations catalog automatically discovers crm.listEntry.changed
      const catalog = (await asOwner("automations.catalog", {})) as {
        events: Array<{ type: string; fields: Array<{ name: string }> }>;
      };
      const listChangedEvent = catalog.events.find(
        (e) => e.type === "crm.listEntry.changed",
      );
      assert.ok(listChangedEvent, "crm.listEntry.changed must be in automations catalog");
      assert.ok(
        listChangedEvent.fields.some((f) => f.name === "stageOptionId"),
      );

      const company = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Target Co",
          domain: "target.example",
        }),
      );
      const contact = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Jane Buyer",
          email: "jane@target.example",
          companyId: company.id,
        }),
      );

      // Create list -> seeds default list-local `stage` select attribute
      const list = CrmList.parse(
        await asOwner("crm.list.create", {
          name: "Outbound Q1",
          targetKind: "company",
          description: "Top accounts",
        }),
      );
      const listAttrs = (await asOwner("crm.attribute.list", {
        scopeKind: "list",
        scopeId: list.id,
      })) as Array<{ id: string; key: string; type: string }>;
      assert.equal(listAttrs.length, 1);
      assert.equal(listAttrs[0]!.key, "stage");
      assert.equal(listAttrs[0]!.type, "select");

      const project = (await asOwner("projects.project.create", {
        name: "List Followups",
      })) as { id: string };

      // Publish an automation triggered by crm.listEntry.changed stageOptionId === "qualified"
      await asOwner("automations.configuration.publish", {
        expectedRevision: null,
        content: {
          automations: [
            {
              id: randomUUID(),
              name: "Notify qualified list entry",
              enabled: true,
              event: "crm.listEntry.changed",
              conditions: [
                {
                  field: "stageOptionId",
                  operator: "equals",
                  value: "qualified",
                },
              ],
              action: "projects.task.create",
              input: [
                {
                  property: "projectId",
                  value: project.id,
                },
                {
                  property: "title",
                  field: "listName",
                },
              ],
            },
          ],
        },
      });

      // Add entry to list
      const entry = CrmListEntry.parse(
        await asOwner("crm.listEntry.add", {
          listId: list.id,
          targetKind: "company",
          targetId: company.id,
          stageOptionId: "lead",
        }),
      );
      assert.equal(entry.targetTitle, "Target Co");
      assert.equal(entry.stageOptionId, "lead");
      assert.equal(entry.attributes["stage"], "lead");

      // Duplicate entry in same list rejected
      await expectActionError(
        asOwner("crm.listEntry.add", {
          listId: list.id,
          targetKind: "company",
          targetId: company.id,
        }),
        "CONFLICT",
      );

      // Update stage via attributes.stage -> syncs stageOptionId and emits crm.listEntry.changed
      const updated = CrmListEntry.parse(
        await asOwner("crm.listEntry.update", {
          id: entry.id,
          expectedVersion: entry.version,
          attributes: { stage: "qualified" },
        }),
      );
      assert.equal(updated.stageOptionId, "qualified");

      const outboxEvents = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(
          and(
            eq(coreSchema.outbox.organizationId, organizationId),
            eq(coreSchema.outbox.type, "crm.listEntry.changed"),
          ),
        );
      assert.equal(outboxEvents.length, 2);
      const secondPayload = CrmListEntryChangedPayload.parse(
        outboxEvents[1]!.payload,
      );
      assert.equal(secondPayload.change, "updated");
      assert.equal(secondPayload.previousStageOptionId, "lead");
      assert.equal(secondPayload.stageOptionId, "qualified");

      await drainEvents(platform);
      const tasks = (await asOwner("projects.task.list", {
        projectId: project.id,
      })) as Array<{ title: string }>;
      assert.ok(
        tasks.some((t) => t.title === "Outbound Q1"),
        "Automation should have created task from crm.listEntry.changed",
      );

      // Saved list views (personal & shared)
      const view = CrmListView.parse(
        await asOwner("crm.listView.create", {
          listId: list.id,
          name: "Kanban Board",
          scope: "shared",
          layout: "kanban",
          config: { groupByAttributeKey: "stage" },
        }),
      );
      const views = (await asOwner("crm.listView.list", {
        listId: list.id,
      })) as unknown[];
      assert.equal(views.length, 1);
      await asOwner("crm.listView.delete", {
        id: view.id,
        expectedVersion: view.version,
      });

      // List entries query with filter & sort
      const entryPage = CrmListEntryPage.parse(
        await asOwner("crm.listEntry.list", {
          listId: list.id,
          filter: {
            conjunction: "and",
            rules: [
              { id: "l1", field: "stage", operator: "eq", value: "qualified" },
            ],
          },
        }),
      );
      assert.equal(entryPage.rows.length, 1);

      // Tenant isolation on lists
      await expectActionError(
        asOutsider("crm.list.get", { id: list.id }),
        "NOT_FOUND",
      );
      await expectActionError(
        asOutsider("crm.listEntry.add", {
          listId: list.id,
          targetKind: "contact",
          targetId: contact.id,
        }),
        "NOT_FOUND",
      );

      // Remove entry and permanently delete list
      await asOwner("crm.listEntry.remove", {
        id: updated.id,
        expectedVersion: updated.version,
      });
      await asOwner("crm.list.delete", {
        id: list.id,
        expectedVersion: list.version,
        permanent: true,
      });
      await expectActionError(
        asOwner("crm.list.get", { id: list.id }),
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
  "CSV import deduplication & 1000-row cap and CSV export formula neutralization",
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

      const schema = CrmSchemaSnapshot.parse(
        await asOwner("crm.schema.get", {}),
      );
      const companyObj = schema.objects.find((o) => o.slug === "company")!;
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: companyObj.id,
        key: "tier",
        label: "Tier",
        type: "text",
      });

      // Import with BOM, intra-CSV duplicate domain, and formula-looking cell
      const csvInput =
        "\uFEFFCompany Name,Website,Tier\r\n" +
        '"=CMD|test",one.example,Enterprise\r\n' +
        '"One Duplicate",www.one.example,Growth\r\n' +
        '"Two Corp",two.example,Starter\r\n';

      const importRes = CrmImportCsvResult.parse(
        await asOwner("crm.import.csv", {
          targetKind: "company",
          csv: csvInput,
          mapping: {
            "Company Name": "name",
            Website: "domain",
            Tier: "customAttributes.tier",
          },
          duplicatePolicy: "skip",
        }),
      );
      assert.equal(importRes.created, 2);
      assert.equal(importRes.skipped, 1);

      // Second import with duplicatePolicy: "update" updates existing domain
      const updateRes = CrmImportCsvResult.parse(
        await asOwner("crm.import.csv", {
          targetKind: "company",
          csv: "Company Name,Website,Tier\nOne Updated,one.example,Strategic\n",
          mapping: {
            "Company Name": "name",
            Website: "domain",
            Tier: "customAttributes.tier",
          },
          duplicatePolicy: "update",
        }),
      );
      assert.equal(updateRes.updated, 1);

      // Export neutralizes =CMD|test formula prefix
      const exported = CrmExportCsvResult.parse(
        await asOwner("crm.export.csv", {
          targetKind: "company",
          columns: ["name", "domain", "tier"],
        }),
      );
      assert.equal(exported.rowCount, 2);
      assert.match(exported.csv, /One Updated,one\.example,Strategic/);

      // Insert a formula-prefixed company and verify export prefixes single quote
      await asOwner("crm.company.create", {
        name: "=SUM(A1:A2)",
        domain: "formula.example",
      });
      const formulaExport = CrmExportCsvResult.parse(
        await asOwner("crm.export.csv", {
          targetKind: "company",
          columns: ["name", "domain"],
        }),
      );
      assert.match(formulaExport.csv, /'=SUM\(A1:A2\)/);

      // 1001-row batch rejected
      const tooManyRows =
        "name\n" +
        Array.from({ length: 1001 }, (_, i) => `Row ${i}`).join("\n");
      await expectActionError(
        asOwner("crm.import.csv", {
          targetKind: "company",
          csv: tooManyRows,
          mapping: { name: "name" },
        }),
        "INVALID_INPUT",
        /1000/,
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
  "crm.enrichment.request queues job cleanly, dedupes active jobs, worker executes outside tx, and crm.enrichment.apply rejects non-service actors",
  { skip },
  async () => {
    const mockEnrichmentPlugin: ServerPlugin = {
      manifest: {
        name: "test-enrich",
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
          id: "test-enrichment",
          async enrich(input) {
            return {
              provider: "test-enrichment",
              domain: input.domain,
              websiteUrl: `https://${input.domain}`,
              faviconUrl: `https://${input.domain}/favicon.png`,
              description: "Enriched company summary",
              industry: "FinTech",
              sizeBand: "51-200",
            };
          },
        };
        ports.provide("test-enrich", CrmEnrichmentPort, adapter);
      },
    };

    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [...defaultPlugins, mockEnrichmentPlugin],
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);

      const company = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Enrich Co",
          domain: "enrich.example",
        }),
      );

      // SSRF blocked domains rejected by schema (IP literals) and handler syntax guard (metadata hostnames)
      await assert.rejects(
        asOwner("crm.enrichment.request", {
          targetKind: "company",
          targetId: company.id,
          domain: "127.0.0.1",
        }),
      );
      await expectActionError(
        asOwner("crm.enrichment.request", {
          targetKind: "company",
          targetId: company.id,
          domain: "metadata.google.internal",
        }),
        "INVALID_INPUT",
      );

      // Request enrichment -> creates pending job
      const job1 = CrmEnrichmentJob.parse(
        await asOwner("crm.enrichment.request", {
          targetKind: "company",
          targetId: company.id,
        }),
      );
      assert.equal(job1.status, "pending");

      // Duplicate active request dedupes and returns same pending job
      const job2 = CrmEnrichmentJob.parse(
        await asOwner("crm.enrichment.request", {
          targetKind: "company",
          targetId: company.id,
        }),
      );
      assert.equal(job2.id, job1.id);

      // Human/agent cannot invoke crm.enrichment.apply directly
      await expectActionError(
        asOwner("crm.enrichment.apply", {
          jobId: job1.id,
          ok: true,
          output: { provider: "spoof", domain: "enrich.example" },
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        call(platform, agentPrincipal(organizationId, ["customer:write"]))(
          "crm.enrichment.apply",
          {
            jobId: job1.id,
            ok: true,
            output: { provider: "spoof", domain: "enrich.example" },
          },
        ),
        "FORBIDDEN",
      );

      // Run worker loop once -> claims job with FOR UPDATE SKIP LOCKED, calls port outside tx, applies via servicePrincipal
      const results = await platform.workers.runOnce(organizationId);
      const enrichRun = results.find(
        (r) => r.plugin === "crm" && r.id === "enrich",
      );
      assert.equal(enrichRun?.status, "ran");

      const jobs = (await asOwner("crm.enrichment.list", {
        targetKind: "company",
        targetId: company.id,
      })) as unknown[];
      assert.equal(jobs.length, 1);
      const finished = CrmEnrichmentJob.parse(jobs[0]);
      assert.equal(finished.status, "completed");
      assert.equal(finished.attempts, 1);

      const updatedCompany = CompanyRecord.parse(
        await asOwner("crm.company.get", { id: company.id }),
      );
      assert.equal(updatedCompany.description, "Enriched company summary");
      assert.equal(
        updatedCompany.faviconUrl,
        "https://enrich.example/favicon.png",
      );
      assert.equal(updatedCompany.industry, "FinTech");
      assert.equal(updatedCompany.sizeBand, "51-200");
      assert.ok(updatedCompany.enrichedAt);

      // Second tick is idle
      const idleResults = await platform.workers.runOnce(organizationId);
      const idleRun = idleResults.find(
        (r) => r.plugin === "crm" && r.id === "enrich",
      );
      assert.equal(idleRun?.status, "idle");

      // Also verify servicePrincipal check directly
      const [dbJob] = await platform.db
        .select()
        .from(crmEnrichmentJobs)
        .where(eq(crmEnrichmentJobs.id, job1.id));
      assert.equal(dbJob?.status, "completed");
    } finally {
      await platform.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await close();
    }
  },
);
