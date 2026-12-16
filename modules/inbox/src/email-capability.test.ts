import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  ActionClient,
  EmailSetupMailbox,
} from "@owneverything/core/web";
import { inboxEmailCapability } from "./email-capability.ts";

/* The capability talks to actions through the host's client; here a fake. */

const CONNECTION = "0b0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c11";
const mailbox: EmailSetupMailbox = {
  connectionId: CONNECTION,
  provider: "agentmail",
  inboxId: "Sales@Outreach.Example.test",
  address: "sales@outreach.example.test",
  connectedByYou: true,
  webhookReady: true,
};

const row = (overrides: Record<string, unknown>) => ({
  id: "5a0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c22",
  ownerId: "me",
  name: "Sales",
  email: "sales@outreach.example.test",
  memberIds: [],
  version: 4,
  enabled: true,
  connected: true,
  canManage: true,
  lastSyncedAt: null,
  error: null,
  syncRequested: false,
  captureSince: "2026-01-01T00:00:00.000Z",
  provider: "agentmail",
  outboundProvider: "agentmail",
  providerInboxId: "sales@outreach.example.test",
  aliases: [],
  hasWebhookSecret: false,
  hasApiKey: false,
  emailConnectionId: null,
  ...overrides,
});

function client(rows: Record<string, unknown>[]) {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const actions: ActionClient = {
    permissions: ["inbox:manage"],
    async execute(name, input) {
      calls.push({ name, input: input as Record<string, unknown> });
      if (name === "inbox.setup.get")
        return { configured: false, webhookConfigured: true, mailboxes: rows };
      return { id: "5a0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c22", version: 5 };
    },
  };
  return {
    actions,
    writes: () => calls.filter((call) => call.name !== "inbox.setup.get"),
  };
}

test("a mailbox linked to the connection for this inbox is on, whatever the letter case", async () => {
  const { actions, writes } = client([
    row({ emailConnectionId: CONNECTION }),
  ]);
  const state = await inboxEmailCapability.status(actions, mailbox);
  assert.equal(state.state, "on");
  assert.match(state.detail ?? "", /Sales/);
  // Already wired: setting it up again changes nothing.
  await inboxEmailCapability.enable(actions, mailbox, {});
  assert.equal(writes().length, 0);
});

test("someone who did not supply the account's key cannot receive its mail", async () => {
  const { actions } = client([]);
  const state = await inboxEmailCapability.status(actions, {
    ...mailbox,
    connectedByYou: false,
  });
  assert.equal(state.state, "blocked");
  assert.match(state.detail ?? "", /private/);
});

test("a mailbox is not moved before the connection's webhook exists", async () => {
  // Linking erases the mailbox's own signing secret: without a webhook on the
  // connection, a working mailbox would go silent.
  const { actions } = client([row({ hasWebhookSecret: true, hasApiKey: true })]);
  const state = await inboxEmailCapability.status(actions, {
    ...mailbox,
    webhookReady: false,
  });
  assert.equal(state.state, "blocked");
  assert.match(state.detail ?? "", /webhook first/);
});

test("a new mailbox is created linked, with no secret of its own", async () => {
  const { actions, writes } = client([
    // Another address, and a mailbox for this address the person cannot manage.
    row({ email: "other@outreach.example.test", providerInboxId: "other" }),
    row({ canManage: false }),
  ]);
  assert.deepEqual(await inboxEmailCapability.status(actions, mailbox), {
    state: "off",
  });
  await inboxEmailCapability.enable(actions, mailbox, {});
  assert.deepEqual(writes(), [
    {
      name: "inbox.mailbox.configureWebhook",
      input: {
        name: "sales@outreach.example.test",
        provider: "agentmail",
        email: "sales@outreach.example.test",
        providerInboxId: "Sales@Outreach.Example.test",
        emailConnectionId: CONNECTION,
      },
    },
  ]);
});

test("a mailbox the person already runs for the address is moved, not duplicated", async () => {
  const { actions, writes } = client([
    row({ name: "Founders", hasApiKey: true, hasWebhookSecret: true }),
  ]);
  const state = await inboxEmailCapability.status(actions, mailbox);
  assert.equal(state.state, "off");
  assert.match(state.detail ?? "", /Founders.*moves it/);
  await inboxEmailCapability.enable(actions, mailbox, {});
  assert.deepEqual(writes()[0]?.input, {
    id: "5a0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c22",
    expectedVersion: 4,
    name: "Founders",
    provider: "agentmail",
    email: "sales@outreach.example.test",
    providerInboxId: "Sales@Outreach.Example.test",
    emailConnectionId: CONNECTION,
  });
});
