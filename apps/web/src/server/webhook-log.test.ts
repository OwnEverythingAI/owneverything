import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  ActionError,
  parseEncryptionKey,
  sealSecret,
  signStandardWebhook,
  workspaceApps,
  workspaceEmailConnections,
  type ActionRuntime,
  type Db,
} from "@owneverything/core";
import { credentialKey, sealCredential } from "@owneverything/mod-inbox/credentials";
import { createEmailConnectionWebhookHandler } from "./email-connections.ts";
import { createInboxEmailWebhookHandler } from "./inbox-email.ts";
import { createOutboundEmailWebhookHandler } from "./outbound.ts";
import {
  emitEmailWebhookLog,
  sanitizeWebhookEventType,
  type EmailWebhookLogEntry,
} from "./webhook-log.ts";

const ORG_ID = "org-webhook-log-test";
const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const SVIX_SECRET = `whsec_${Buffer.from("webhook-log-test-secret-bytes-32").toString("base64")}`;
const NOW_MS = 1_797_446_062_000;
const TS = String(Math.floor(NOW_MS / 1000));

function makeFakeInboxDb(row: {
  id: string;
  enabled: boolean;
  provider: string;
  credentialVersion: number;
  webhookSecretEncrypted: string;
}): Db {
  return {
    select() {
      return {
        from() {
          return {
            where() {
              return {
                limit: async () => [row],
              };
            },
          };
        },
      };
    },
  } as unknown as Db;
}

function makeFakeConnectionDb(params: {
  connectionRow: Record<string, unknown>;
  enabledApps?: readonly string[];
}): Db {
  const enabled = new Set(params.enabledApps ?? ["outbound", "inbox"]);
  return {
    select() {
      return {
        from(table: unknown) {
          return {
            where() {
              return {
                limit: async () => {
                  if (table === workspaceEmailConnections) {
                    return [params.connectionRow];
                  }
                  if (table === workspaceApps) {
                    return [{ enabled: enabled.size > 0, secretsEncrypted: null }];
                  }
                  return [];
                },
              };
            },
          };
        },
      };
    },
    update() {
      return {
        set() {
          return {
            where: async () => undefined,
          };
        },
      };
    },
  } as unknown as Db;
}

