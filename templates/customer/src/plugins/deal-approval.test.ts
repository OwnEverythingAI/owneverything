// Contract test: runs this repository's composition through the real platform
// runtime. Run it after every platform upgrade. Database tests skip without
// DATABASE_URL; point it at a disposable database:
//   DATABASE_URL=postgres://.../owneverything_test pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { CompanyRecord, DealRecord } from "@owneverything/contracts";
import {
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { plugins, rolePermissions } from "../composition/server.ts";

test("the composition installs against the current platform API", async () => {
  // Never connects. Installing fails on an incompatible apiVersion, a renamed
  // override target, or a duplicate override.
  const platform = composePlatform(plugins);
  try {
    for (const action of ["crm.deal.create", "crm.deal.update"])
      assert.equal(
        platform.actions.describe().find((a) => a.name === action)?.override,
        "deal-approval",
        `${action} is still available and overridden`,
      );
  } finally {
    await platform.close();
  }
});

test(
  "deal approval is enforced through real persisted actions",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins,
      enableApps: ["crm"],
    });
    try {
      // Members get the permissions of this repository's real role map.
      const editor = await createMember(platform, organizationId, "editor", {
        rolePermissions,
      });
      const viewer = await createMember(platform, organizationId, "viewer", {
        rolePermissions,
      });
      const asEditor = call(platform, editor.principal);
      const company = CompanyRecord.parse(
        await asEditor("crm.company.create", { name: "Fictional company" }),
      );
      const deal = {
        name: "Fictional renewal",
        companyId: company.id,
        valueMinor: 10000,
        currency: "USD",
        stage: "won",
      };
      await expectActionError(
        asEditor("crm.deal.create", deal),
        "INVALID_INPUT",
        /Approve/,
      );
      const approved = DealRecord.parse(
        await asEditor("crm.deal.create", {
          ...deal,
          attributes: { "deal-approval.approved": true },
        }),
      );
      assert.equal(approved.stage, "won");
      // The attribute schema rejects a non-boolean value.
      await assert.rejects(
        asEditor("crm.deal.create", {
          ...deal,
          attributes: { "deal-approval.approved": "yes" },
        }),
      );
      const { version, ...fields } = approved;
      await expectActionError(
        asEditor("crm.deal.update", {
          ...fields,
          expectedVersion: version,
          attributes: {},
        }),
        "INVALID_INPUT",
        /Approve/,
      );
      await expectActionError(
        call(platform, viewer.principal)("crm.deal.create", deal),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);

test(
  "deal approval handles partial-patch crm.deal.update calls cleanly",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins,
      enableApps: ["crm"],
    });
    try {
      const editor = await createMember(platform, organizationId, "editor", {
        rolePermissions,
      });
      const asEditor = call(platform, editor.principal);
      const company = CompanyRecord.parse(
        await asEditor("crm.company.create", { name: "Partial Co" }),
      );
      const openDeal = DealRecord.parse(
        await asEditor("crm.deal.create", {
          name: "Partial renewal",
          companyId: company.id,
          valueMinor: 25000,
          currency: "USD",
          stage: "proposal",
        }),
      );
      // Partial update to valueMinor without stage passes cleanly
      const repriced = DealRecord.parse(
        await asEditor("crm.deal.update", {
          id: openDeal.id,
          expectedVersion: openDeal.version,
          valueMinor: 30000,
        }),
      );
      assert.equal(repriced.valueMinor, 30000);
      assert.equal(repriced.stage, "proposal");
      // Partial update marking stage/stageKey won without approval rejects
      await expectActionError(
        asEditor("crm.deal.update", {
          id: openDeal.id,
          expectedVersion: repriced.version,
          stage: "won",
        }),
        "INVALID_INPUT",
        /Approve/,
      );
      await expectActionError(
        asEditor("crm.deal.update", {
          id: openDeal.id,
          expectedVersion: repriced.version,
          stageKey: "won",
        }),
        "INVALID_INPUT",
        /Approve/,
      );
      // Partial update marking stage won with approval succeeds and keeps omitted fields
      const won = DealRecord.parse(
        await asEditor("crm.deal.update", {
          id: openDeal.id,
          expectedVersion: repriced.version,
          stage: "won",
          attributes: { "deal-approval.approved": true },
        }),
      );
      assert.equal(won.stage, "won");
      assert.equal(won.name, "Partial renewal");
      assert.equal(won.valueMinor, 30000);
    } finally {
      await close();
    }
  },
);
