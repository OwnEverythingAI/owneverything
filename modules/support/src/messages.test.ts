import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import {
  EmailOutboundPort,
  PLUGIN_API_VERSION,
  TicketMessagePage,
  TicketRecord,
  TicketReplyResult,
  type EmailOutbound,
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
  personalMcpTokens,
  personalTokenHash,
  setWorkspaceAppEnabled,
  withDnsResolver,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { replySubject, isInternetMessageId } from "./email.ts";
import { messagesForAgents } from "./messages.ts";
import { messages } from "./schema.ts";
import { createSupportServerPlugin } from "./server.ts";
import { runSupportEmailOnce } from "./email-worker.ts";

const row = {
  id: "6f0c9f3e-52a4-4a4e-8a0e-2e3f8f8d9b01",
  ticketId: "6f0c9f3e-52a4-4a4e-8a0e-2e3f8f8d9b02",
  direction: "inbound" as const,
  status: "received" as const,
  from: "Jane Doe <jane@example.com>",
  to: "support@example.test",
  subject: "Question",
  body: "x".repeat(3000),
  truncated: false,
  hasAttachments: false,
  version: 1,
  createdBy: { kind: "service" as const, id: "support.email.inbound" },
  approvedBy: null,
  approvedAt: null,
  sentAt: "2026-12-10T10:00:00.000Z",
  providerMessageId: "<abc@mail.example.com>",
  error: null,
  createdAt: "2026-12-10T10:00:01.000Z",
  updatedAt: "2026-12-10T10:00:01.000Z",
};
const page = TicketMessagePage.parse({
  rows: [row, { ...row, id: row.ticketId, body: "Short." }],
  total: 12,
  nextOffset: 2,
});

test("an AI client reads ten concise messages by default, each with a bounded text", () => {
  assert.deepEqual(messagesForAgents.defaults, { limit: 10 });
  const concise = messagesForAgents.present!(page, {
    detail: "concise",
    input: {},
  }) as { rows: Record<string, unknown>[]; total: number; nextOffset: number };
  assert.equal(concise.total, 12);
  assert.equal(concise.nextOffset, 2);
  const [long, short] = concise.rows;
  // The ID and version a reply action needs, and no null fields.
  assert.deepEqual(Object.keys(long!).sort(), [
    "body",
    "bodyCut",
    "createdAt",
    "direction",
    "from",
    "id",
    "sentAt",
    "status",
    "subject",
    "to",
    "version",
  ]);
  assert.equal((long!["body"] as string).length, 800);
  assert.equal(long!["bodyCut"], true);
  assert.equal(short!["body"], "Short.");
  assert.equal("bodyCut" in short!, false);
  // The declared schema describes what is returned.
  messagesForAgents.output!.parse(concise);
  assert.ok(JSON.stringify(concise).length < 2500);
});

test("a detailed result is the action's own page", () => {
  assert.equal(
    messagesForAgents.present!(page, { detail: "detailed", input: {} }),
    page,
  );
  messagesForAgents.output!.parse(page);
});

test("reply subjects carry one Re: on one line", () => {
  assert.equal(replySubject("Question"), "Re: Question");
  assert.equal(replySubject("RE: Question"), "RE: Question");
  assert.equal(replySubject("Two\r\nlines"), "Re: Two lines");
  assert.equal(replySubject("  "), "Re: Your request");
  assert.equal(replySubject("x".repeat(500)).length, 200);
});

test("only a bracketed Message-ID counts as one", () => {
  assert.equal(isInternetMessageId("<abc@mail.example.com>"), true);
  assert.equal(isInternetMessageId("msg_123"), false);
  assert.equal(isInternetMessageId("<a b@c>"), false);
});

const DATABASE_URL = process.env["DATABASE_URL"];
const skipDb = !DATABASE_URL && "DATABASE_URL not set";

test(
  "support.reply.send Trust Grant opt-in pins executionAuthorizationId through worker sendable, beforeClaimCheck, and chokepoint",
  { skip: skipDb },
  async () => {
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= Buffer.alloc(32, 7).toString("base64");
    const connection = createDb(DATABASE_URL!);
    try {
      await migrateCore(connection.db);
      const plugins = new PluginRegistry();
      const configurations = new ConfigurationRegistry();
      const actions = new ActionRegistry(plugins);
      const attributes = new AttributeRegistry(plugins);
      const bus = new InMemoryEventBus();
      const ports = new PortRegistry(plugins);
      const workers = new WorkerLoopRegistry(plugins);
      const runtime = new ActionRuntime(connection.db, actions, bus, ports);

      const sentEmails: OutboundEmail[] = [];
      const emailPlugin: ServerPlugin = {
        manifest: {
          name: "test-support-email",
          version: "1.0.0",
          apiVersion: `^${PLUGIN_API_VERSION}`,
          entities: [],
          permissions: [],
          publishes: [],
          subscribes: [],
          actions: [],
          provides: [EmailOutboundPort.key],
        },
        install({ ports: p }) {
          const adapter: EmailOutbound = {
            provider: "custom",
            async send({ message }) {
              sentEmails.push(message);
              return {
                status: "sent",
                providerMessageId: `<sup_tg_${sentEmails.length}@resend.example>`,
                internetMessageId: `<sup_tg_${sentEmails.length}@resend.example>`,
                providerThreadId: null,
              };
            },
          };
          p.provide("test-support-email", EmailOutboundPort, adapter);
        },
      };

      const rolePermissions = {
        owner: [
          ...workspacePlugin.manifest.permissions,
          "support:read",
          "support:write",
          "support:send",
          "support:manage",
        ],
        editor: ["support:read", "support:write", "support:send"],
        viewer: ["support:read"],
      } as const;
      const supportPlugin = createSupportServerPlugin({ rolePermissions });
      await supportPlugin.migrate?.(connection.db);

      for (const plugin of [workspacePlugin, emailPlugin, supportPlugin]) {
        plugins.register(plugin.manifest);
        plugin.install({
          actions,
          configurations,
          attributes,
          bus,
          execute: runtime.execute.bind(runtime),
          ports,
          workers,
        });
      }

      assert.equal(actions.get("support.reply.send").allowPolicyGrant, true);
      assert.equal(actions.get("support.reply.send").hasCircuitBreaker, false);

      const orgId = `support-tg-${randomUUID()}`;
      const ownerId = randomUUID();
      await connection.db.execute(
        sql`insert into auth_user (id, name, email, email_verified, created_at, updated_at) values (${ownerId}, 'Support Owner', ${`${ownerId}@example.test`}, false, now(), now())`,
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
        {
          appId: "support",
          config: { emailInbox: "desk@support-tg.test" },
          secrets: { emailApiKey: "sup_key_tg" },
        },
        ownerP,
        randomUUID(),
      );
      await runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "support:default",
          module: "support",
          fromAddress: "desk@support-tg.test",
          mailLane: "transactional",
          providerKind: "custom",
          transport: "email.outbound",
        },
        ownerP,
        randomUUID(),
      );

      const tokenId = randomUUID();
      await connection.db.insert(personalMcpTokens).values({
        organizationId: orgId,
        id: tokenId,
        userId: ownerId,
        name: "Support Grant AI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const personalAiP: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: ownerId,
          personalAi: {
            tokenId,
            name: "Support Grant AI",
            authMethod: "token",
          },
        },
        permissions: [...rolePermissions.owner],
      };

      const expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString();
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          expectedRevision: null,
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [
              {
                id: "tg-support-send",
                name: "Auto Support Reply Send",
                enabled: true,
                actor: { kind: "personal_ai", tokenId },
                action: "support.reply.send",
                mode: "auto",
                duration: "30d",
                expiresAt,
                budget: {
                  maxExecutionsPerWindow: 10,
                  windowHours: 24,
                  maxRecipientsPerExecution: 1,
                },
                pinnedScope: {
                  senderIds: ["desk@support-tg.test"],
                },
                createdByUserId: ownerId,
              },
            ],
          },
        },
        ownerP,
        randomUUID(),
      );

      const ticket = TicketRecord.parse(
        await runtime.execute(
          "support.ticket.create",
          {
            subject: "Cannot log in",
            requesterEmail: "cust1@buyer.test",
          },
          ownerP,
          randomUUID(),
        ),
      );

      // 1. Grant authorizes support.reply.send -> worker dispatches cleanly.
      const draft1 = TicketReplyResult.parse(
        await runtime.execute(
          "support.reply.save",
          {
            ticketId: ticket.id,
            body: "Please reset your password.",
          },
          ownerP,
          randomUUID(),
        ),
      );
      await runtime.execute(
        "support.reply.send",
        { id: draft1.id, expectedVersion: draft1.version },
        personalAiP,
        randomUUID(),
      );
      const [msg1] = await connection.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, orgId),
            eq(messages.id, draft1.id),
          ),
        );
      assert.ok(msg1?.executionAuthorizationId);

      await withDnsResolver(
        {
          resolveTxt: async () => [],
          resolveMx: async () => [{ exchange: "mx.buyer.test", priority: 10 }],
        },
        () => runSupportEmailOnce({ runtime, db: connection.db, ports }, orgId),
      );
      assert.equal(sentEmails.length, 1);
      assert.equal(sentEmails[0]?.to, "cust1@buyer.test");

      // 2. Grant authorizes draft2, then Emergency Pause blocks worker before dispatch.
      const draft2 = TicketReplyResult.parse(
        await runtime.execute(
          "support.reply.save",
          {
            ticketId: ticket.id,
            body: "Following up.",
          },
          ownerP,
          randomUUID(),
        ),
      );
      await runtime.execute(
        "support.reply.send",
        { id: draft2.id, expectedVersion: draft2.version },
        personalAiP,
        randomUUID(),
      );
      await runtime.execute(
        "workspace.approval.emergencyPause.set",
        { paused: true },
        ownerP,
        randomUUID(),
      );
      await withDnsResolver(
        {
          resolveTxt: async () => [],
          resolveMx: async () => [{ exchange: "mx.buyer.test", priority: 10 }],
        },
        () => runSupportEmailOnce({ runtime, db: connection.db, ports }, orgId),
      );
      assert.equal(sentEmails.length, 1);
      const [msg2] = await connection.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, orgId),
            eq(messages.id, draft2.id),
          ),
        );
      assert.equal(msg2?.status, "cancelled");
    } finally {
      await connection.close();
    }
  },
);
