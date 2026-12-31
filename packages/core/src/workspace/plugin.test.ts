import { ConfigurationRegistry } from "../configuration/registry.ts";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  EmailDispatchPort,
  EmailOutboundPort,
  PLUGIN_API_VERSION,
  WorkspaceCompany,
  WorkspaceMember,
} from "@owneverything/contracts";
import { sealAppSecrets } from "./apps.ts";
import { workspaceApps } from "./app-schema.ts";
import { z } from "zod";
import { ActionRegistry, AttributeRegistry, type Principal } from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { companies } from "../db/records.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import { workspaceManifest } from "./manifest.ts";
import {
  isWorkspaceMember,
  requireWorkspaceMember,
  workspaceMemberNames,
  workspaceRole,
} from "./members.ts";
import { workspacePlugin } from "./plugin.ts";

test("workspace manifest declares core-owned shared-entity permissions", () => {
  const plugins = new PluginRegistry();
  plugins.register(workspaceManifest);
  const actions = new ActionRegistry(plugins);
  workspacePlugin.install({
    configurations: new ConfigurationRegistry(),
    actions,
    attributes: new AttributeRegistry(plugins),
    bus: new InMemoryEventBus(),
    execute: () => Promise.reject(new Error("unused")),
    ports: new PortRegistry(plugins),
  });
  assert.deepEqual(
    actions.describe().map((a) => [a.name, a.permission, a.mutation]),
    [
      ["workspace.company.list", "customer:read", false],
      ["workspace.member.list", "member:read", false],
      ["workspace.member.whoami", "member:read", false],
      ["workspace.agentCredential.list", "agent:manage", false],
      ["workspace.agentCredential.issue", "agent:manage", true],
      ["workspace.agentCredential.rotate", "agent:manage", true],
      ["workspace.agentCredential.revoke", "agent:manage", true],
      ["workspace.personalToken.list", "personal-token:self", false],
      ["workspace.personalToken.issue", "personal-token:self", true],
      ["workspace.personalToken.revoke", "personal-token:self", true],
      ["workspace.notification.create", "notification:create", true],
      ["workspace.notification.resolve", "notification:create", true],
      ["workspace.notification.list", "notification:read", false],
      ["workspace.notification.count", "notification:read", false],
      ["workspace.notification.acknowledge", "notification:read", true],
      ["workspace.notification.acknowledgeAll", "notification:read", true],
      ["workspace.notification.preference.get", "notification:read", false],
      ["workspace.notification.preference.set", "notification:read", true],
      ["workspace.agent.list", "agent:manage", false],
      ["workspace.agent.get", "agent:manage", false],
      ["workspace.agent.register", "agent:manage", true],
      ["workspace.agent.update", "agent:manage", true],
      ["workspace.agent.enable", "agent:manage", true],
      ["workspace.agent.disable", "agent:manage", true],
      ["workspace.agent.reassign", "agent:manage", true],
      ["workspace.agent.setGrants", "agent:manage", true],
      ["workspace.agent.setPolicy", "agent:manage", true],
      ["workspace.audit.list", "audit:read", false],
      ["workspace.audit.events", "audit:read", false],
      ["workspace.audit.forRecord", "record-activity:read", false],
      ["workspace.audit.configuration.get", "audit:read", false],
      ["workspace.audit.configuration.publish", "configuration:publish", true],
      ["workspace.audit.retention.apply", "audit:retain", true],
      ["workspace.app.list", "app:manage", false],
      ["workspace.app.enable", "app:manage", true],
      ["workspace.app.disable", "app:manage", true],
      ["workspace.app.configure", "app:manage", true],
      ["workspace.app.configureDefaults", "app:manage", true],
      ["workspace.customModule.list", "custom-module:read", false],
      ["workspace.customModule.get", "custom-module:read", false],
      ["workspace.customModule.create", "app:manage", true],
      ["workspace.customModule.update", "app:manage", true],
      ["workspace.customModule.setEnabled", "app:manage", true],
      ["workspace.customModule.delete", "app:manage", true],
      ["workspace.customModule.record.list", "custom-module:read", false],
      ["workspace.customModule.record.get", "custom-module:read", false],
      ["workspace.customModule.record.create", "custom-module:write", true],
      ["workspace.customModule.record.update", "custom-module:write", true],
      ["workspace.customModule.record.delete", "custom-module:write", true],
      ["workspace.uiPlugin.list", "member:read", false],
      ["workspace.uiPlugin.get", "member:read", false],
      ["workspace.uiPlugin.create", "app:manage", true],
      ["workspace.uiPlugin.revision.create", "app:manage", true],
      ["workspace.uiPlugin.revision.discard", "app:manage", true],
      ["workspace.uiPlugin.revision.approve", "app:manage", true],
      ["workspace.uiPlugin.revision.rollback", "app:manage", true],
      ["workspace.uiPlugin.setEnabled", "app:manage", true],
      ["workspace.uiPlugin.delete", "app:manage", true],
      ["workspace.approval.list", "approval:read", false],
      ["workspace.approval.get", "approval:read", false],
      ["workspace.approval.count", "approval:read", false],
      ["workspace.approval.approve", "approval:manage", true],
      ["workspace.approval.veto", "approval:manage", true],
      ["workspace.approval.runNow", "approval:manage", true],
      ["workspace.approval.reject", "approval:manage", true],
      ["workspace.approval.edit", "approval:manage", true],
      ["workspace.approval.batchApprove", "approval:manage", true],
      ["workspace.approval.batchReject", "approval:manage", true],
      ["workspace.approval.expireSweep", "approval:manage", true],
      ["workspace.approval.policy.get", "approval:read", false],
      ["workspace.approval.policy.publish", "configuration:publish", true],
      ["workspace.approval.policy.history", "approval:read", false],
      ["workspace.approval.policy.revert", "configuration:publish", true],
      ["workspace.approval.policy.simulate", "approval:read", false],
      ["workspace.approval.policy.catalog", "approval:read", false],
      ["workspace.approval.emergencyPause.set", "approval:manage", true],
      ["workspace.approval.grant.pause", "approval:manage", true],
      ["workspace.approval.grant.resume", "approval:manage", true],
      ["workspace.approval.grant.checkIn", "approval:manage", true],
      ["workspace.approval.grant.promote", "configuration:publish", true],
      ["workspace.approval.replay", "approval:read", false],
      ["workspace.approval.digest", "approval:read", false],
      ["workspace.approval.suggestions", "approval:read", false],
      ["workspace.approval.grant.states", "approval:read", false],
      ["workspace.approval.personalTokens.list", "approval:read", false],
      ["workspace.approval.requestCheckpoint", "approval:checkpoint", true],
      ["workspace.approval.claimResume", "approval:checkpoint", true],
      ["workspace.connection.list", "connection:read", false],
      ["workspace.connection.get", "connection:read", false],
      ["workspace.connection.create", "connection:manage", true],
      ["workspace.connection.update", "connection:manage", true],
      ["workspace.connection.disconnect", "connection:manage", true],
      ["workspace.email.connection.list", "email:read", false],
      ["workspace.email.connection.connect", "email:manage", true],
      ["workspace.email.connection.refresh", "email:manage", true],
      ["workspace.email.connection.provisionWebhook", "email:manage", true],
      ["workspace.email.connection.setWebhookSecret", "email:manage", true],
      ["workspace.email.connection.disconnect", "email:manage", true],
      ["workspace.externalApp.list", "app:manage", false],
      ["workspace.externalApp.install", "app:manage", true],
      ["workspace.externalApp.enable", "app:manage", true],
      ["workspace.externalApp.disable", "app:manage", true],
      ["workspace.externalApp.configure", "app:manage", true],
      ["workspace.externalApp.rotateWebhookSecret", "app:manage", true],
      ["workspace.externalApp.remove", "app:manage", true],
      ["workspace.externalApp.recordHealth", "app:manage", true],
      ["workspace.externalApp.deliveries", "app:manage", false],
      ["workspace.externalTool.list", "connection:read", false],
      ["workspace.externalTool.status", "connection:read", false],
      ["workspace.externalTool.invoke", "connection:manage", true],
      ["workspace.externalLink.list", "connection:read", false],
      ["workspace.externalLink.upsert", "connection:manage", true],
      ["workspace.externalLink.delete", "connection:manage", true],
      ["workspace.suppression.reconcile", "suppression:reconcile", true],
      ["workspace.suppression.get", "email:read", false],
      ["workspace.suppression.list", "email:read", false],
      ["workspace.suppression.check", "email:read", false],
      ["workspace.suppression.add", "email:manage", true],
      ["workspace.suppression.revoke", "email:manage", true],
      ["workspace.email.barrier.clear", "email:manage", true],
      ["workspace.email.sender.list", "email:read", false],
      ["workspace.email.sender.register", "email:manage", true],
      ["workspace.email.sender.verifyDns", "email:manage", true],
      ["workspace.email.sender.setStatus", "email:manage", true],
      ["workspace.email.dispatch.list", "email:manage", false],
      ["workspace.email.dispatch.reconcile", "email:manage", true],
      ["workspace.notificationDelivery.enqueue", "notification:deliver", true],
      ["workspace.notificationDelivery.pending", "notification:deliver", false],
      ["workspace.notificationDelivery.claim", "notification:deliver", true],
      ["workspace.notificationDelivery.authorize", "notification:deliver", false],
      ["workspace.notificationDelivery.finish", "notification:deliver", true],
      ["workspace.notificationDelivery.list", "approval:read", false],
      ["workspace.suppressionMirror.enqueue", "suppression:mirror", true],
    ],
  );
  for (const permission of [
    "customer:read",
    "customer:write",
    "person:read",
    "person:write",
    "member:read",
    "agent:manage",
    "notification:read",
    "notification:create",
    "notification:deliver",
    "audit:read",
    "record-activity:read",
    "audit:retain",
    "app:manage",
    "custom-module:read",
    "custom-module:write",
    "approval:read",
    "approval:manage",
    "approval:checkpoint",
    "connection:read",
    "connection:manage",
    "personal-token:self",
    "suppression:reconcile",
    "email:read",
    "email:manage",
    "email:dispatch",
  ])
    assert.ok(workspaceManifest.permissions.includes(permission), permission);
});

