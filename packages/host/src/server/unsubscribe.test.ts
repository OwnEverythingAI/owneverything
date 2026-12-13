import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, isNull } from "drizzle-orm";
import {
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  contactSuppressions,
  createDb,
  migrateCore,
  signUnsubscribeToken,
  type Db,
} from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { workspacePlugin } from "@owneverything/core/workspace";
import {
  MAX_UNSUBSCRIBE_BODY_BYTES,
  handlePublicUnsubscribe,
} from "./unsubscribe.ts";
import type { Workspace } from "./workspace.ts";

function makeWorkspace(
  organizationId: string,
  runtime: Pick<ActionRuntime, "execute">,
): Workspace {
  return {
    config: { organizationId },
    platform: { runtime },
  } as unknown as Workspace;
}

test("handlePublicUnsubscribe unit tests: fail-closed 503/400/405/413, zero-PII GET/HEAD, and per-request idempotency key", async () => {
  const prevSecret = process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
  const secret = `v1:${randomBytes(32).toString("base64url")}`;
  const orgId = "org-unsub-unit";
  const secretEmail = "private-reader@example.test";
  const token = signUnsubscribeToken(
    {
      organizationId: orgId,
      subject: secretEmail,
      kind: "address",
      scope: "marketing_all",
      campaignId: "camp-123",
    },
    secret,
  );

  const calls: Array<{
    action: string;
    input: unknown;
    principal: unknown;
    key: string | undefined;
  }> = [];
  const mockRuntime = {
    async execute(
      action: string,
      input: unknown,
      principal: unknown,
      key?: string,
    ) {
      calls.push({ action, input, principal, key });
      return { id: randomUUID() };
    },
  };
  const ws = makeWorkspace(orgId, mockRuntime);

  try {
    // 1. Null workspace -> 503
    const nullRes = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, { method: "GET" }),
      null,
      token,
      { secretEnv: secret },
    );
    assert.equal(nullRes.status, 503);

    // 2. Unconfigured secret -> 503
    delete process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
    const unconfigRes = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, { method: "GET" }),
      ws,
      token,
    );
    assert.equal(unconfigRes.status, 503);
    assert.equal(unconfigRes.headers.get("cache-control"), "no-store");

    // 3. Unsupported method -> 405
    const putRes = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, { method: "PUT" }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(putRes.status, 405);
    assert.equal(putRes.headers.get("allow"), "GET, HEAD, POST");

    // 4. Invalid / cross-org token -> 400 without PII or mutations
    const badRes = await handlePublicUnsubscribe(
      new Request("https://app.example.test/p/u/v1.bad.sig", { method: "GET" }),
      ws,
      "v1.bad.sig",
      { secretEnv: secret },
    );
    assert.equal(badRes.status, 400);
    assert.equal(badRes.headers.get("cache-control"), "no-store");

    const crossOrgToken = signUnsubscribeToken(
      {
        organizationId: "other-org",
        subject: secretEmail,
        kind: "address",
        scope: "marketing_all",
      },
      secret,
    );
    const crossOrgRes = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${crossOrgToken}`, {
        method: "POST",
      }),
      ws,
      crossOrgToken,
      { secretEnv: secret },
    );
    assert.equal(crossOrgRes.status, 400);
    assert.equal(calls.length, 0);

    // 5. GET & HEAD are strictly non-mutating and leak ZERO PII in HTML
    const getRes = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, { method: "GET" }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("cache-control"), "no-store");
    assert.equal(
      getRes.headers.get("content-security-policy"),
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; script-src 'none'",
    );
    assert.equal(getRes.headers.get("x-frame-options"), "DENY");
    assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(getRes.headers.get("referrer-policy"), "no-referrer");
    const getHtml = await getRes.text();
    assert.equal(getHtml.includes(secretEmail), false, "HTML must contain zero PII");
    assert.match(getHtml, /<form method="POST"/);
    assert.match(getHtml, /name="List-Unsubscribe" value="One-Click"/);
    assert.equal(calls.length, 0);

    const headRes = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, { method: "HEAD" }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("cache-control"), "no-store");
    assert.equal(await headRes.text(), "");
    assert.equal(calls.length, 0);

    // GET with body -> 400
    const getWithBody = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, {
        method: "GET",
        headers: { "content-length": "4" },
      }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(getWithBody.status, 400);

    // 6. POST > 16 KiB -> 413
    const oversized = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, {
        method: "POST",
        headers: { "content-length": String(MAX_UNSUBSCRIBE_BODY_BYTES + 1) },
        body: "List-Unsubscribe=One-Click",
      }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(oversized.status, 413);
    assert.equal(calls.length, 0);

    // 7. POST invokes workspace.suppression.add with restricted principal, no sourceEventId, and distinct per-request key
    const post1 = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: "List-Unsubscribe=One-Click",
      }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(post1.status, 200);
    assert.deepEqual(await post1.json(), { ok: true, unsubscribed: true });

    const post2 = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, {
        method: "POST",
      }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(post2.status, 200);
    const post2Html = await post2.text();
    assert.equal(post2Html.includes(secretEmail), false, "POST HTML must contain zero PII");

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.action, "workspace.suppression.add");
    assert.deepEqual(calls[0]!.principal, {
      organizationId: orgId,
      actor: { kind: "service", id: "public.unsubscribe" },
      permissions: ["email:manage"],
      allowedActions: ["workspace.suppression.add"],
    });
    assert.deepEqual(calls[0]!.input, {
      matchKind: "address",
      target: secretEmail,
      scope: "marketing_all",
      reason: "unsubscribe",
      consentSource: "campaign:camp-123",
    });
    assert.match(calls[0]!.key ?? "", /^unsub:/);
    assert.notEqual(calls[0]!.key, calls[1]!.key);
  } finally {
    if (prevSecret === undefined) {
      delete process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
    } else {
      process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"] = prevSecret;
    }
  }
});

const dbUrl = process.env["DATABASE_URL"];
const skip = dbUrl ? false : "DATABASE_URL not set";

let db: Db;
let close: (() => Promise<void>) | undefined;

before(async () => {
  if (!dbUrl) return;
  ({ db, close } = createDb(dbUrl));
  await migrateCore(db);
});

after(async () => {
  await close?.();
});

test(
  "handlePublicUnsubscribe integration: writes marketing_all to contact_suppressions and allows re-unsubscribe after admin revocation",
  { skip },
  async () => {
    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new InMemoryEventBus();
    const ports = new PortRegistry(plugins);
    const runtime = new ActionRuntime(db, actions, bus, ports);
    plugins.register(workspacePlugin.manifest);
    workspacePlugin.install({
      configurations,
      actions,
      attributes,
      bus,
      execute: runtime.execute.bind(runtime),
      ports,
    });

    const orgId = `unsub-int-${randomUUID()}`;
    const ownerId = randomUUID();
    const now = new Date();
    await db.insert(user).values({
      id: ownerId,
      name: "Owner",
      email: `${ownerId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(db, orgId, ownerId, "owner");

    const secret = `v1:${randomBytes(32).toString("base64url")}`;
    const ws = makeWorkspace(orgId, runtime);
    const recipient = "subscriber@example.test";
    const token = signUnsubscribeToken(
      {
        organizationId: orgId,
        subject: recipient,
        kind: "address",
        scope: "marketing_all",
        campaignId: randomUUID(),
      },
      secret,
    );

    // 1. First POST writes active marketing_all suppression even with broadcasts disabled
    const res1 = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: "List-Unsubscribe=One-Click",
      }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(res1.status, 200);

    const active1 = await db
      .select()
      .from(contactSuppressions)
      .where(
        and(
          eq(contactSuppressions.organizationId, orgId),
          eq(contactSuppressions.targetNormalized, recipient),
          isNull(contactSuppressions.revokedAt),
        ),
      );
    assert.equal(active1.length, 1);
    assert.equal(active1[0]!.scope, "marketing_all");
    assert.equal(active1[0]!.sourceEventId, null);

    // 2. Concurrent / repeat POST remains idempotent (1 active row)
    const res2 = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, {
        method: "POST",
      }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(res2.status, 200);
    const active2 = await db
      .select()
      .from(contactSuppressions)
      .where(
        and(
          eq(contactSuppressions.organizationId, orgId),
          eq(contactSuppressions.targetNormalized, recipient),
          isNull(contactSuppressions.revokedAt),
        ),
      );
    assert.equal(active2.length, 1);

    // 3. Admin revokes suppression
    await runtime.execute(
      "workspace.suppression.revoke",
      { id: active1[0]!.id, reason: "re-subscribed by support" },
      {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: ["email:manage"],
      },
      randomUUID(),
    );

    // 4. Re-unsubscribing with the SAME token writes a fresh active suppression (never short-circuited by action_receipts)
    const res3 = await handlePublicUnsubscribe(
      new Request(`https://app.example.test/p/u/${token}`, {
        method: "POST",
      }),
      ws,
      token,
      { secretEnv: secret },
    );
    assert.equal(res3.status, 200);
    const active3 = await db
      .select()
      .from(contactSuppressions)
      .where(
        and(
          eq(contactSuppressions.organizationId, orgId),
          eq(contactSuppressions.targetNormalized, recipient),
          isNull(contactSuppressions.revokedAt),
        ),
      );
    assert.equal(active3.length, 1);
    assert.notEqual(active3[0]!.id, active1[0]!.id);
  },
);
