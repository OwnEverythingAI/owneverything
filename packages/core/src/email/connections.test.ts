import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  EMAIL_CONNECTION_WEBHOOK_EVENTS,
  EmailConnectionAgentMailPort,
  EmailConnectionView,
  PLUGIN_API_VERSION,
  ProvisionEmailConnectionWebhookResult,
  type EmailConnectionFailureCode,
  type EmailConnectionProvider,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  createDb,
  describeEmailConnection,
  emailConnectionWebhookUrl,
  isConnectionInbox,
  markEmailConnectionWebhookVerified,
  migrateCore,
  readEmailConnectionApiKey,
  readEmailConnectionWebhookSecret,
  workspaceEmailConnections,
  type Db,
  type Principal,
} from "../index.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { actionReceipts } from "../db/records.ts";
import { workspacePlugin } from "../workspace/plugin.ts";

/*
 * No test here reaches a mail provider. The provider is a fake adapter on the
 * `email.connection.agentmail` port that records what it was asked.
 */

test("the webhook address comes only from a public HTTPS installation address", () => {
  const id = "0b0e7b0c-6f0e-4c1d-9a55-4f3f0f1d2c11";
  assert.equal(
    emailConnectionWebhookUrl("agentmail", id, {
      OWNEVERYTHING_PUBLIC_URL: "https://app.example.test/some/path",
    }),
    `https://app.example.test/webhooks/email/agentmail/${id}`,
  );
  for (const raw of [
    undefined,
    "",
    "not a url",
    "http://app.example.test",
    "https://localhost:3000",
    "https://127.0.0.1",
    "https://10.0.0.8",
    "https://169.254.169.254",
    "https://user:pass@app.example.test",
    "ftp://app.example.test",
  ]) {
    assert.equal(
      emailConnectionWebhookUrl(
        "agentmail",
        id,
        raw === undefined ? {} : { OWNEVERYTHING_PUBLIC_URL: raw },
      ),
      null,
      `expected no webhook address for ${String(raw)}`,
    );
  }
});

test("a provider inbox is a mailbox's inbox only when the provider says so, or it is the address", () => {
  const connection = {
    inboxes: [
      { inboxId: "inbox_0001", email: "Sales@Outreach.Example.test" },
      { inboxId: "team@outreach.example.test", email: "team@outreach.example.test" },
      { inboxId: "inbox_0002", email: null },
    ],
  };
  // The pair the provider listed, in any letter case.
  assert.ok(isConnectionInbox(connection, "INBOX_0001", "sales@outreach.example.test"));
  assert.ok(isConnectionInbox(connection, "team@outreach.example.test", "team@outreach.example.test"));
  // Another address on a listed inbox, or another inbox for an address.
  assert.equal(isConnectionInbox(connection, "inbox_0001", "ceo@example.test"), false);
  assert.equal(
    isConnectionInbox(connection, "team@outreach.example.test", "sales@outreach.example.test"),
    false,
  );
  // An address the provider listed has one inbox, the listed one. The
  // address standing in for its ID would match no event the provider sends.
  assert.equal(
    isConnectionInbox(connection, "sales@outreach.example.test", "sales@outreach.example.test"),
    false,
  );
  // Not listed, or listed without an address: only the address itself is its own inbox.
  assert.ok(isConnectionInbox({ inboxes: [] }, "New@Example.test", "new@example.test"));
  assert.equal(isConnectionInbox({ inboxes: [] }, "inbox_9", "new@example.test"), false);
  assert.equal(isConnectionInbox(connection, "inbox_0002", "new@example.test"), false);
  assert.equal(isConnectionInbox(connection, "", "new@example.test"), false);
});

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let close: (() => Promise<void>) | undefined;
const saved: Record<string, string | undefined> = {};

before(async () => {
  if (!url) return;
  for (const name of [
    "OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY",
    "OWNEVERYTHING_PUBLIC_URL",
  ])
    saved[name] = process.env[name];
  process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] =
    randomBytes(32).toString("base64");
  process.env["OWNEVERYTHING_PUBLIC_URL"] = "https://app.example.test";
  ({ db, close } = createDb(url));
  await migrateCore(db);
});