test("sanitizeWebhookEventType allowlists known events and handles sync/async logger failures", async () => {
  assert.equal(sanitizeWebhookEventType("message.received"), "message.received");
  assert.equal(sanitizeWebhookEventType("MESSAGE.BOUNCED"), "message.bounced");
  assert.equal(sanitizeWebhookEventType("sender@example.test"), "unknown");
  assert.equal(sanitizeWebhookEventType("   "), undefined);
  assert.equal(sanitizeWebhookEventType(undefined), undefined);

  const received: EmailWebhookLogEntry[] = [];
  emitEmailWebhookLog((entry) => received.push(entry), {
    time: new Date(NOW_MS).toISOString(),
    event: "webhook.email",
    route: "email-connection",
    organizationId: ORG_ID,
    status: 200,
    outcome: "ignored",
    eventType: "private-sender@example.test",
  });
  assert.equal(received[0]?.eventType, "unknown");
  assert.equal(
    JSON.stringify(received).includes("private-sender@example.test"),
    false,
  );

  // Both synchronously throwing and asynchronously rejecting loggers are swallowed cleanly.
  assert.doesNotThrow(() =>
    emitEmailWebhookLog(
      () => {
        throw new Error("boom");
      },
      {
        time: new Date(NOW_MS).toISOString(),
        event: "webhook.email",
        route: "inbox",
        organizationId: ORG_ID,
        status: 401,
        outcome: "invalid_signature",
      },
    ),
  );
  assert.doesNotThrow(() =>
    emitEmailWebhookLog(
      (() => Promise.reject(new Error("async boom"))) as unknown as (
        entry: EmailWebhookLogEntry,
      ) => void,
      {
        time: new Date(NOW_MS).toISOString(),
        event: "webhook.email",
        route: "inbox",
        organizationId: ORG_ID,
        status: 401,
        outcome: "invalid_signature",
      },
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test("inbox webhook logs sanitized Zod issues on 400 and never leaks secrets or sender PII", async () => {
  const mailboxId = randomUUID();
  const sealed = sealCredential(
    SVIX_SECRET,
    credentialKey(ENCRYPTION_KEY),
    ORG_ID,
    mailboxId,
    1,
  );
  const logs: EmailWebhookLogEntry[] = [];
  const handler = createInboxEmailWebhookHandler({
    db: makeFakeInboxDb({
      id: mailboxId,
      enabled: true,
      provider: "agentmail",
      credentialVersion: 1,
      webhookSecretEncrypted: sealed,
    }),
    runtime: {
      execute: async () => {
        throw new Error("should not execute");
      },
    } as Pick<ActionRuntime, "execute">,
    organizationId: ORG_ID,
    encryptionKey: ENCRYPTION_KEY,
    now: () => NOW_MS,
    log: (entry) => logs.push(entry),
  });

  // Missing signature headers -> 401 logged as invalid_signature.
  const unsigned = await handler(
    new Request(`https://workspace.test/api/inbox/email/agentmail/${mailboxId}`, {
      method: "POST",
      body: JSON.stringify({ event_type: "message.received" }),
    }),
    "agentmail",
    mailboxId,
  );
  assert.equal(unsigned.status, 401);
  assert.equal(logs[0]?.status, 401);
  assert.equal(logs[0]?.outcome, "invalid_signature");

  // Valid signature with malformed AgentMail payload -> 400 logged with field path only.
  const badPayload = JSON.stringify({
    event_type: "message.received",
    message: {
      inbox_id: "owner@example.com",
      from: "Secret Sender <secret-sender@example.org>",
      subject: "Confidential Subject Line",
    },
  });
  const sig = signStandardWebhook(SVIX_SECRET, "msg_bad_1", TS, badPayload);
  const invalid = await handler(
    new Request(`https://workspace.test/api/inbox/email/agentmail/${mailboxId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_bad_1",
        "svix-timestamp": TS,
        "svix-signature": sig,
      },
      body: badPayload,
    }),
    "agentmail",
    mailboxId,
  );
  assert.equal(invalid.status, 400);
  const entry = logs[1];
  assert.ok(entry);
  assert.equal(entry.status, 400);
  assert.equal(entry.outcome, "invalid_payload");
  assert.ok(entry.issues?.some((issue) => issue.path === "thread_id"));
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes(SVIX_SECRET), false);
  assert.equal(serialized.includes("secret-sender@example.org"), false);
  assert.equal(serialized.includes("Confidential Subject Line"), false);
});

test("email-connection webhook logs consumer outcomes, masks unknown events, and survives throwing loggers", async () => {
  const connectionId = randomUUID();
  const prevConnKey = process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
  const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] = ENCRYPTION_KEY;
  process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = ENCRYPTION_KEY;
  try {
    const sealedWebhookSecret = sealSecret(
      SVIX_SECRET,
      parseEncryptionKey(ENCRYPTION_KEY, "App encryption"),
      [ORG_ID, connectionId, 1, "webhook-secret"],
    );
    const db = makeFakeConnectionDb({
      connectionRow: {
        id: connectionId,
        organizationId: ORG_ID,
        provider: "agentmail",
        status: "connected",
        webhookSecretEncrypted: sealedWebhookSecret,
        webhookSecretVersion: 1,
      },
    });

    // 1. Throwing logger still returns uniform 401.
    const throwingHandler = createEmailConnectionWebhookHandler({
      db,
      runtime: {
        execute: async () => {
          throw new Error("should not execute");
        },
      },
      organizationId: ORG_ID,
      now: () => NOW_MS,
      log: () => {
        throw new Error("logger failed");
      },
    });
    const unauth = await throwingHandler(
      new Request(
        `https://workspace.test/webhooks/email/agentmail/${connectionId}`,
        { method: "POST", body: "{}" },
      ),
      "agentmail",
      connectionId,
    );
    assert.equal(unauth.status, 401);
    assert.deepEqual(await unauth.json(), { error: "Invalid webhook signature" });

    // 2. Signed bounce delivery where Outbound intake rejects logs per-consumer outcome `rejected`.
    const logs: EmailWebhookLogEntry[] = [];
    const handler = createEmailConnectionWebhookHandler({
      db,
      runtime: {
        execute: async () => {
          throw new ActionError("INVALID_INPUT", "Rejected by consumer");
        },
      },
      organizationId: ORG_ID,
      now: () => NOW_MS,
      log: (entry) => logs.push(entry),
    });
    const bounceBody = JSON.stringify({
      event_type: "message.bounced",
      event_id: "evt_bounce_rejected",
      bounce: {
        inbox_id: "owner@example.com",
        message_id: "<m1@example.com>",
        type: "Permanent",
      },
    });
    const bounceSig = signStandardWebhook(SVIX_SECRET, "msg_b1", TS, bounceBody);
    const bounceRes = await handler(
      new Request(
        `https://workspace.test/webhooks/email/agentmail/${connectionId}`,
        {
          method: "POST",
          headers: {
            "svix-id": "msg_b1",
            "svix-timestamp": TS,
            "svix-signature": bounceSig,
          },
          body: bounceBody,
        },
      ),
      "agentmail",
      connectionId,
    );
    assert.equal(bounceRes.status, 200);
    assert.equal(logs[0]?.route, "email-connection");
    assert.equal(logs[0]?.eventType, "message.bounced");
    assert.deepEqual(logs[0]?.consumers, [
      { consumer: "outbound", outcome: "rejected" },
    ]);

    // 3. Signed delivery with untrusted event_type containing an email address logs `"unknown"`.
    const unknownBody = JSON.stringify({
      event_type: "sender@example.test",
      event_id: "evt_unknown",
    });
    const unknownSig = signStandardWebhook(SVIX_SECRET, "msg_u1", TS, unknownBody);
    const unknownRes = await handler(
      new Request(
        `https://workspace.test/webhooks/email/agentmail/${connectionId}`,
        {
          method: "POST",
          headers: {
            "svix-id": "msg_u1",
            "svix-timestamp": TS,
            "svix-signature": unknownSig,
          },
          body: unknownBody,
        },
      ),
      "agentmail",
      connectionId,
    );
    assert.equal(unknownRes.status, 200);
    assert.equal(logs[1]?.outcome, "ignored");
    assert.equal(logs[1]?.eventType, "unknown");
    assert.equal(JSON.stringify(logs).includes("sender@example.test"), false);
  } finally {
    if (prevConnKey === undefined) {
      delete process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
    } else {
      process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] = prevConnKey;
    }
    if (prevAppKey === undefined) {
      delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    } else {
      process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppKey;
    }
  }
});

test("outbound webhook logs 401 missing headers and masks signed unknown event types without leaking secrets", async () => {
  const logs: EmailWebhookLogEntry[] = [];
  const db = makeFakeConnectionDb({
    connectionRow: {},
    enabledApps: ["outbound"],
  });
  const handler = createOutboundEmailWebhookHandler(
    {
      db,
      runtime: {
        execute: async () => {
          throw new Error("should not execute");
        },
      },
    },
    {
      organizationId: ORG_ID,
      envSecret: () => SVIX_SECRET,
      now: () => NOW_MS,
      log: (entry) => logs.push(entry),
    },
  );
  const res = await handler(
    new Request("https://workspace.test/webhooks/email/outbound", {
      method: "POST",
      body: "{}",
    }),
  );
  assert.equal(res.status, 401);
  assert.equal(logs[0]?.route, "outbound");
  assert.equal(logs[0]?.outcome, "missing_headers");

  const unknownBody = JSON.stringify({
    event_type: "private@example.test",
    event_id: "evt_out_unknown",
  });
  const sig = signStandardWebhook(SVIX_SECRET, "msg_out_u", TS, unknownBody);
  const ignored = await handler(
    new Request("https://workspace.test/webhooks/email/outbound", {
      method: "POST",
      headers: {
        "svix-id": "msg_out_u",
        "svix-timestamp": TS,
        "svix-signature": sig,
      },
      body: unknownBody,
    }),
  );
  assert.equal(ignored.status, 200);
  assert.equal(logs[1]?.outcome, "ignored");
  assert.equal(logs[1]?.eventType, "unknown");
  assert.equal(JSON.stringify(logs).includes(SVIX_SECRET), false);
  assert.equal(JSON.stringify(logs).includes("private@example.test"), false);
});
