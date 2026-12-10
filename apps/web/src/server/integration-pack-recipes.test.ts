import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  BUNDLED_INTEGRATION_PACKS,
  type ExternalDynamicEventSchema,
  type ExternalToolDescriptor,
} from "@owneverything/contracts";
import {
  automationDraftFromStarterRecipe,
  buildCatalog,
  checkAutomation,
} from "@owneverything/mod-automations/server";
import { buildReferenceSurface } from "../api-surface/reference.ts";

/**
 * A recipe may leave a required input for the member to fill in the editor
 * (a project to put the task in). Anything else the editor would flag is a
 * broken recipe.
 */
const MEMBER_FILLS_IN = /^Required input \w+ is not mapped$/;

test("bundled pack automation recipes resolve against the default composition", async () => {
  // No database: the reference surface describes every action's input schema.
  const surface = await buildReferenceSurface();
  const described = Object.entries(surface.actions).map(([name, action]) => ({
    name,
    description: "",
    permission: action.permission,
    mutation: action.mutation,
    inputSchema: action.input,
  }));

  let checked = 0;
  for (const pack of Object.values(BUNDLED_INTEGRATION_PACKS)) {
    const appId = randomUUID();
    const events: ExternalDynamicEventSchema[] = (
      pack.inbound?.webhooks ?? []
    ).flatMap((webhook) =>
      webhook.events.map((event) => ({
        eventType: `ext.${pack.id}.${event.eventSlug}`,
        appSlug: pack.id,
        eventSlug: event.eventSlug,
        fields: Object.entries(event.extract).map(([name, field]) => ({
          name,
          type: field.type,
        })),
      })),
    );
    const externalTools: ExternalToolDescriptor[] = (
      pack.outbound?.httpTools ?? []
    ).map((tool) => ({
      appId,
      appSlug: pack.id,
      appName: pack.name,
      toolName: tool.name,
      canonicalName: `ext.${pack.id}.${tool.name}`,
      mcpName: `ext_${pack.id}_${tool.name}`,
      description: tool.description,
      source: "http",
      riskTier: tool.riskTier,
      defaultApproval: tool.defaultApproval ?? "auto",
      inputSchema: tool.inputSchema,
    }));
    const catalog = buildCatalog(described, [], [], { events, externalTools });

    for (const recipe of pack.starterRecipes ?? []) {
      if (recipe.kind !== "automation") continue;
      checked += 1;
      const where = `${pack.id} recipe "${recipe.id}"`;
      const check = checkAutomation(
        automationDraftFromStarterRecipe(recipe),
        catalog,
      );
      assert.equal(check.event.resolved, true, `${where}: event`);
      assert.equal(check.action.resolved, true, `${where}: action`);
      assert.deepEqual(
        check.issues.filter((issue) => !MEMBER_FILLS_IN.test(issue)),
        [],
        where,
      );
    }
  }
  assert.ok(checked >= 4, "expected the bundled automation recipes to be checked");
});