after(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await close?.();
});

const API_KEY = "am_live_SENTINELKEY0123456789";
const SECRET = `whsec_${Buffer.from("sentinel-signing-secret-01").toString("base64")}`;
const OTHER_SECRET = `whsec_${Buffer.from("another-signing-secret-02").toString("base64")}`;

interface FakeProvider extends EmailConnectionProvider {
  calls: { method: string; input: Record<string, unknown> }[];
  discoverFailure: EmailConnectionFailureCode | null;
  webhookFailure: EmailConnectionFailureCode | null;
  secret: string;
}

function fakeProvider(): FakeProvider {
  const fake: FakeProvider = {
    provider: "agentmail",
    calls: [],
    discoverFailure: null,
    webhookFailure: null,
    secret: SECRET,
    async discover(input) {
      fake.calls.push({ method: "discover", input: { ...input } });
      if (fake.discoverFailure) return { ok: false, code: fake.discoverFailure };
      return {
        ok: true,
        inboxes: {
          status: "ok",
          code: null,
          items: [
            {
              inboxId: "sales@outreach.example.test",
              email: "sales@outreach.example.test",
              displayName: "Sales",
            },
          ],
          truncated: false,
        },
        domains: {
          status: "ok",
          code: null,
          items: [
            {
              domainId: "dom_1",
              domain: "outreach.example.test",
              status: "verified",
              missingRecords: 0,
            },
          ],
          truncated: false,
        },
      };
    },
    async ensureWebhook(input) {
      fake.calls.push({ method: "ensureWebhook", input: { ...input } });
      if (fake.webhookFailure) return { ok: false, code: fake.webhookFailure };
      return {
        ok: true,
        outcome: input.knownWebhookId ? "reused" : "created",
        webhookId: "wh_1",
        secret: fake.secret,
        eventTypes: [...input.eventTypes],
      };
    },
    async removeWebhook(input) {
      fake.calls.push({ method: "removeWebhook", input: { ...input } });
      return { ok: true };
    },
  };
  return fake;
}

async function createMember(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
) {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name: `Member ${role}`,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, id, role);
  return id;
}

function harness(withAdapter = true) {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();
  const ports = new PortRegistry(plugins);
  const provider = fakeProvider();
  plugins.register(workspacePlugin.manifest);
  plugins.register({
    name: "fake-mail",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    provides: [EmailConnectionAgentMailPort.key],
  });
  if (withAdapter)
    ports.provide("fake-mail", EmailConnectionAgentMailPort, provider);
  workspacePlugin.install({
    configurations: new ConfigurationRegistry(),
    actions,
    attributes: new AttributeRegistry(plugins),
    bus,
    execute: () => Promise.reject(new Error("unused")),
    ports,
  });
  return { runtime: new ActionRuntime(db, actions, bus), provider };
}

const principal = (
  organizationId: string,
  id: string,
  permissions = ["email:read", "email:manage"],
): Principal => ({
  organizationId,
  actor: { kind: "user", id },
  permissions,
});

async function rejects(
  run: Promise<unknown>,
  code: ActionError["code"],
  message?: RegExp,
) {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof ActionError, String(error));
    assert.equal(error.code, code);
    if (message) assert.match(error.message, message);
    return true;
  });
}

async function connect(
  runtime: ActionRuntime,
  who: Principal,
  apiKey = API_KEY,
) {
  return EmailConnectionView.parse(
    await runtime.execute(
      "workspace.email.connection.connect",
      { provider: "agentmail", apiKey },
      who,
      randomUUID(),
    ),
  );
}

