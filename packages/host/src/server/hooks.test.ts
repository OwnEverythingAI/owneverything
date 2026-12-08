import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ExternalInboundWebhookPort,
  type ExternalInboundWebhookService,
} from "@owneverything/contracts";
import { handleInboundHook, MAX_INBOUND_HOOK_BYTES } from "./hooks.ts";
import type { Workspace } from "./workspace.ts";

function fakeWorkspace(
  service: ExternalInboundWebhookService | undefined,
): Workspace {
  const fakeDb = { kind: "fake-db" };
  return {
    platform: {
      db: fakeDb,
      ports: {
        get(port: unknown) {
          return port === ExternalInboundWebhookPort ? service : undefined;
        },
      },
    },
  } as unknown as Workspace;
}

test("handleInboundHook rejects non-POST methods with 405", async () => {
  const res = await handleInboundHook(
    new Request("https://workspace.test/api/hooks/tok", { method: "GET" }),
    "tok",
    fakeWorkspace(undefined),
  );
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("handleInboundHook returns 503 when workspace is null and 404 when port is absent", async () => {
  const noWs = await handleInboundHook(
    new Request("https://workspace.test/api/hooks/tok", {
      method: "POST",
      body: "{}",
    }),
    "tok",
    null,
  );
  assert.equal(noWs.status, 503);

  const noPort = await handleInboundHook(
    new Request("https://workspace.test/api/hooks/tok", {
      method: "POST",
      body: "{}",
    }),
    "tok",
    fakeWorkspace(undefined),
  );
  assert.equal(noPort.status, 404);
});

test("handleInboundHook enforces 256 KiB raw body limit with 413", async () => {
  let called = false;
  const service: ExternalInboundWebhookService = {
    async receiveWebhook() {
      called = true;
      return { status: 202, body: { status: "accepted" } };
    },
  };

  const oversized = Buffer.alloc(MAX_INBOUND_HOOK_BYTES + 1, "x");
  const res = await handleInboundHook(
    new Request("https://workspace.test/api/hooks/oe_hook_abc", {
      method: "POST",
      body: oversized,
    }),
    "oe_hook_abc",
    fakeWorkspace(service),
  );
  assert.equal(res.status, 413);
  assert.equal(called, false);
});

test("handleInboundHook forwards raw Buffer, normalized headers, and sourceIp to ExternalInboundWebhookPort", async () => {
  let received: Parameters<ExternalInboundWebhookService["receiveWebhook"]>[1] | null =
    null;
  const service: ExternalInboundWebhookService = {
    async receiveWebhook(_db, input) {
      received = input;
      return {
        status: 202,
        body: {
          status: "accepted",
          eventType: "ext.documenso.document.completed",
          deliveryKey: "del-1",
        },
      };
    },
  };

  const payload = JSON.stringify({ event: "DOCUMENT_COMPLETED", id: "del-1" });
  const res = await handleInboundHook(
    new Request("https://workspace.test/api/hooks/oe_hook_valid", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": "sha256=abc",
        "X-Forwarded-For": "203.0.113.10, 10.0.0.1",
      },
      body: payload,
    }),
    "oe_hook_valid",
    fakeWorkspace(service),
  );

  assert.equal(res.status, 202);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), {
    status: "accepted",
    eventType: "ext.documenso.document.completed",
    deliveryKey: "del-1",
  });
  assert.ok(received !== null);
  const captured = received as Parameters<
    ExternalInboundWebhookService["receiveWebhook"]
  >[1];
  assert.equal(captured.hookToken, "oe_hook_valid");
  assert.equal(captured.rawBody.toString("utf8"), payload);
  assert.equal(captured.headers["x-signature"], "sha256=abc");
  assert.equal(captured.sourceIp, "203.0.113.10");
});
