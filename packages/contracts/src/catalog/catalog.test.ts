import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  BUNDLED_INTEGRATION_CATALOG,
  BUNDLED_INTEGRATION_PACK_JSON,
  BUNDLED_INTEGRATION_PACKS,
  ExternalAppDeployBlueprint,
  ExternalAppManifest,
  IntegrationCatalogIndex,
  OpenIntegrationPackV2,
  effectiveHttpToolRiskTier,
  getBundledIntegrationPack,
  isIntegrationPackV2,
} from "../index.ts";

const EXPECTED_PACK_IDS = [
  "documenso",
  "calcom",
  "listmonk",
  "posthog",
  "formbricks",
  "n8n",
  "umami",
  "instantly",
] as const;

const DEPLOYABLE_PACK_IDS = [
  "documenso",
  "listmonk",
  "formbricks",
  "umami",
] as const;

test("all 8 curated starter packs parse cleanly as OpenIntegrationPackV2 and ExternalAppManifest", () => {
  assert.deepEqual(
    Object.keys(BUNDLED_INTEGRATION_PACKS).sort(),
    [...EXPECTED_PACK_IDS].sort(),
  );

  for (const id of EXPECTED_PACK_IDS) {
    const pack = getBundledIntegrationPack(id);
    assert.ok(pack, `Expected bundled pack "${id}"`);
    assert.equal(pack.id, id);
    assert.equal(pack.schemaVersion, 2);
    assert.equal(pack.trustTier, "curated");

    const rawJson = BUNDLED_INTEGRATION_PACK_JSON[id];
    assert.equal(typeof rawJson, "string");

    const parsedV2 = OpenIntegrationPackV2.parse(JSON.parse(rawJson!));
    assert.equal(parsedV2.id, id);

    const parsedManifest = ExternalAppManifest.parse(JSON.parse(rawJson!));
    assert.equal(isIntegrationPackV2(parsedManifest), true);
    assert.equal(parsedManifest.id, id);
  }

  assert.equal(getBundledIntegrationPack("unknown-pack"), null);
  assert.equal(getBundledIntegrationPack("toString"), null);
  assert.equal(getBundledIntegrationPack("__proto__"), null);
});

test("BUNDLED_INTEGRATION_CATALOG validates and every sha256 matches BUNDLED_INTEGRATION_PACK_JSON byte-for-byte", () => {
  const catalog = IntegrationCatalogIndex.parse(BUNDLED_INTEGRATION_CATALOG);
  assert.equal(catalog.schemaVersion, 1);
  assert.equal(catalog.entries.length, EXPECTED_PACK_IDS.length);

  for (const entry of catalog.entries) {
    const rawJson = BUNDLED_INTEGRATION_PACK_JSON[entry.id];
    assert.ok(rawJson, `Missing canonical JSON for "${entry.id}"`);
    const expectedSha = createHash("sha256")
      .update(rawJson, "utf8")
      .digest("hex");
    assert.equal(
      entry.sha256,
      expectedSha,
      `SHA-256 mismatch for "${entry.id}"`,
    );
    assert.equal(entry.schemaVersion, 2);
    assert.equal(entry.trustTier, "curated");

    const pack = getBundledIntegrationPack(entry.id);
    assert.ok(pack);
    assert.equal(entry.name, pack.name);
    assert.equal(entry.version, pack.version);
    assert.equal(entry.ssoSupport, pack.ssoSupport);
    assert.equal(entry.hasDeployBlueprint, pack.deploy !== undefined);
  }
});

test("curated packs enforce ADR 0072 verifiedRead, defaultApproval, MCP/HTTP capabilities, and cover all 5 verifier presets", () => {
  const documenso = getBundledIntegrationPack("documenso")!;
  const calcom = getBundledIntegrationPack("calcom")!;
  const listmonk = getBundledIntegrationPack("listmonk")!;
  const posthog = getBundledIntegrationPack("posthog")!;
  const formbricks = getBundledIntegrationPack("formbricks")!;
  const n8n = getBundledIntegrationPack("n8n")!;

  // PostHog run_query is an audited curated POST read (ADR 0072)
  const runQuery = posthog.outbound?.httpTools?.find(
    (tool) => tool.name === "run_query",
  );
  assert.ok(runQuery);
  assert.equal(runQuery.request.method, "POST");
  assert.equal(runQuery.verifiedRead, true);
  assert.equal(effectiveHttpToolRiskTier(runQuery, posthog.trustTier), "read");
  // Same tool in an untrusted custom pack still hits the structural risk floor
  assert.equal(
    effectiveHttpToolRiskTier(runQuery, "custom", false),
    "external_effect",
  );

  // High-blast-radius external sends default to always_approve
  const sendEnvelope = documenso.outbound?.httpTools?.find(
    (tool) => tool.name === "send_envelope",
  );
  assert.ok(sendEnvelope);
  assert.equal(sendEnvelope.defaultApproval, "always_approve");
  assert.equal(sendEnvelope.link?.module, "crm");
  assert.equal(sendEnvelope.link?.recordType, "deal");
  assert.equal(sendEnvelope.link?.externalType, "envelope");

  const sendCampaign = listmonk.outbound?.httpTools?.find(
    (tool) => tool.name === "send_campaign",
  );
  assert.ok(sendCampaign);
  assert.equal(sendCampaign.defaultApproval, "always_approve");

  const cancelBooking = calcom.outbound?.httpTools?.find(
    (tool) => tool.name === "cancel_booking",
  );
  assert.ok(cancelBooking);
  assert.equal(cancelBooking.defaultApproval, "always_approve");

  const createWebhook = formbricks.outbound?.httpTools?.find(
    (tool) => tool.name === "create_webhook",
  );
  assert.ok(createWebhook);
  assert.equal(createWebhook.defaultApproval, "always_approve");

  const triggerWebhook = n8n.outbound?.httpTools?.find(
    (tool) => tool.name === "trigger_webhook",
  );
  assert.ok(triggerWebhook);
  assert.equal(triggerWebhook.defaultApproval, "always_approve");
  assert.equal(n8n.outbound?.mcpServer?.path, "/mcp");

  // Starter recipes are always disabled by default
  for (const pack of Object.values(BUNDLED_INTEGRATION_PACKS)) {
    for (const recipe of pack.starterRecipes ?? []) {
      assert.equal(recipe.enabledByDefault, false);
    }
  }

  // All 5 ADR 0070 inbound webhook verifier presets are covered across the 6 packs
  const verifierKinds = new Set<string>();
  for (const pack of Object.values(BUNDLED_INTEGRATION_PACKS)) {
    for (const webhook of pack.inbound?.webhooks ?? []) {
      verifierKinds.add(webhook.verifier.kind);
    }
  }
  assert.deepEqual(
    [...verifierKinds].sort(),
    [
      "bearer_token",
      "header_secret",
      "hmac_sha256_hex",
      "hmac_timestamp_v1",
      "standard_webhooks_svix",
    ],
  );
});