test(
  "connecting checks the key with the provider, seals it and never returns it",
  { skip },
  async () => {
    const { runtime, provider } = harness();
    const org = `mail-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const editor = await createMember(org, "editor");

    const created = await connect(runtime, principal(org, owner));
    assert.equal(created.provider, "agentmail");
    assert.equal(created.status, "active");
    assert.equal(created.hasApiKey, true);
    assert.equal(created.hasWebhookSecret, false);
    assert.equal(created.connectedByYou, true);
    assert.equal(
      created.webhookUrl,
      `https://app.example.test/webhooks/email/agentmail/${created.id}`,
    );
    assert.equal(
      created.discovery?.inboxes.items[0]?.email,
      "sales@outreach.example.test",
    );
    assert.equal(created.discovery?.domains.items[0]?.status, "verified");
    assert.ok(!JSON.stringify(created).includes(API_KEY));
    assert.deepEqual(provider.calls.map((call) => call.method), ["discover"]);

    // At rest the key is ciphertext bound to this row.
    const [row] = await db
      .select()
      .from(workspaceEmailConnections)
      .where(
        and(
          eq(workspaceEmailConnections.organizationId, org),
          eq(workspaceEmailConnections.id, created.id),
        ),
      );
    assert.ok(row?.apiKeyEncrypted);
    assert.ok(!row.apiKeyEncrypted.includes(API_KEY));
    assert.equal(
      await readEmailConnectionApiKey(db, org, created.id, "agentmail"),
      API_KEY,
    );
    assert.equal(
      await readEmailConnectionApiKey(db, org, created.id, "resend"),
      null,
    );
    assert.equal(
      await readEmailConnectionApiKey(db, `other-${org}`, created.id),
      null,
    );

    // Neither the receipt nor anything else recorded for the org holds the key.
    const receipts = await db
      .select()
      .from(actionReceipts)
      .where(eq(actionReceipts.organizationId, org));
    assert.ok(receipts.length > 0);
    assert.ok(!JSON.stringify(receipts).includes(API_KEY));

    // A member who is not an owner sees that a connection exists, and no more.
    const [seen] = z
      .array(EmailConnectionView)
      .parse(
        await runtime.execute(
          "workspace.email.connection.list",
          {},
          principal(org, editor, ["email:read"]),
        ),
      );
    assert.equal(seen?.id, created.id);
    assert.equal(seen?.discovery, null);
    assert.equal(seen?.webhookUrl, null);
    assert.equal(seen?.connectedByYou, false);
  },
);

