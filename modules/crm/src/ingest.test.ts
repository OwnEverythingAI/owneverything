import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  CompanyRecord,
  ContactRecord,
  CrmLeadIngestResult,
  CrmList,
  DealRecord,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  PluginRegistry,
  PostgresOutboxEventBus,
  coreSchema,
  createDb,
  migrateCore,
  setWorkspaceAppEnabled,
  type Principal,
} from "@owneverything/core";
import { manifest } from "./index.ts";
import { migrateCrm, registerCrmActions } from "./server.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
const org = `crm-ingest-${randomUUID()}`;
const svcPrincipal: Principal = {
  organizationId: org,
  actor: { kind: "service", id: "capture.crm.ingest" },
  permissions: manifest.permissions,
};

let connection: ReturnType<typeof createDb>;
let runtime: ActionRuntime;
let actions: ActionRegistry;

before(async () => {
  if (!url) return;
  connection = createDb(url);
  await migrateCore(connection.db);
  await migrateCrm(connection.db);
  await setWorkspaceAppEnabled(connection.db, org, "crm", true);
  const plugins = new PluginRegistry();
  plugins.register(manifest);
  actions = new ActionRegistry(plugins);
  registerCrmActions(
    actions,
    new AttributeRegistry(plugins),
    new PostgresOutboxEventBus(connection.db),
  );
  runtime = new ActionRuntime(connection.db, actions);
});

after(async () => {
  if (connection) await connection.close();
});

test(
  "crm.lead.ingest rejects agents and missing permissions, creates contact/company/deal/listEntry, and replays idempotently",
  { skip },
  async () => {
    // 1. Agent actor rejected
    await assert.rejects(
      runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "demo",
          email: "agent-blocked@example.test",
        },
        {
          organizationId: org,
          actor: { kind: "agent", id: "agent-1" },
          permissions: manifest.permissions,
        },
        randomUUID(),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // 2. Missing deal:write when createDeal=true is rejected
    await assert.rejects(
      runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "demo",
          email: "no-deal-perm@example.test",
          createDeal: true,
        },
        {
          organizationId: org,
          actor: { kind: "service", id: "capture.crm.ingest" },
          permissions: ["person:write", "customer:write"],
        },
        randomUUID(),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // 3. Create target contact list
    const list = CrmList.parse(
      await runtime.execute(
        "crm.list.create",
        { name: "Web Leads", targetKind: "contact" },
        svcPrincipal,
        randomUUID(),
      ),
    );

    // 4. First ingest creates contact, company, deal, list entry
    const subId1 = randomUUID();
    const first = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: subId1,
          formSlug: "contact-us",
          email: "Ada.Lovelace@Example.Test",
          displayName: "Ada Lovelace",
          companyName: "Analytical Engines",
          companyDomain: "analytical.example.test",
          phone: "+1 555 0100",
          title: "Principal Mathematician",
          noteText: "Interested in enterprise onboarding.",
          targetListId: list.id,
          createDeal: true,
          dealValueMinor: 250000,
          firstTouch: {
            utmSource: "newsletter",
            utmMedium: "email",
            utmCampaign: "launch",
            occurredAt: new Date().toISOString(),
          },
        },
        svcPrincipal,
        `ingest:${subId1}`,
      ),
    );
    assert.equal(first.alreadyIngested, false);
    assert.equal(first.contactCreated, true);
    assert.equal(first.companyCreated, true);
    assert.ok(first.companyId);
    assert.ok(first.dealId);
    assert.ok(first.listEntryId);

    const deal = DealRecord.parse(
      await runtime.execute(
        "crm.deal.get",
        { id: first.dealId },
        svcPrincipal,
      ),
    );
    assert.equal(deal.currency, "USD");
    assert.equal(deal.valueMinor, 250000);
    assert.equal(deal.source, "newsletter");

    // 5. Re-executing with a DIFFERENT ActionRuntime idempotencyKey but SAME externalSubmissionId replays deterministically via crm_record_links
    const replay = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: subId1,
          formSlug: "contact-us",
          email: "ada.lovelace@example.test",
          targetListId: list.id,
          createDeal: true,
        },
        svcPrincipal,
        `retry:${randomUUID()}`,
      ),
    );
    assert.equal(replay.alreadyIngested, true);
    assert.equal(replay.contactCreated, false);
    assert.equal(replay.companyCreated, false);
    assert.equal(replay.contactId, first.contactId);
    assert.equal(replay.companyId, first.companyId);
    assert.equal(replay.dealId, first.dealId);
    assert.equal(replay.listEntryId, first.listEntryId);
  },
);

