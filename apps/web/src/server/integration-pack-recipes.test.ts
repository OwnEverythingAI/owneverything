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
 * The required inputs each recipe leaves for the member to fill in the editor
 * (a project to put the task in). A recipe not listed here is not expected,
 * and anything else the editor would flag is a broken recipe.
 */
const MEMBER_FILLS_IN: Record<string, readonly string[]> = {
  "calcom:calcom-booking-prep-task": ["projectId"],
  "documenso:documenso-signed-onboarding-task": ["projectId"],
  "formbricks:formbricks-feedback-triage": [],
  "instantly:instantly-interested-follow-up-task": ["projectId"],
  "listmonk:listmonk-bounce-review-task": ["projectId"],
};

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

  const checked: string[] = [];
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
      const name = `${pack.id}:${recipe.id}`;
      checked.push(name);
      const expected = MEMBER_FILLS_IN[name];
      assert.ok(expected, `${name} is not listed in MEMBER_FILLS_IN`);
      const check = checkAutomation(
        automationDraftFromStarterRecipe(recipe),
        catalog,
      );
      assert.equal(check.event.resolved, true, `${name}: event`);
      assert.equal(check.action.resolved, true, `${name}: action`);
      // Exactly the inputs named above are unmapped, and nothing else is wrong.
      assert.deepEqual(
        [...check.issues].sort(),
        expected.map((input) => `Required input ${input} is not mapped`).sort(),
        name,
      );
    }
  }
  assert.deepEqual(checked.sort(), Object.keys(MEMBER_FILLS_IN).sort());
});