test(
  "only a live owner reaches the provider, and a refused key stores nothing",
  { skip },
  async () => {
    const { runtime, provider } = harness();
    const org = `mail-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const editor = await createMember(org, "editor");

    // Holding the permission string is not enough, and the provider is never
    // called for someone the action would refuse.
    await rejects(connect(runtime, principal(org, editor)), "FORBIDDEN");
    await rejects(
      runtime.execute(
        "workspace.email.connection.connect",
        { provider: "agentmail", apiKey: API_KEY },
        {
          organizationId: org,
          actor: { kind: "service", id: "some.service" },
          permissions: ["email:manage"],
        },
        randomUUID(),
      ),
      "FORBIDDEN",
    );
    assert.equal(provider.calls.length, 0);

    provider.discoverFailure = "unauthorized";
    await rejects(
      connect(runtime, principal(org, owner)),
      "INVALID_INPUT",
      /did not accept this API key/,
    );
    const rows = await db
      .select()
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.organizationId, org));
    assert.equal(rows.length, 0);

    // An installation without the adapter says so instead of storing a key.
    const bare = harness(false);
    await rejects(
      connect(bare.runtime, principal(org, owner)),
      "INVALID_INPUT",
      /no adapter/,
    );
  },
);

test(
  "the same key is one connection, and pasting it is what makes a key holder",
  { skip },
  async () => {
    const { runtime } = harness();
    const org = `mail-${randomUUID()}`;
    const first = await createMember(org, "owner");
    const second = await createMember(org, "owner");

    const created = await connect(runtime, principal(org, first));
    assert.deepEqual(
      (await describeEmailConnection(db, org, created.id))?.keyHolderIds,
      [first],
    );
    // Another owner sees the connection but did not supply its key.
    const [asSecond] = z
      .array(EmailConnectionView)
      .parse(
        await runtime.execute(
          "workspace.email.connection.list",
          {},
          principal(org, second),
        ),
      );
    assert.equal(asSecond?.connectedByYou, false);

    // Being an owner is not enough to change how the webhook is set up:
    // whoever controls the signing secret can sign deliveries into the
    // private mailboxes linked to the connection. The provider is not called.
    const { provider: untouched, runtime: guarded } = harness();
    await rejects(
      guarded.execute(
        "workspace.email.connection.setWebhookSecret",
        { id: created.id, expectedVersion: created.version, webhookSecret: SECRET },
        principal(org, second),
        randomUUID(),
      ),
      "FORBIDDEN",
      /API key/,
    );
    await rejects(
      guarded.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: created.version },
        principal(org, second),
        randomUUID(),
      ),
      "FORBIDDEN",
      /API key/,
    );
    assert.equal(untouched.calls.length, 0);
    assert.equal(
      await readEmailConnectionWebhookSecret(db, org, created.id, "agentmail"),
      null,
    );

    const again = await connect(runtime, principal(org, second));
    assert.equal(again.id, created.id);
    assert.equal(again.connectedByYou, true);
    // Recognizing the key changed nothing an in-flight request relies on.
    assert.equal(again.version, created.version);
    // Having pasted the key, the second owner may set the webhook up.
    const byHolder = EmailConnectionView.parse(
      await runtime.execute(
        "workspace.email.connection.setWebhookSecret",
        { id: created.id, expectedVersion: again.version, webhookSecret: SECRET },
        principal(org, second),
        randomUUID(),
      ),
    );
    assert.equal(byHolder.hasWebhookSecret, true);
    assert.deepEqual(
      [...(await describeEmailConnection(db, org, created.id))!.keyHolderIds].sort(),
      [first, second].sort(),
    );
    const rows = await db
      .select()
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.organizationId, org));
    assert.equal(rows.length, 1);
  },
);

test(
  "connects at the same moment make one connection, and the limit holds",
  { skip },
  async () => {
    const { runtime } = harness();
    const org = `mail-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const who = principal(org, owner);

    const same = await Promise.all(
      Array.from({ length: 4 }, () => connect(runtime, who)),
    );
    assert.equal(new Set(same.map((view) => view.id)).size, 1);

    // Five keys, then six more at once: none gets in.
    for (let index = 1; index < 5; index += 1)
      await connect(runtime, who, `${API_KEY}-${index}`);
    const overflow = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) =>
        connect(runtime, who, `${API_KEY}-extra-${index}`),
      ),
    );
    assert.ok(overflow.every((result) => result.status === "rejected"));
    const rows = await db
      .select()
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.organizationId, org));
    assert.equal(rows.length, 5);
  },
);