test(
  "crm.lead.ingest never overwrites trusted CRM contact/company fields and uses fallback company for deal when contact.companyId is null",
  { skip },
  async () => {
    const trustedContact = ContactRecord.parse(
      await runtime.execute(
        "crm.contact.create",
        {
          displayName: "Trusted Grace Hopper",
          email: "grace@navy.example.test",
          companyId: null,
          title: "Rear Admiral",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    const trustedCompany = CompanyRecord.parse(
      await runtime.execute(
        "crm.company.create",
        {
          name: "Trusted Compiler Corp",
          domain: "compiler.example.test",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );

    const subId = randomUUID();
    const res = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: subId,
          formSlug: "pricing",
          email: "GRACE@NAVY.EXAMPLE.TEST",
          displayName: "Attacker Spoofed Name",
          title: "Spoofed Title",
          createDeal: true,
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(res.alreadyIngested, false);
    assert.equal(res.contactCreated, false);
    assert.equal(res.contactId, trustedContact.id);
    assert.equal(res.companyCreated, true);
    assert.ok(res.companyId);
    assert.ok(res.dealId);

    // Existing contact fields and null companyId MUST remain untouched
    const reloadedContact = ContactRecord.parse(
      await runtime.execute(
        "crm.contact.get",
        { id: trustedContact.id },
        svcPrincipal,
      ),
    );
    assert.equal(reloadedContact.displayName, "Trusted Grace Hopper");
    assert.equal(reloadedContact.title, "Rear Admiral");
    assert.equal(reloadedContact.companyId, null);

    // Existing company matched by domain must not be overwritten
    const subId2 = randomUUID();
    const res2 = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: subId2,
          formSlug: "pricing",
          email: "other@compiler.example.test",
          companyName: "Spoofed Company Name",
          companyDomain: "compiler.example.test",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(res2.companyCreated, false);
    assert.equal(res2.companyId, trustedCompany.id);
    const reloadedCompany = CompanyRecord.parse(
      await runtime.execute(
        "crm.company.get",
        { id: trustedCompany.id },
        svcPrincipal,
      ),
    );
    assert.equal(reloadedCompany.name, "Trusted Compiler Corp");

    // Freemail domain is excluded from company domain matching
    const freemailSubId = randomUUID();
    const freemailRes = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: freemailSubId,
          formSlug: "pricing",
          email: "personal@gmail.com",
          companyDomain: "gmail.com",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(freemailRes.companyCreated, false);
    assert.equal(freemailRes.companyId, null);

    // Concurrent same-email submissions create exactly one contact
    const concurrentEmail = `concurrent-${randomUUID()}@example.test`;
    const [c1, c2] = await Promise.all([
      runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "demo",
          email: concurrentEmail,
          displayName: "First",
        },
        svcPrincipal,
        randomUUID(),
      ),
      runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "demo",
          email: concurrentEmail,
          displayName: "Second",
        },
        svcPrincipal,
        randomUUID(),
      ),
    ]);
    const r1 = CrmLeadIngestResult.parse(c1);
    const r2 = CrmLeadIngestResult.parse(c2);
    assert.equal(r1.contactId, r2.contactId);
    assert.equal(Number(r1.contactCreated) + Number(r2.contactCreated), 1);

    const events = await connection.db
      .select()
      .from(coreSchema.outbox)
      .where(and(eq(coreSchema.outbox.organizationId, org)));
    assert.ok(events.some((e) => e.type === "crm.contact.changed"));
    assert.ok(events.some((e) => e.type === "crm.deal.changed"));
    assert.ok(events.some((e) => e.type === "crm.activity.changed"));
  },
);

test(
  "crm.lead.ingest uses existing contact's trusted companyId for deals and ignores spoofed company fields",
  { skip },
  async () => {
    const trustedCompany = CompanyRecord.parse(
      await runtime.execute(
        "crm.company.create",
        {
          name: "Trusted Primary Corp",
          domain: "trusted-primary.example.test",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    const trustedContact = ContactRecord.parse(
      await runtime.execute(
        "crm.contact.create",
        {
          displayName: "Trusted Existing Lead",
          email: "existing-with-co@trusted-primary.example.test",
          companyId: trustedCompany.id,
          title: "CTO",
          phones: [{ number: "+1-555-0188", label: "work" }],
        },
        svcPrincipal,
        randomUUID(),
      ),
    );

    const subId = randomUUID();
    const res = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: subId,
          formSlug: "enterprise",
          email: "EXISTING-WITH-CO@TRUSTED-PRIMARY.EXAMPLE.TEST",
          displayName: "Spoofed Name",
          companyName: "Attacker Spoofed Corp",
          companyDomain: "attacker-spoof.example.test",
          phone: "+1-999-0000",
          title: "Spoofed Title",
          createDeal: true,
        },
        svcPrincipal,
        randomUUID(),
      ),
    );

    assert.equal(res.contactId, trustedContact.id);
    assert.equal(res.contactCreated, false);
    assert.equal(res.companyId, trustedCompany.id);
    assert.equal(res.companyCreated, false);
    assert.ok(res.dealId);

    const deal = DealRecord.parse(
      await runtime.execute("crm.deal.get", { id: res.dealId! }, svcPrincipal),
    );
    assert.equal(deal.companyId, trustedCompany.id);

    const reloadedContact = ContactRecord.parse(
      await runtime.execute("crm.contact.get", { id: trustedContact.id }, svcPrincipal),
    );
    assert.equal(reloadedContact.displayName, "Trusted Existing Lead");
    assert.equal(reloadedContact.companyId, trustedCompany.id);
    assert.equal(reloadedContact.title, "CTO");
    assert.deepEqual(reloadedContact.phones, [{ number: "+1-555-0188", label: "work" }]);
  },
);

test(
  "crm.lead.ingest blocks spoofed companyDomain matching from mismatched/freemail senders and reuses prior fallback/name-only companies for companyId=null contacts",
  { skip },
  async () => {
    const victimCompany = CompanyRecord.parse(
      await runtime.execute(
        "crm.company.create",
        {
          name: "Victim Corp",
          domain: "victim.example.test",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );

    // P2 #3: attacker@gmail.com supplying companyDomain: "victim.example.test" must NOT attach to Victim Corp
    const spoofDomainRes = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "demo",
          email: "attacker@gmail.com",
          companyDomain: "victim.example.test",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(spoofDomainRes.companyId, null);
    assert.equal(spoofDomainRes.companyCreated, false);

    // Verify unverified companyDomain is still preserved in the timeline note
    const timeline = (await runtime.execute(
      "crm.timeline.list",
      {
        subject: { type: "contact", id: spoofDomainRes.contactId },
        limit: 10,
      },
      svcPrincipal,
    )) as {
      entries: Array<{
        kind: string;
        activity?: { content?: { body?: string } };
      }>;
    };
    assert.ok(
      timeline.entries.some((entry) =>
        entry.activity?.content?.body?.includes(
          "Company domain: victim.example.test",
        ),
      ),
    );

    // Verify matching email domain DOES attach to Victim Corp
    const legitDomainRes = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "demo",
          email: "alice@victim.example.test",
          companyDomain: "victim.example.test",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(legitDomainRes.companyId, victimCompany.id);
    assert.equal(legitDomainRes.companyCreated, false);

    // P2 #4: Repeat submissions for existing contact with companyId === null reuse prior fallback/name-only company
    const soloContact = ContactRecord.parse(
      await runtime.execute(
        "crm.contact.create",
        {
          displayName: "Solo Founder",
          email: "solo-repeat@gmail.com",
          companyId: null,
        },
        svcPrincipal,
        randomUUID(),
      ),
    );

    const deal1 = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "pricing",
          email: "solo-repeat@gmail.com",
          createDeal: true,
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(deal1.contactId, soloContact.id);
    assert.equal(deal1.companyCreated, true);
    assert.ok(deal1.companyId);

    // Repeat submission with createDeal: true reuses the same fallback company (zero duplicate "Lead: ..." companies)
    const deal2 = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "enterprise",
          email: "solo-repeat@gmail.com",
          createDeal: true,
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(deal2.contactId, soloContact.id);
    assert.equal(deal2.companyCreated, false);
    assert.equal(deal2.companyId, deal1.companyId);

    // Repeat name-only company submission on existing companyId=null contact reuses exact normalized company name
    const namedContact = ContactRecord.parse(
      await runtime.execute(
        "crm.contact.create",
        {
          displayName: "Studio Lead",
          email: "studio-repeat@gmail.com",
          companyId: null,
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    const named1 = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "contact",
          email: "studio-repeat@gmail.com",
          companyName: "Indie Studio",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(named1.companyCreated, true);
    assert.ok(named1.companyId);

    const named2 = CrmLeadIngestResult.parse(
      await runtime.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: randomUUID(),
          formSlug: "contact",
          email: "studio-repeat@gmail.com",
          companyName: "  indie studio ",
        },
        svcPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(named2.contactId, namedContact.id);
    assert.equal(named2.companyCreated, false);
    assert.equal(named2.companyId, named1.companyId);
  },
);
