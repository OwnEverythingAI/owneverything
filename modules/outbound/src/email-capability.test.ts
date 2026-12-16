import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  ActionClient,
  EmailSetupMailbox,
} from "@owneverything/core/web";
import { outboundEmailCapability } from "./email-capability.ts";

/* The capability talks to actions through the host's client; here a fake. */

const CONNECTION = "0b0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c11";
const SENDER = "1c0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c33";
const BOX = "2d0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c44";
const NOW = "2026-01-01T00:00:00.000Z";

const dns = (ok: boolean, errors: string[]) => ({
  ok,
  domain: "out1.example.test",
  checkedAt: NOW,
  spf: { ok, records: [], detail: null },
  dkim: { ok: true, records: [], detail: null },
  dmarc: { ok: true, records: [], detail: null },
  mx: { ok: true, records: [], detail: null },
  errors,
});

const mailboxFor = (address: string): EmailSetupMailbox => ({
  connectionId: CONNECTION,
  provider: "agentmail",
  inboxId: address,
  address,
  connectedByYou: true,
  webhookReady: true,
});

const sender = (address: string, overrides: Record<string, unknown> = {}) => ({
  id: SENDER,
  senderKey: `outbound:${address}`,
  module: "outbound",
  fromAddress: address,
  domain: address.slice(address.indexOf("@") + 1),
  mailLane: "outbound_1to1",
  providerKind: "agentmail",
  transport: "email.outbound",
  isRootDomain: false,
  dedicatedSecondaryDomain: false,
  status: "pending_dns",
  dailyCap: 10,
  rampStage: 1,
  sentCountTotal: 0,
  bouncedCountTotal: 0,
  complainedCountTotal: 0,
  dnsCheckedAt: null,
  dnsStatus: null,
  circuitBreakerReason: null,
  version: 1,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const box = (address: string, overrides: Record<string, unknown> = {}) => ({
  id: BOX,
  emailSenderId: SENDER,
  inboxMailboxId: null,
  label: "Alex",
  providerKind: "agentmail",
  fromAddress: address,
  domainNormalized: address.slice(address.indexOf("@") + 1),
  providerInboxId: address,
  hasApiKey: false,
  emailConnectionId: null,
  credentialVersion: 1,
  enabled: true,
  minSpacingSeconds: 180,
  lastSentAt: null,
  nextEligibleSendAt: null,
  version: 3,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

function client(
  state: {
    senders?: Record<string, unknown>[];
    boxes?: Record<string, unknown>[];
  },
  permissions = ["outbound:manage", "email:read", "email:manage"],
) {
  const senders = [...(state.senders ?? [])];
  const boxes = [...(state.boxes ?? [])];
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const actions: ActionClient = {
    permissions,
    async execute(name, raw) {
      const input = raw as Record<string, unknown>;
      calls.push({ name, input });
      if (name === "workspace.email.sender.list")
        return { rows: senders, nextAfter: null };
      if (name === "outbound.mailbox.list") return boxes;
      if (name === "workspace.email.sender.register") {
        const created = sender(String(input["fromAddress"]));
        senders.push(created);
        return created;
      }
      if (name === "outbound.mailbox.register") {
        const created = box(String(input["fromAddress"]), {
          emailConnectionId: input["emailConnectionId"],
        });
        boxes.push(created);
        return created;
      }
      if (name === "workspace.email.sender.verifyDns")
        return sender(String(senders[0]?.["fromAddress"]));
      return box(String(boxes[0]?.["fromAddress"]));
    },
  };
  const reads = ["workspace.email.sender.list", "outbound.mailbox.list"];
  return {
    actions,
    writes: () => calls.filter((call) => !reads.includes(call.name)),
  };
}

test("a fresh mailbox on a subdomain is wired in one go: sender, linked mailbox, DNS check", async () => {
  const address = "alex@out1.example.test";
  const { actions, writes } = client({});
  assert.deepEqual(
    await outboundEmailCapability.status(actions, mailboxFor(address)),
    { state: "off", checks: [] },
  );
  let asked = 0;
  await outboundEmailCapability.enable(actions, mailboxFor(address), {
    confirm: async () => {
      asked += 1;
      return true;
    },
  });
  // A subdomain needs no statement from anyone.
  assert.equal(asked, 0);
  assert.deepEqual(
    writes().map((call) => call.name),
    [
      "workspace.email.sender.register",
      "outbound.mailbox.register",
      "workspace.email.sender.verifyDns",
    ],
  );
  assert.deepEqual(writes()[0]?.input, {
    senderKey: `outbound:${address}`,
    module: "outbound",
    fromAddress: address,
    mailLane: "outbound_1to1",
    providerKind: "agentmail",
    transport: "email.outbound",
  });
  // No key travels: the mailbox points at the connection.
  assert.deepEqual(writes()[1]?.input, {
    emailSenderId: SENDER,
    label: address,
    providerKind: "agentmail",
    fromAddress: address,
    providerInboxId: address,
    emailConnectionId: CONNECTION,
  });
  const state = await outboundEmailCapability.status(actions, mailboxFor(address));
  assert.equal(state.state, "on");
  assert.equal(state.checks?.[0]?.id, "dns");
  assert.equal(state.checks?.[0]?.state, "pending");
  assert.equal(state.checks?.[0]?.action?.label, "Verify DNS");
});

test("sending without a webhook is shown for what it is", async () => {
  const address = "alex@out1.example.test";
  const { actions } = client({
    senders: [sender(address, { status: "active", dnsStatus: dns(true, []) })],
    boxes: [box(address, { emailConnectionId: CONNECTION })],
  });
  const state = await outboundEmailCapability.status(actions, {
    ...mailboxFor(address),
    webhookReady: false,
  });
  assert.equal(state.state, "on");
  assert.deepEqual(
    state.checks?.map((check) => [check.id, check.state]),
    [
      ["dns", "ok"],
      ["webhook", "pending"],
    ],
  );
});

test("a root domain is used only when a person says it is kept for outreach", async () => {
  const address = "alex@tryexample.com";
  const declined = client({});
  await assert.rejects(
    outboundEmailCapability.enable(declined.actions, mailboxFor(address), {
      confirm: async () => false,
    }),
    /root domain/,
  );
  // Without a way to ask, nothing is assumed.
  await assert.rejects(
    outboundEmailCapability.enable(declined.actions, mailboxFor(address), {}),
    /root domain/,
  );
  assert.equal(declined.writes().length, 0);

  const confirmed = client({});
  const requests: string[] = [];
  await outboundEmailCapability.enable(confirmed.actions, mailboxFor(address), {
    confirm: async (request) => {
      requests.push(request.title);
      return true;
    },
  });
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /tryexample\.com/);
  assert.equal(
    confirmed.writes()[0]?.input["dedicatedSecondaryDomain"],
    true,
  );
});

test("what already exists is reused: a sender is not registered twice and a mailbox is moved", async () => {
  const address = "alex@out1.example.test";
  const { actions, writes } = client({
    senders: [
      sender(address, {
        status: "active",
        dnsStatus: dns(true, []),
      }),
    ],
    boxes: [box(address, { hasApiKey: true })],
  });
  const before = await outboundEmailCapability.status(
    actions,
    mailboxFor(address),
  );
  assert.equal(before.state, "off");
  assert.match(before.detail ?? "", /own stored key/);
  assert.equal(before.checks?.[0]?.state, "ok");
  await outboundEmailCapability.enable(actions, mailboxFor(address), {});
  assert.deepEqual(writes(), [
    {
      name: "outbound.mailbox.update",
      input: {
        id: BOX,
        expectedVersion: 3,
        providerInboxId: address,
        emailConnectionId: CONNECTION,
      },
    },
  ]);
});

test("a mailbox linked to another inbox of the connection is not wired for this one", async () => {
  const address = "alex@out1.example.test";
  const { actions, writes } = client({
    senders: [sender(address, { status: "active", dnsStatus: dns(true, []) })],
    boxes: [
      box(address, { emailConnectionId: CONNECTION, providerInboxId: address }),
    ],
  });
  // The provider knows this address's inbox by its own ID.
  const mailbox = { ...mailboxFor(address), inboxId: "inbox_0001" };
  assert.equal(
    (await outboundEmailCapability.status(actions, mailbox)).state,
    "off",
  );
  await outboundEmailCapability.enable(actions, mailbox, {});
  assert.deepEqual(writes()[0]?.input, {
    id: BOX,
    expectedVersion: 3,
    providerInboxId: "inbox_0001",
    emailConnectionId: CONNECTION,
  });
});

test("failing DNS and a paused sender are shown, and only an owner is offered the fix", async () => {
  const address = "alex@out1.example.test";
  const failing = sender(address, {
    status: "paused_circuit_breaker",
    dnsStatus: dns(false, ["SPF record missing"]),
  });
  const linked = box(address, { emailConnectionId: CONNECTION });
  const owner = client({ senders: [failing], boxes: [linked] });
  const state = await outboundEmailCapability.status(
    owner.actions,
    mailboxFor(address),
  );
  assert.equal(state.state, "on");
  assert.deepEqual(
    state.checks?.map((check) => [check.id, check.state]),
    [
      ["dns", "failed"],
      ["sender", "failed"],
    ],
  );
  assert.equal(state.checks?.[0]?.detail, "SPF record missing");
  await state.checks?.[0]?.action?.run();
  assert.deepEqual(owner.writes()[0], {
    name: "workspace.email.sender.verifyDns",
    input: { id: SENDER, expectedVersion: 1 },
  });

  const editor = client({ senders: [failing], boxes: [linked] }, [
    "outbound:manage",
    "email:read",
  ]);
  const seen = await outboundEmailCapability.status(
    editor.actions,
    mailboxFor(address),
  );
  assert.equal(seen.checks?.[0]?.action, undefined);
  await assert.rejects(
    outboundEmailCapability.enable(editor.actions, mailboxFor(address), {}),
    /workspace owner/,
  );
});