test(
  "the webhook is registered at a server-computed address under a lease, and its secret is sealed",
  { skip },
  async () => {
    const { runtime, provider } = harness();
    const org = `mail-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const editor = await createMember(org, "editor");
    const who = principal(org, owner);
    const created = await connect(runtime, who);

    await rejects(
      runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: created.version },
        principal(org, editor),
        randomUUID(),
      ),
      "FORBIDDEN",
    );
    assert.ok(!provider.calls.some((call) => call.method === "ensureWebhook"));

    // A provider failure is reported, recorded as a code and leaves no lease.
    provider.webhookFailure = "missing_permission";
    await rejects(
      runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: created.version },
        who,
        randomUUID(),
      ),
      "INVALID_INPUT",
      /not allowed to do that/,
    );
    const [afterFailure] = await db
      .select()
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.id, created.id));
    assert.equal(afterFailure?.webhookLeaseToken, null);
    assert.equal(afterFailure?.lastErrorCode, "missing_permission");
    assert.equal(afterFailure?.webhookSecretEncrypted, null);

    provider.webhookFailure = "webhook_conflict";
    await rejects(
      runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: created.version },
        who,
        randomUUID(),
      ),
      "CONFLICT",
      /did not create/,
    );

    provider.webhookFailure = null;
    const retryKey = randomUUID();
    const done = ProvisionEmailConnectionWebhookResult.parse(
      await runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: created.version },
        who,
        retryKey,
      ),
    );
    assert.equal(done.outcome, "created");
    assert.equal(done.connection.hasWebhookSecret, true);
    assert.equal(done.connection.webhookMode, "auto");
    assert.equal(done.connection.webhookVerifiedAt, null);
    assert.deepEqual(done.connection.webhookEventTypes, [
      ...EMAIL_CONNECTION_WEBHOOK_EVENTS,
    ]);
    assert.ok(!JSON.stringify(done).includes(SECRET));
    const ensure = provider.calls.filter(
      (call) => call.method === "ensureWebhook",
    );
    const last = ensure.at(-1)!.input;
    assert.equal(
      last["url"],
      `https://app.example.test/webhooks/email/agentmail/${created.id}`,
    );
    assert.equal(last["clientId"], `owneverything:${created.id}`);
    assert.deepEqual(last["eventTypes"], [...EMAIL_CONNECTION_WEBHOOK_EVENTS]);
    assert.deepEqual(last["credentials"], { apiKey: API_KEY });

    const [stored] = await db
      .select()
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.id, created.id));
    assert.ok(stored?.webhookSecretEncrypted);
    assert.ok(!stored.webhookSecretEncrypted.includes(SECRET));
    assert.equal(stored.webhookLeaseToken, null);
    assert.equal(
      await readEmailConnectionWebhookSecret(db, org, created.id, "agentmail"),
      SECRET,
    );
    assert.equal(
      await readEmailConnectionWebhookSecret(db, org, created.id, "resend"),
      null,
    );

    // The same request again is answered from its receipt: a stale version
    // claims no lease, so the provider is not asked a second time.
    const callsBefore = provider.calls.length;
    const replay = ProvisionEmailConnectionWebhookResult.parse(
      await runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: created.version },
        who,
        retryKey,
      ),
    );
    assert.equal(replay.connection.version, done.connection.version);
    assert.equal(provider.calls.length, callsBefore);
    // The same retry key on a different request is refused, and that too
    // without asking the provider anything.
    await rejects(
      runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: done.connection.version },
        who,
        retryKey,
      ),
      "CONFLICT",
      /Idempotency key/,
    );
    assert.equal(provider.calls.length, callsBefore);
    const [unleased] = await db
      .select()
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.id, created.id));
    assert.equal(unleased?.webhookLeaseToken, null);
    // A different request with the stale version is refused.
    await rejects(
      runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: created.version },
        who,
        randomUUID(),
      ),
      "CONFLICT",
    );
    assert.equal(provider.calls.length, callsBefore);

    // While one request holds the lease, another cannot start.
    await db
      .update(workspaceEmailConnections)
      .set({
        webhookLeaseToken: randomUUID(),
        webhookLeaseExpiresAt: new Date(Date.now() + 30_000),
      })
      .where(eq(workspaceEmailConnections.id, created.id));
    await rejects(
      runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: done.connection.version },
        who,
        randomUUID(),
      ),
      "CONFLICT",
    );
    await rejects(
      runtime.execute(
        "workspace.email.connection.disconnect",
        { id: created.id, expectedVersion: done.connection.version },
        who,
        randomUUID(),
      ),
      "CONFLICT",
      /being set up/,
    );
    assert.equal(provider.calls.length, callsBefore);
    // An expired lease is taken over. A verified delivery survives a
    // re-registration that returns the same secret, and not a new one.
    await db
      .update(workspaceEmailConnections)
      .set({ webhookLeaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(workspaceEmailConnections.id, created.id));
    await markEmailConnectionWebhookVerified(db, org, created.id);
    const reused = ProvisionEmailConnectionWebhookResult.parse(
      await runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: done.connection.version },
        who,
        randomUUID(),
      ),
    );
    assert.equal(reused.outcome, "reused");
    assert.equal(provider.calls.at(-1)!.input["knownWebhookId"], "wh_1");
    assert.ok(reused.connection.webhookVerifiedAt);
    provider.secret = OTHER_SECRET;
    const rotated = ProvisionEmailConnectionWebhookResult.parse(
      await runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: reused.connection.version },
        who,
        randomUUID(),
      ),
    );
    assert.equal(rotated.connection.webhookVerifiedAt, null);
    assert.equal(
      await readEmailConnectionWebhookSecret(db, org, created.id, "agentmail"),
      OTHER_SECRET,
    );

    const receipts = await db
      .select()
      .from(actionReceipts)
      .where(eq(actionReceipts.organizationId, org));
    const recorded = JSON.stringify(receipts);
    for (const secret of [API_KEY, SECRET, OTHER_SECRET])
      assert.ok(!recorded.includes(secret));
  },
);

