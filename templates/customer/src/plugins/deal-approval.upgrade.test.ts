// Upgrade check: a platform whose plugin API has moved past the range a
// customer plugin declares must refuse to start and name the plugin, instead
// of running the plugin against a contract it was never tested with. Here the
// plugin claims "^0.3.0", which the current platform API no longer satisfies.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CompanyRecord,
  DealRecord,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { z } from "zod";
import { plugins, rolePermissions } from "../composition/server.ts";
import { dealApproval } from "./deal-approval.ts";

const staleApproval = {
  ...dealApproval,
  manifest: { ...dealApproval.manifest, apiVersion: "^0.3.0" },
};
const stalePlugins = plugins.map((plugin) =>
  plugin === dealApproval ? staleApproval : plugin,
);
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const incompatible = new RegExp(
  `plugin "deal-approval" requires API "${escape("^0.3.0")}", but the platform provides "${escape(PLUGIN_API_VERSION)}"`,
);

test("a plugin built for an older plugin API fails composition and names both versions", () => {
  assert.throws(() => composePlatform(stalePlugins), incompatible);
});

test(
  "the incompatible upgrade is refused before it touches stored records",
  skipWithoutDatabase(),
  async () => {
    const current = await createTestPlatform({ plugins, enableApps: ["crm"] });
    const { organizationId } = current;
    let dealId: string;
    try {
      const editor = await createMember(
        current.platform,
        organizationId,
        "editor",
        { rolePermissions },
      );
      const asEditor = call(current.platform, editor.principal);
      const company = CompanyRecord.parse(
        await asEditor("crm.company.create", { name: "Fictional company" }),
      );
      dealId = DealRecord.parse(
        await asEditor("crm.deal.create", {
          name: "Fictional renewal",
          companyId: company.id,
          valueMinor: 10000,
          currency: "USD",
          stage: "won",
          attributes: { "deal-approval.approved": true },
        }),
      ).id;
    } finally {
      await current.close();
    }

    await assert.rejects(
      createTestPlatform({ plugins: stalePlugins, organizationId }),
      incompatible,
    );

    const reopened = await createTestPlatform({ plugins, organizationId });
    try {
      const deals = z
        .array(DealRecord)
        .parse(
          await call(
            reopened.platform,
            servicePrincipal(organizationId, ["deal:read"]),
          )("crm.deal.list", {}),
        );
      assert.equal(
        deals.find((deal) => deal.id === dealId)?.attributes[
          "deal-approval.approved"
        ],
        true,
      );
    } finally {
      await reopened.close();
    }
  },
);
