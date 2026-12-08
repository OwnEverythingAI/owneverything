import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  CompanyRecord,
  ContactRecord,
  DealRecord,
  CompanySearchPage,
  ContactSearchPage,
  DealSearchPage,
} from "@owneverything/contracts";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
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

test(
  "CRM server queries paginate matching rows, scope tenants and membership, and protect related names",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [crm],
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const viewer = await createMember(platform, organizationId, "viewer");
      const foreign = await createMember(platform, randomUUID(), "owner");
      await enableApps(platform, foreign.principal.organizationId, ["crm"]);
      const run = call(platform, owner.principal);
      const read = call(platform, viewer.principal);
      const company = CompanyRecord.parse(
        await run("crm.company.create", {
          name: "Confidential company needle",
          attributes: {},
        }),
      );
      const other = CompanyRecord.parse(
        await run("crm.company.create", {
          name: "Another company",
          attributes: {},
        }),
      );
      const contact = ContactRecord.parse(
        await run("crm.contact.create", {
          displayName: "Confidential person needle",
          email: "lookup@example.test",
          companyId: company.id,
          attributes: {},
        }),
      );
      const foreignCompany = CompanyRecord.parse(
        await call(platform, foreign.principal)("crm.company.create", {
          name: company.name,
          attributes: {},
        }),
      );
      const ids: string[] = [];
      for (let n = 0; n < 7; n++) {
        const deal = DealRecord.parse(
          await run("crm.deal.create", {
            name: `Annual renewal ${n}`,
            companyId: company.id,
            contactId: contact.id,
            stage: n < 5 ? "qualified" : "discovery",
            valueMinor: 120000,
            currency: "USD",
            attributes: {},
          }),
        );
        if (n < 5) ids.push(deal.id);
      }
      await run("crm.deal.create", {
        name: "Annual renewal unrelated",
        companyId: other.id,
        stage: "qualified",
        valueMinor: 0,
        currency: "USD",
        attributes: {},
      });
      const seen: string[] = [];
      let after: string | undefined;
      do {
        const page = DealSearchPage.parse(
          await read("crm.deal.search", {
            query: "ANNUAL RENEWAL",
            companyId: company.id,
            stage: "qualified",
            limit: 2,
            ...(after ? { after } : {}),
          }),
        );
        assert.ok(
          page.rows.every(
            (row) =>
              row.companyName === company.name &&
              row.contactName === contact.displayName,
          ),
        );
        seen.push(...page.rows.map((row) => row.id));
        after = page.nextCursor ?? undefined;
      } while (after);
      assert.deepEqual(seen, ids.sort());
      assert.equal(
        CompanySearchPage.parse(
          await read("crm.company.search", { query: "company needle" }),
        ).rows.length,
        1,
      );
      assert.equal(
        ContactSearchPage.parse(
          await read("crm.contact.search", {
            query: "lookup@",
            companyId: company.id,
          }),
        ).rows[0]?.id,
        contact.id,
      );
      assert.equal(
        ContactSearchPage.parse(
          await read("crm.contact.search", {
            query: "lookup@",
            companyId: other.id,
          }),
        ).rows.length,
        0,
      );
      assert.equal(
        DealSearchPage.parse(
          await read("crm.deal.search", { query: company.name }),
        ).rows.length,
        7,
      );
      assert.equal(
        DealSearchPage.parse(
          await read("crm.deal.search", { query: contact.displayName }),
        ).rows.length,
        7,
      );
      const limitedDeals = call(platform, {
        ...viewer.principal,
        permissions: ["deal:read"],
      });
      const limitedContacts = call(platform, {
        ...viewer.principal,
        permissions: ["person:read"],
      });
      for (const query of [company.name, contact.displayName])
        assert.deepEqual(
          DealSearchPage.parse(await limitedDeals("crm.deal.search", { query }))
            .rows,
          [],
        );
      const hiddenNames = DealSearchPage.parse(
        await limitedDeals("crm.deal.search", { query: "Annual renewal" }),
      );
      assert.ok(
        hiddenNames.rows.every(
          (row) => row.companyName === null && row.contactName === null,
        ),
      );
      assert.deepEqual(
        ContactSearchPage.parse(
          await limitedContacts("crm.contact.search", { query: company.name }),
        ).rows,
        [],
      );
      assert.equal(
        ContactSearchPage.parse(
          await limitedContacts("crm.contact.search", {
            query: contact.displayName,
          }),
        ).rows[0]?.companyName,
        null,
      );
      for (const entity of ["company", "contact", "deal"]) {
        await expectActionError(
          read(`crm.${entity}.get`, { id: randomUUID() }),
          "NOT_FOUND",
        );
        await expectActionError(
          call(platform, { ...viewer.principal, permissions: [] })(
            `crm.${entity}.search`,
            {},
          ),
          "FORBIDDEN",
        );
      }
      await expectActionError(
        read("crm.company.get", { id: foreignCompany.id }),
        "NOT_FOUND",
      );
      assert.equal(
        CompanyRecord.parse(await read("crm.company.get", { id: company.id }))
          .name,
        company.name,
      );
      assert.equal(
        ContactRecord.parse(await read("crm.contact.get", { id: contact.id }))
          .id,
        contact.id,
      );
      assert.equal(
        DealRecord.parse(await read("crm.deal.get", { id: ids[0] })).id,
        ids[0],
      );
      for (const query of ["%", "_", "\\"])
        assert.deepEqual(
          CompanySearchPage.parse(await read("crm.company.search", { query }))
            .rows,
          [],
        );
      await run("crm.company.create", {
        name: "Literal 50%_\\ customer",
        attributes: {},
      });
      assert.equal(
        CompanySearchPage.parse(
          await read("crm.company.search", { query: "50%_\\" }),
        ).rows.length,
        1,
      );
      await expectActionError(
        call(platform, agentPrincipal(organizationId, ["customer:read"]))(
          "crm.company.search",
          {},
        ),
        "FORBIDDEN",
      );
      assert.equal(
        CompanySearchPage.parse(
          await call(
            platform,
            servicePrincipal(organizationId, ["customer:read"]),
          )("crm.company.search", { query: company.name }),
        ).rows.length,
        1,
      );
      await setMembership(platform.db, organizationId, viewer.userId, null);
      await expectActionError(read("crm.deal.search", {}), "FORBIDDEN");
      await expectActionError(
        read("crm.company.get", { id: company.id }),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);