// Integration tests. Run only when DATABASE_URL is set.
const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let close: (() => Promise<void>) | undefined;
before(async () => {
  if (!url) return;
  ({ db, close } = createDb(url));
  await migrateCore(db);
});
after(async () => {
  await close?.();
});

async function person(name: string, organizationId: string | null, role: "owner" | "editor" | "viewer" = "editor") {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  if (organizationId) await setMembership(db, organizationId, id, role);
  return id;
}
function platform() {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  plugins.register(workspacePlugin.manifest);
  workspacePlugin.install({
    configurations: new ConfigurationRegistry(),
    actions,
    attributes: new AttributeRegistry(plugins),
    bus: new InMemoryEventBus(),
    execute: () => Promise.reject(new Error("unused")),
    ports: new PortRegistry(plugins),
  });
  return new ActionRuntime(db, actions);
}

test(
  "workspace lists tenant companies and current members by ID with pagination and live membership",
  { skip },
  async () => {
    const runtime = platform();
    const org = `workspace-${randomUUID()}`;
    const other = `workspace-${randomUUID()}`;
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    for (const [index, id] of ids.entries())
      await db
        .insert(companies)
        .values({ organizationId: org, id, name: `Example company ${index}` });
    await db
      .insert(companies)
      .values({ organizationId: other, id: randomUUID(), name: "Other tenant" });
    const owner = await person("Example owner", org, "owner");
    const viewer = await person("Example viewer", org, "viewer");
    await person("Other tenant member", other);
    const actor = (id: string): Principal => ({
      organizationId: org,
      actor: { kind: "user", id },
      permissions: ["customer:read", "member:read"],
    });
    const call = (principal: Principal, name: string, input: unknown) =>
      runtime.execute(name, input, principal);

    const first = z
      .array(WorkspaceCompany)
      .parse(await call(actor(viewer), "workspace.company.list", { limit: 2 }));
    assert.deepEqual(
      first.map((c) => c.id),
      ids.slice(0, 2),
    );
    const rest = z.array(WorkspaceCompany).parse(
      await call(actor(viewer), "workspace.company.list", {
        after: first.at(-1)!.id,
      }),
    );
    assert.deepEqual(
      rest.map((c) => c.name),
      ["Example company 2"],
    );

    const members = z
      .array(WorkspaceMember)
      .parse(await call(actor(owner), "workspace.member.list", {}));
    assert.deepEqual(
      members.map((m) => m.id),
      [owner, viewer].sort(),
    );
    assert.deepEqual(Object.keys(members[0]!).sort(), ["id", "name"]);
    const page = z.array(WorkspaceMember).parse(
      await call(actor(owner), "workspace.member.list", {
        limit: 1,
        after: members[0]!.id,
      }),
    );
    assert.deepEqual(page, [members[1]]);

    await assert.rejects(
      call(
        { ...actor(owner), permissions: ["customer:read"] },
        "workspace.member.list",
        {},
      ),
      /Missing permission: member:read/,
    );
    await assert.rejects(
      call(
        { ...actor(owner), permissions: ["member:read"] },
        "workspace.company.list",
        {},
      ),
      /Missing permission: customer:read/,
    );
    const outsider = await person("Former member", null);
    await assert.rejects(
      call(actor(outsider), "workspace.member.list", {}),
      /membership is required/,
    );
    // Host-trusted service principals (CLI, workers) may list without a membership row.
    assert.equal(
      z.array(WorkspaceMember).parse(
        await call(
          { ...actor(owner), actor: { kind: "service", id: "example-operator" } },
          "workspace.member.list",
          {},
        ),
      ).length,
      2,
    );
  },
);

