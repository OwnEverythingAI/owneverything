import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EmailConnectionView,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";
import type {
  EmailCapabilityState,
  WebEmailCapability,
  WebModule,
} from "@owneverything/core/web";
import {
  inboxOptions,
  isUnreachableOrigin,
  offeredCapabilities,
  providerDomain,
  setupOrder,
  setupPills,
} from "./email-setup-model.ts";

const capability = (
  id: string,
  permission: string,
  order?: number,
): WebEmailCapability => ({
  id,
  label: id,
  description: `${id} use`,
  permission,
  ...(order === undefined ? {} : { order }),
  status: async () => ({ state: "off" }),
  enable: async () => undefined,
});

function module(
  name: string,
  emailCapabilities?: readonly WebEmailCapability[],
): WebModule {
  const manifest: PluginManifest = {
    name,
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: [],
    publishes: [],
    subscribes: [],
    actions: [],
  };
  return {
    manifest,
    title: name,
    description: `${name} module`,
    component: () => null,
    ...(emailCapabilities ? { emailCapabilities } : {}),
  };
}

const modules = [
  module("projects"),
  module("outbound", [capability("outbound", "outbound:manage", 20)]),
  module("inbox", [capability("inbox", "inbox:manage", 10)]),
  // A customer plugin that is not a catalog app is always on.
  module("acme-crm-sync", [capability("acme", "acme:manage", 30)]),
];

test("the card lists every use a composed module offers, and says when its app is off", () => {
  const all = offeredCapabilities(
    modules,
    ["outbound", "inbox"],
    ["outbound:manage", "inbox:manage", "acme:manage"],
  );
  assert.deepEqual(
    all.map((entry) => [entry.capability.id, entry.appName, entry.appEnabled]),
    [
      ["inbox", "Inbox", true],
      ["outbound", "Outbound", true],
      ["acme", "acme-crm-sync", true],
    ],
  );

  // An app that is turned off is still listed: the card tells the person to
  // turn it on. Its permission cannot be held yet, so it is not required.
  const inboxOff = offeredCapabilities(
    modules,
    ["outbound"],
    ["outbound:manage", "acme:manage"],
  );
  assert.deepEqual(
    inboxOff.map((entry) => [entry.capability.id, entry.appEnabled]),
    [
      ["inbox", false],
      ["outbound", true],
      ["acme", true],
    ],
  );

  // A use whose app is on but whose permission the person lacks is not theirs.
  assert.deepEqual(
    offeredCapabilities(modules, ["outbound", "inbox"], ["inbox:manage"]).map(
      (entry) => entry.capability.id,
    ),
    ["inbox"],
  );
  assert.deepEqual(offeredCapabilities([module("projects")], [], []), []);
});

test("a page's own use is shown first, but uses are still wired in their own order", () => {
  const offered = offeredCapabilities(
    modules,
    ["outbound", "inbox"],
    ["outbound:manage", "inbox:manage", "acme:manage"],
    "outbound",
  );
  assert.deepEqual(
    offered.map((entry) => entry.capability.id),
    ["outbound", "inbox", "acme"],
  );
  // Reply intake is wired before sending whatever the page focuses on.
  assert.deepEqual(
    setupOrder(offered).map((entry) => entry.capability.id),
    ["inbox", "outbound", "acme"],
  );
});

const connection = (
  overrides: Partial<EmailConnectionView> = {},
): EmailConnectionView =>
  EmailConnectionView.parse({
    id: "0b0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c11",
    provider: "agentmail",
    label: "AgentMail",
    status: "active",
    hasApiKey: true,
    hasWebhookSecret: false,
    webhookMode: null,
    webhookEventTypes: [],
    webhookUrl: null,
    webhookPath: "/webhooks/email/agentmail/0b0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c11",
    webhookVerifiedAt: null,
    connectedByYou: true,
    discovery: {
      inboxes: {
        status: "ok",
        code: null,
        truncated: false,
        items: [
          {
            inboxId: "sales@outreach.example.test",
            email: "sales@outreach.example.test",
            displayName: "Sales",
          },
          { inboxId: "inbox_456def", email: null, displayName: null },
        ],
      },
      domains: {
        status: "ok",
        code: null,
        truncated: false,
        items: [
          {
            domainId: "dom_1",
            domain: "outreach.example.test",
            status: "pending",
            missingRecords: 2,
          },
        ],
      },
    },
    discoveredAt: "2026-01-01T00:00:00.000Z",
    lastErrorCode: null,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });

test("the pills say only what was observed", () => {
  const labels = (
    view: EmailConnectionView | null,
    states: (EmailCapabilityState | undefined)[] = [],
  ) => setupPills(view, states).map((pill) => `${pill.label}:${pill.tone}`);

  assert.deepEqual(labels(null), ["No provider connected:neutral"]);
  assert.deepEqual(labels(connection()), [
    "Provider connected:success",
    "Webhook not set up:warn",
  ]);
  // A saved secret is a registered webhook, not a working one.
  assert.deepEqual(labels(connection({ hasWebhookSecret: true })), [
    "Provider connected:success",
    "Webhook registered:accent",
  ]);
  assert.deepEqual(
    labels(
      connection({
        hasWebhookSecret: true,
        webhookVerifiedAt: "2026-01-02T00:00:00.000Z",
      }),
    ),
    ["Provider connected:success", "Webhook active:success"],
  );
  assert.deepEqual(labels(connection({ status: "error" }))[0], "Provider key refused:danger");

  // DNS appears only when a use reports it, and one failure outweighs a pass.
  const dns = (state: "ok" | "pending" | "failed"): EmailCapabilityState => ({
    state: "on",
    checks: [{ id: "dns", label: "DNS", state }],
  });
  assert.equal(labels(connection(), [dns("ok")])[2], "DNS verified:success");
  assert.equal(labels(connection(), [dns("pending"), undefined])[2], "DNS not verified:warn");
  assert.equal(labels(connection(), [dns("ok"), dns("failed")])[2], "DNS failing:danger");
  assert.equal(
    labels(connection(), [
      { state: "on", checks: [{ id: "sender", label: "Sender", state: "failed" }] },
    ]).length,
    2,
  );
});

test("inboxes become choices, and the provider's word on a domain is found by address", () => {
  assert.deepEqual(inboxOptions(connection()), [
    {
      inboxId: "sales@outreach.example.test",
      address: "sales@outreach.example.test",
      label: "sales@outreach.example.test (Sales)",
    },
    { inboxId: "inbox_456def", address: null, label: "inbox_456def" },
  ]);
  assert.deepEqual(inboxOptions(connection({ discovery: null })), []);
  assert.equal(
    providerDomain(connection(), "Sales@Outreach.Example.test")?.missingRecords,
    2,
  );
  assert.equal(providerDomain(connection(), "sales@elsewhere.test"), null);
});

test("an address a provider cannot reach is recognized", () => {
  for (const origin of [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "https://localhost",
    "https://app.localhost",
    "http://app.example.test",
    "https://192.168.1.4",
    "https://10.0.0.5:8443",
    "",
    "not a url",
  ])
    assert.equal(isUnreachableOrigin(origin), true, origin);
  assert.equal(isUnreachableOrigin("https://app.example.test"), false);
});