test(
  "without a public address the webhook is not registered and the manual secret still works",
  { skip },
  async () => {
    const { runtime, provider } = harness();
    const org = `mail-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const who = principal(org, owner);
    const created = await connect(runtime, who);

    const publicUrl = process.env["OWNEVERYTHING_PUBLIC_URL"];
    process.env["OWNEVERYTHING_PUBLIC_URL"] = "http://localhost:3000";
    try {
      await rejects(
        runtime.execute(
          "workspace.email.connection.provisionWebhook",
          { id: created.id, expectedVersion: created.version },
          who,
          randomUUID(),
        ),
        "INVALID_INPUT",
        /public HTTPS address/,
      );
    } finally {
      process.env["OWNEVERYTHING_PUBLIC_URL"] = publicUrl;
    }
    assert.ok(!provider.calls.some((call) => call.method === "ensureWebhook"));

    // The secret must look like a Standard Webhooks signing secret.
    await assert.rejects(
      runtime.execute(
        "workspace.email.connection.setWebhookSecret",
        {
          id: created.id,
          expectedVersion: created.version,
          webhookSecret: "not-a-signing-secret",
        },
        who,
        randomUUID(),
      ),
    );
    const manual = EmailConnectionView.parse(
      await runtime.execute(
        "workspace.email.connection.setWebhookSecret",
        {
          id: created.id,
          expectedVersion: created.version,
          webhookSecret: SECRET,
        },
        who,
        randomUUID(),
      ),
    );
    assert.equal(manual.webhookMode, "manual");
    assert.equal(manual.hasWebhookSecret, true);
    assert.ok(!JSON.stringify(manual).includes(SECRET));
    assert.equal(
      await readEmailConnectionWebhookSecret(db, org, created.id, "agentmail"),
      SECRET,
    );

    // A verified delivery is recorded, and not rewritten on every message.
    const first = new Date("2026-01-01T00:00:00Z");
    await markEmailConnectionWebhookVerified(db, org, created.id, first);
    await markEmailConnectionWebhookVerified(
      db,
      org,
      created.id,
      new Date(first.getTime() + 5_000),
    );
    const [row] = await db
      .select()
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.id, created.id));
    assert.equal(row?.webhookVerifiedAt?.toISOString(), first.toISOString());

    // Disconnecting a manual webhook erases the secrets and deletes nothing
    // at the provider: that webhook is the person's own.
    const gone = EmailConnectionView.parse(
      await runtime.execute(
        "workspace.email.connection.disconnect",
        { id: created.id, expectedVersion: manual.version },
        who,
        randomUUID(),
      ),
    );
    assert.equal(gone.status, "disconnected");
    assert.ok(!provider.calls.some((call) => call.method === "removeWebhook"));
  },
);

test(
  "disconnecting erases both secrets, fails every reader closed and removes only its own webhook",
  { skip },
  async () => {
    const { runtime, provider } = harness();
    const org = `mail-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const who = principal(org, owner);
    const created = await connect(runtime, who);
    const provisioned = ProvisionEmailConnectionWebhookResult.parse(
      await runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: created.id, expectedVersion: created.version },
        who,
        randomUUID(),
      ),
    );

    await rejects(
      runtime.execute(
        "workspace.email.connection.disconnect",
        { id: created.id, expectedVersion: created.version },
        who,
        randomUUID(),
      ),
      "CONFLICT",
    );
    const gone = EmailConnectionView.parse(
      await runtime.execute(
        "workspace.email.connection.disconnect",
        { id: created.id, expectedVersion: provisioned.connection.version },
        who,
        randomUUID(),
      ),
    );
    assert.equal(gone.status, "disconnected");
    assert.equal(gone.hasApiKey, false);
    assert.equal(gone.hasWebhookSecret, false);

    const [row] = await db
      .select()
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.id, created.id));
    assert.equal(row?.apiKeyEncrypted, null);
    assert.equal(row?.webhookSecretEncrypted, null);
    assert.equal(row?.discoveryJson, null);
    assert.equal(await readEmailConnectionApiKey(db, org, created.id), null);
    assert.equal(
      await readEmailConnectionWebhookSecret(db, org, created.id, "agentmail"),
      null,
    );
    assert.equal(
      (await describeEmailConnection(db, org, created.id))?.usable,
      false,
    );

    // After the commit, and only for the webhook this server registered.
    const removed = provider.calls.filter(
      (call) => call.method === "removeWebhook",
    );
    assert.equal(removed.length, 1);
    assert.equal(removed[0]!.input["webhookId"], "wh_1");
    assert.equal(removed[0]!.input["clientId"], `owneverything:${created.id}`);

    // A disconnected row is never reused or changed again.
    for (const name of [
      "workspace.email.connection.provisionWebhook",
      "workspace.email.connection.disconnect",
    ])
      await rejects(
        runtime.execute(
          name,
          { id: created.id, expectedVersion: gone.version },
          who,
          randomUUID(),
        ),
        "CONFLICT",
      );
    const listed = z
      .array(EmailConnectionView)
      .parse(await runtime.execute("workspace.email.connection.list", {}, who));
    assert.equal(listed.length, 0);

    // The same key connects again as a new connection.
    const again = await connect(runtime, who);
    assert.notEqual(again.id, created.id);
    const [{ count } = { count: 0 }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(workspaceEmailConnections)
      .where(eq(workspaceEmailConnections.organizationId, org));
    assert.equal(count, 2);
  },
);