test("Class A curated packs ship digest-pinned, license-safe deploy blueprints and catalog hasDeployBlueprint flags", () => {
  const allowedLicenses = new Set(["MIT", "Apache-2.0", "AGPL-3.0-only"]);
  const digestPinRegex = /^[^\s@]+@sha256:[a-f0-9]{64}$/;

  const catalogDeployableIds = BUNDLED_INTEGRATION_CATALOG.entries
    .filter((entry) => entry.hasDeployBlueprint === true)
    .map((entry) => entry.id)
    .sort();
  assert.deepEqual(catalogDeployableIds, [...DEPLOYABLE_PACK_IDS].sort());

  for (const id of DEPLOYABLE_PACK_IDS) {
    const pack = getBundledIntegrationPack(id);
    assert.ok(pack?.deploy, `Expected deploy blueprint on "${id}"`);
    const parsed = ExternalAppDeployBlueprint.parse(pack.deploy);
    assert.match(parsed.image, digestPinRegex);
    assert.ok(allowedLicenses.has(parsed.licenseSpdx));
    assert.ok(parsed.postgres, `Expected Postgres requirement on "${id}"`);
  }

  const listmonk = getBundledIntegrationPack("listmonk")!;
  assert.equal(listmonk.deploy?.port, 9000);
  assert.equal(listmonk.deploy?.healthPath, "/health");
  assert.equal(listmonk.deploy?.bootstrap?.kind, "command");
  assert.deepEqual(listmonk.deploy?.bootstrap?.command, [
    "./listmonk",
    "--install",
    "--idempotent",
    "--yes",
  ]);

  const umami = getBundledIntegrationPack("umami")!;
  assert.equal(umami.deploy?.licenseSpdx, "MIT");
  assert.equal(umami.deploy?.port, 3000);
  assert.equal(umami.deploy?.healthPath, "/api/heartbeat");
  assert.ok((umami.outbound?.httpTools?.length ?? 0) >= 3);
  for (const tool of umami.outbound?.httpTools ?? []) {
    assert.equal(effectiveHttpToolRiskTier(tool, umami.trustTier), "read");
  }
});

test("no curated webhook with several events keys deliveries on a field of the object the events are about", () => {
  // Deduplication is unique per workspace, app and delivery key. A webhook
  // that takes that key from the object (a booking uid, a document id) accepts
  // the first event for the object and drops every later one as a duplicate.
  // So when a webhook declares more than one event, its delivery id must not
  // be a path any event extracts or links by. A vendor without a per-delivery
  // id names a field its payload does not carry, and the key falls back to a
  // hash of the raw body. A webhook with one event cannot collide this way.
  const objectPaths = (
    webhook: NonNullable<
      NonNullable<(typeof BUNDLED_INTEGRATION_PACKS)[string]["inbound"]>["webhooks"]
    >[number],
  ) =>
    webhook.events.flatMap((event) => [
      ...Object.values(event.extract).map((field) => field.path),
      ...[...(event.updateLink?.externalId ?? "").matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)]
        .map((match) => match[1]!)
        .filter((expr) => !expr.startsWith("extract.")),
    ]);

  const checked: string[] = [];
  for (const pack of Object.values(BUNDLED_INTEGRATION_PACKS)) {
    for (const webhook of pack.inbound?.webhooks ?? []) {
      if (webhook.events.length < 2) continue;
      checked.push(pack.id);
      assert.ok(
        !objectPaths(webhook).includes(webhook.deliveryIdPath),
        `${pack.id} webhook "${webhook.id}" takes its delivery id from ${webhook.deliveryIdPath}, a field of the object its events are about`,
      );
    }
  }
  assert.deepEqual(checked.sort(), ["calcom", "documenso", "instantly"]);

  // The guard catches the pack as first shipped.
  const calcom = structuredClone(getBundledIntegrationPack("calcom")!);
  const bookings = calcom.inbound!.webhooks![0]!;
  assert.ok(objectPaths(bookings).includes("payload.uid"));
  // Documenso's `id` is not a field of the document: its payload has no
  // top-level `id`, so the key already falls back to the body hash.
  const documenso = getBundledIntegrationPack("documenso")!.inbound!.webhooks![0]!;
  assert.equal(documenso.deliveryIdPath, "id");
  assert.ok(!objectPaths(documenso).includes("id"));
});