test(
  "membership helpers report live roles and current member names only",
  { skip },
  async () => {
    const org = `workspace-${randomUUID()}`;
    const zed = await person("Zed member", org, "viewer");
    const amy = await person("Amy member", org, "owner");
    const outsider = await person("Outside person", `workspace-${randomUUID()}`);
    assert.equal(await workspaceRole(db, org, amy), "owner");
    assert.equal(await workspaceRole(db, org, outsider), null);
    assert.equal(await isWorkspaceMember(db, org, zed), true);
    assert.equal(await isWorkspaceMember(db, org, outsider), false);
    assert.deepEqual(
      (await workspaceMemberNames(db, org)).map((m) => m.name),
      ["Amy member", "Zed member"],
    );
    assert.deepEqual(
      await workspaceMemberNames(db, org, [zed, outsider]),
      [{ id: zed, name: "Zed member" }],
    );
    assert.deepEqual(await workspaceMemberNames(db, org, []), []);
    const ctx = (id: string, kind: "user" | "service" = "user") => ({
      organizationId: org,
      actor: { kind, id },
      permissions: [],
      tx: db,
    });
    assert.equal(await requireWorkspaceMember(ctx(zed)), "viewer");
    for (const denied of [ctx(outsider), ctx(amy, "service")])
      await assert.rejects(requireWorkspaceMember(denied), /membership is required/);
    await setMembership(db, org, zed, null);
    await assert.rejects(requireWorkspaceMember(ctx(zed)), /membership is required/);
  },
);

