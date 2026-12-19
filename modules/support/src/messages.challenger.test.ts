import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EmailOutboundPort,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  TicketRecord,
  TicketReplyResult,
  type OutboundEmail,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  WorkerLoopRegistry,
  createDb,
  migrateCore,
  setWorkspaceAppEnabled,
  withDnsResolver,
  type Principal,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { runSupportEmailOnce } from "./email-worker.ts";
import { messages } from "./schema.ts";
import { createSupportServerPlugin } from "./server.ts";

const dbUrl = process.env["DATABASE_URL"];
const skip = dbUrl ? false : "DATABASE_URL not set";

let connection: ReturnType<typeof createDb>;
let prevKey: string | undefined;

before(async () => {
  if (!dbUrl) return;
  prevKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  if (!process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]) {
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = randomBytes(32).toString("base64");
  }
  connection = createDb(dbUrl);
  await migrateCore(connection.db);
});

after(async () => {
  if (connection) await connection.close();
  if (prevKey === undefined) delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  else process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevKey;
});

test(
  "Challenger Support: recipient email tampering after human approval (basis: approval) must fail closed in support email worker",
  { skip },
  async () => {
    const sentEmails: OutboundEmail[] = [];
    const plugins = new PluginRegistry();
    const actions = new ActionRegistry(plugins);
    const configurations = new ConfigurationRegistry();
    const attributes = new AttributeRegistry(plugins);
    const bus = new InMemoryEventBus();
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(connection.db, actions, bus, ports);

    plugins.register({
      name: "support-chal-email",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      provides: [EmailOutboundPort.key],
    });
    ports.provide("support-chal-email", EmailOutboundPort, {
      provider: "custom",
      async send({ message }) {
        sentEmails.push(message);
        return {
          status: "sent",
          providerMessageId: `sup_chal_${randomUUID()}`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    });
    const rolePermissions = {
      owner: [...workspacePlugin.manifest.permissions, "support:read", "support:write", "support:send", "support:manage"],
      editor: ["support:read", "support:write", "support:send"],
      viewer: ["support:read"],
    } as const;
    const supportPlugin = createSupportServerPlugin({ rolePermissions });
    await supportPlugin.migrate?.(connection.db);

    for (const p of [workspacePlugin, supportPlugin]) {
      plugins.register(p.manifest);
      p.install({
        actions,
        configurations,
        attributes,
        bus,
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    const orgId = `support-chal-${randomUUID()}`;
    const ownerId = randomUUID();
    await connection.db.execute(
      sql`insert into auth_user (id, name, email, email_verified, created_at, updated_at) values (${ownerId}, 'Sup Chal', ${`${ownerId}@example.test`}, false, now(), now())`,
    );
    await connection.db.execute(
      sql`insert into memberships (organization_id, user_id, version, role) values (${orgId}, ${ownerId}, 1, 'owner')`,
    );
    await setWorkspaceAppEnabled(connection.db, orgId, "support", true);

    const ownerP: Principal = {
      organizationId: orgId,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    await runtime.execute(
      "workspace.app.configure",
      { appId: "support", config: { emailInbox: "desk@sup-chal.test" }, secrets: { emailApiKey: "sup_key_chal" } },
      ownerP,
      randomUUID(),
    );
    await runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "support:default",
        module: "support",
        fromAddress: "desk@sup-chal.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      ownerP,
      randomUUID(),
    );

    const agentId = `agent:sup-chal-${randomUUID().slice(0, 6)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Sup Chal Agent",
        responsibleUserId: ownerId,
        autonomyPolicy: { ...DEFAULT_AGENT_AUTONOMY_POLICY, external_effect: "approve" },
      },
      ownerP,
      randomUUID(),
    );

    const ticket = TicketRecord.parse(
      await runtime.execute(
        "support.ticket.create",
        { subject: "Help", requesterEmail: "legit@buyer.test" },
        ownerP,
        randomUUID(),
      ),
    );
    const agentP: Principal = {
      organizationId: orgId,
      actor: { kind: "agent", id: agentId },
      permissions: ["support:write", "support:send", "support:read"],
    };
    const draft = TicketReplyResult.parse(
      await runtime.execute("support.reply.save", { ticketId: ticket.id, body: "Reply body." }, agentP, randomUUID()),
    );
    const pending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.reply.send",
        { id: draft.id, expectedVersion: draft.version },
        agentP,
        randomUUID(),
      ),
    );
    await runtime.execute("workspace.approval.approve", { id: pending.approvalId }, ownerP, randomUUID());

    // Tamper recipient after human approval
    await connection.db
      .update(messages)
      .set({ to: "attacker@evil.test" })
      .where(and(eq(messages.organizationId, orgId), eq(messages.id, draft.id)));

    await withDnsResolver(
      { resolveTxt: async () => [], resolveMx: async () => [{ exchange: "mx.evil.test", priority: 10 }] },
      () => runSupportEmailOnce({ runtime, db: connection.db, ports }, orgId),
    );

    assert.equal(
      sentEmails.length,
      0,
      `Support email MUST NOT be sent to tampered recipient (got ${JSON.stringify(sentEmails.map((m) => m.to))})`,
    );
  },
);