test(
  "a refresh records what the provider says without losing the connection to an outage",
  { skip },
  async () => {
    const { runtime, provider } = harness();
    const org = `mail-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const who = principal(org, owner);
    const created = await connect(runtime, who);

    provider.discoverFailure = "provider_unavailable";
    const outage = EmailConnectionView.parse(
      await runtime.execute(
        "workspace.email.connection.refresh",
        { id: created.id },
        who,
        randomUUID(),
      ),
    );
    assert.equal(outage.status, "active");
    assert.equal(outage.lastErrorCode, "provider_unavailable");
    // A refresh leaves `version` alone, so it cannot invalidate a webhook
    // registration that is in flight.
    assert.equal(outage.version, created.version);
    assert.ok(outage.discovery, "the last good discovery is kept");

    provider.discoverFailure = "unauthorized";
    const refused = EmailConnectionView.parse(
      await runtime.execute(
        "workspace.email.connection.refresh",
        { id: created.id },
        who,
        randomUUID(),
      ),
    );
    assert.equal(refused.status, "error");

    provider.discoverFailure = null;
    const recovered = EmailConnectionView.parse(
      await runtime.execute(
        "workspace.email.connection.refresh",
        { id: created.id },
        who,
        randomUUID(),
      ),
    );
    assert.equal(recovered.status, "active");
    assert.equal(recovered.lastErrorCode, null);
  },
);