test(
  "EmailDispatchPort.dispatchTransactional uses Capture Resend key, falls back to enabled Broadcasts Resend key, and preserves EmailOutboundPort fallback",
  { skip },
  async () => {
    const received: Array<{
      authorization: string;
      idempotencyKey: string;
      body: Record<string, unknown>;
    }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          authorization: String(req.headers["authorization"] ?? ""),
          idempotencyKey: String(req.headers["idempotency-key"] ?? ""),
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `re_tx_${received.length}` }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const prevResendUrl = process.env["OWNEVERYTHING_RESEND_API_URL"];
    const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    const prevEmailKey = process.env["OWNEVERYTHING_EMAIL_API_KEY"];
    const prevAllowHttp = process.env["OWNEVERYTHING_RESEND_ALLOW_INSECURE_HTTP"];
    const appKeyBuf = randomBytes(32);
    process.env["OWNEVERYTHING_RESEND_API_URL"] = `http://127.0.0.1:${addr.port}`;
    process.env["OWNEVERYTHING_RESEND_ALLOW_INSECURE_HTTP"] = "1";
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = appKeyBuf.toString("base64");
    process.env["OWNEVERYTHING_EMAIL_API_KEY"] = "env_fallback_key";

    try {
      const portSent: Array<{ apiKey: string | undefined; to: string }> = [];
      const plugins = new PluginRegistry();
      plugins.register(workspaceManifest);
      plugins.register({
        name: "test-outbound",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [EmailOutboundPort.key],
      });
      const actions = new ActionRegistry(plugins);
      const ports = new PortRegistry(plugins);
      ports.provide("test-outbound", EmailOutboundPort, {
        provider: "agentmail",
        async send(input) {
          portSent.push({
            apiKey: input.credentials["apiKey"],
            to: input.message.to,
          });
          return {
            status: "sent",
            providerMessageId: `am_${portSent.length}`,
            internetMessageId: null,
            providerThreadId: null,
          };
        },
      });
      workspacePlugin.install({
        configurations: new ConfigurationRegistry(),
        actions,
        attributes: new AttributeRegistry(plugins),
        bus: new InMemoryEventBus(),
        execute: () => Promise.reject(new Error("unused")),
        ports,
      });

      const dispatchPort = ports.get(EmailDispatchPort);
      assert.ok(dispatchPort);

      const now = new Date();
      // 1) Enabled Broadcasts Resend key used as fallback when Capture has defaultConfirmationFrom but no emailApiKey.
      const orgBroadcasts = `workspace-${randomUUID()}`;
      await db.insert(workspaceApps).values([
        {
          organizationId: orgBroadcasts,
          appId: "capture",
          enabled: true,
          configJson: { defaultConfirmationFrom: "briefs@updates.example.test" },
          encryptedSecrets: null,
          secretKeys: [],
          version: 1,
          configuredAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          organizationId: orgBroadcasts,
          appId: "broadcasts",
          enabled: true,
          configJson: { defaultFromName: "Acme Updates" },
          encryptedSecrets: sealAppSecrets(
            { emailApiKey: "re_from_broadcasts" },
            appKeyBuf,
            orgBroadcasts,
            "broadcasts",
            1,
          ),
          secretKeys: ["emailApiKey"],
          version: 1,
          configuredAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      const r1 = await dispatchPort.dispatchTransactional(db, {
        organizationId: orgBroadcasts,
        senderAddress: "briefs@updates.example.test",
        to: "one@example.test",
        subject: "Confirm 1",
        text: "Confirm link 1",
        idempotencyKey: `doi-test-${randomUUID()}`,
      });
      assert.equal(r1.status, "sent");
      assert.equal(received.at(-1)?.authorization, "Bearer re_from_broadcasts");
      assert.equal(
        received.at(-1)?.body["from"],
        '"Acme Updates" <briefs@updates.example.test>',
      );

      // Unconfigured sender address still fails closed with sender_not_configured.
      const rUnconfigured = await dispatchPort.dispatchTransactional(db, {
        organizationId: orgBroadcasts,
        senderAddress: "other@updates.example.test",
        to: "one@example.test",
        subject: "Confirm blocked",
        text: "Confirm link blocked",
        idempotencyKey: `doi-test-${randomUUID()}`,
      });
      assert.equal(rUnconfigured.status, "rejected");
      assert.equal(rUnconfigured.code, "sender_not_configured");

      // 2) Capture emailApiKey and defaultConfirmationFromName take precedence over Broadcasts.
      await db
        .update(workspaceApps)
        .set({
          configJson: {
            defaultConfirmationFrom: "briefs@updates.example.test",
            defaultConfirmationFromName: "Acme Confirmations",
          },
          encryptedSecrets: sealAppSecrets(
            { emailApiKey: "re_from_capture" },
            appKeyBuf,
            orgBroadcasts,
            "capture",
            2,
          ),
          secretKeys: ["emailApiKey"],
          version: 2,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceApps.organizationId, orgBroadcasts),
            eq(workspaceApps.appId, "capture"),
          ),
        );
      const r2 = await dispatchPort.dispatchTransactional(db, {
        organizationId: orgBroadcasts,
        senderAddress: "briefs@updates.example.test",
        to: "two@example.test",
        subject: "Confirm 2",
        text: "Confirm link 2",
        idempotencyKey: `doi-test-${randomUUID()}`,
      });
      assert.equal(r2.status, "sent");
      assert.equal(received.at(-1)?.authorization, "Bearer re_from_capture");
      assert.equal(
        received.at(-1)?.body["from"],
        '"Acme Confirmations" <briefs@updates.example.test>',
      );

      // Explicit per-call fromName overrides workspace defaults.
      const r2Explicit = await dispatchPort.dispatchTransactional(db, {
        organizationId: orgBroadcasts,
        senderAddress: "briefs@updates.example.test",
        fromName: "Custom Desk",
        to: "two-b@example.test",
        subject: "Confirm 2b",
        text: "Confirm link 2b",
        idempotencyKey: `doi-test-${randomUUID()}`,
      });
      assert.equal(r2Explicit.status, "sent");
      assert.equal(
        received.at(-1)?.body["from"],
        '"Custom Desk" <briefs@updates.example.test>',
      );

      // 3) Disabled Broadcasts app does NOT supply its Resend key; falls back to EmailOutboundPort.
      const orgDisabled = `workspace-${randomUUID()}`;
      await db.insert(workspaceApps).values([
        {
          organizationId: orgDisabled,
          appId: "capture",
          enabled: true,
          configJson: { defaultConfirmationFrom: "confirm@example.test" },
          encryptedSecrets: null,
          secretKeys: [],
          version: 1,
          configuredAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          organizationId: orgDisabled,
          appId: "broadcasts",
          enabled: false,
          configJson: {},
          encryptedSecrets: sealAppSecrets(
            { emailApiKey: "re_disabled_broadcasts" },
            appKeyBuf,
            orgDisabled,
            "broadcasts",
            1,
          ),
          secretKeys: ["emailApiKey"],
          version: 1,
          configuredAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      const r3 = await dispatchPort.dispatchTransactional(db, {
        organizationId: orgDisabled,
        senderAddress: "confirm@example.test",
        to: "three@example.test",
        subject: "Confirm 3",
        text: "Confirm link 3",
        idempotencyKey: `doi-test-${randomUUID()}`,
      });
      assert.equal(r3.status, "sent");
      assert.equal(portSent.length, 1);
      assert.equal(portSent[0]?.apiKey, "env_fallback_key");
      assert.equal(portSent[0]?.to, "three@example.test");
    } finally {
      server.close();
      if (prevResendUrl === undefined) delete process.env["OWNEVERYTHING_RESEND_API_URL"];
      else process.env["OWNEVERYTHING_RESEND_API_URL"] = prevResendUrl;
      if (prevAppKey === undefined) delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      else process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppKey;
      if (prevEmailKey === undefined) delete process.env["OWNEVERYTHING_EMAIL_API_KEY"];
      else process.env["OWNEVERYTHING_EMAIL_API_KEY"] = prevEmailKey;
      if (prevAllowHttp === undefined) delete process.env["OWNEVERYTHING_RESEND_ALLOW_INSECURE_HTTP"];
      else process.env["OWNEVERYTHING_RESEND_ALLOW_INSECURE_HTTP"] = prevAllowHttp;
    }
  },
);
