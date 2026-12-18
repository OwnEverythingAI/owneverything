import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  AgentConnection,
  AgentIdentity,
  AgentProfile,
  BroadcastAudienceView,
  BroadcastSenderView,
  EmailSender,
  InboxResult,
  Invitation,
  OutboundMailboxView,
  PendingApprovalOutcome,
  WorkspaceAppView,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceConnectionView,
} from "@owneverything/contracts";
import { workspaceApprovals } from "@owneverything/core";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";
import { createDefaultPlugins } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const { skip } = skipWithoutDatabase();

const ENCRYPTION_ENV_KEYS = [
  "OWNEVERYTHING_APP_ENCRYPTION_KEY",
  "OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY",
  "OWNEVERYTHING_AGENT_ENCRYPTION_KEY",
  "OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY",
  "OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY",
  "OWNEVERYTHING_INBOX_ENCRYPTION_KEY",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let t: TestPlatform;

before(async () => {
  if (skip) return;
  savedEnv = {};
  for (const key of ENCRYPTION_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    process.env[key] = randomBytes(32).toString("base64");
  }
  t = await createTestPlatform({
    plugins: createDefaultPlugins({
      ...process.env,
      NODE_ENV: "test",
    }),
  });
});

after(async () => {
  await t?.close();
  for (const key of ENCRYPTION_ENV_KEYS) {
    const prev = savedEnv[key];
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
});

test("secret-bearing module and workspace actions are marked governanceExcluded and non-automationCallable", { skip }, () => {
  const expectedExcluded = [
    "broadcasts.sender.register",
    "broadcasts.sender.update",
    "inbox.mailbox.configureWebhook",
    "outbound.mailbox.register",
    "outbound.mailbox.update",
    "agents.profile.save",
    "agents.connection.save",
    "agents.template.instantiate",
    "workspace.app.configure",
    "workspace.connection.create",
  ] as const;

  for (const name of expectedExcluded) {
    const def = t.platform.actions.get(name);
    assert.ok(def, `Expected action ${name} to be registered`);
    assert.equal(def.governanceExcluded, true, `${name} must set governanceExcluded: true`);
    assert.equal(def.automationCallable, false, `${name} must set automationCallable: false`);
  }
});

test(
  "broad Extra Checks policy does not intercept secret-bearing actions or leak plaintext secrets into workspace_approvals",
  { skip },
  async () => {
    const organizationId = `org-${randomUUID()}`;
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions,
    });
    const asOwner = call(t.platform, owner.principal);

    for (const appId of ["crm", "broadcasts", "inbox", "outbound", "agents", "support"]) {
      await asOwner("workspace.app.enable", { appId });
    }

    // Pre-register infrastructure prerequisites that are not under test here.
    const outboundAddress = `rep-${randomUUID().slice(0, 8)}@out.example.test`;
    const outboundCoreSender = EmailSender.parse(
      await asOwner("workspace.email.sender.register", {
        senderKey: `outbound:${outboundAddress}`,
        module: "outbound",
        fromAddress: outboundAddress,
        mailLane: "outbound_1to1",
        providerKind: "agentmail",
        transport: "email.outbound",
      }),
    );

    const existingAgentId = `agent:secret-profile-${randomUUID().slice(0, 8)}`;
    await asOwner("workspace.agent.register", {
      agentId: existingAgentId,
      name: "Webhook Profile Agent",
      responsibleUserId: owner.userId,
    });

    // Publish a broad extraChecks require_approval policy across all target modules.
    await asOwner("workspace.approval.policy.publish", {
      content: {
        schemaVersion: 2,
        humanConfirmationForAiSends: true,
        fourEyesApproval: true,
        extraChecks: [
          {
            id: "broad-module-gate",
            name: "Require approval for all covered module mutations",
            enabled: true,
            modules: ["broadcasts", "inbox", "outbound", "agents", "workspace"],
            effect: "require_approval",
            approverEligibility: "owner_only",
            requireFourEyes: true,
          },
        ],
        trustGrants: [],
      },
      expectedRevision: null,
    });

    const secrets = {
      broadcastApiKey: `re_secret_${randomUUID()}`,
      broadcastWebhookSecret: `whsec_${randomBytes(24).toString("base64")}`,
      broadcastRotatedApiKey: `re_rotated_${randomUUID()}`,
      broadcastRotatedWebhookSecret: `whsec_${randomBytes(24).toString("base64")}`,
      inboxApiKey: `am_inbox_${randomUUID()}`,
      inboxWebhookSecret: `whsec_${randomBytes(24).toString("base64")}`,
      outboundApiKey: `re_outbound_${randomUUID()}`,
      outboundRotatedApiKey: `re_outbound_v2_${randomUUID()}`,
      agentConnectionApiKey: `sk-agent-${randomUUID()}`,
      agentProfileWebhookSecret: `whsec-profile-${randomUUID()}`,
      agentTemplateWebhookSecret: `whsec-template-${randomUUID()}`,
      supportEmailApiKey: `am_support_${randomUUID()}`,
      supportEmailWebhookSecret: `whsec_support_${randomUUID()}`,
      slackBotToken: `xoxb-secret-${randomUUID()}`,
      invitationToken: randomBytes(32).toString("hex"),
    };

    // 1. broadcasts.sender.register + broadcasts.sender.update
    const registeredBroadcastSender = BroadcastSenderView.parse(
      await asOwner("broadcasts.sender.register", {
        senderKey: "broad-secret-sender",
        label: "Secret Sender",
        providerKind: "resend",
        fromAddress: `news-${randomUUID().slice(0, 6)}@mail.example.test`,
        apiKey: secrets.broadcastApiKey,
        webhookSecret: secrets.broadcastWebhookSecret,
      }),
    );
    const updatedBroadcastSender = BroadcastSenderView.parse(
      await asOwner("broadcasts.sender.update", {
        id: registeredBroadcastSender.id,
        expectedVersion: registeredBroadcastSender.version,
        apiKey: secrets.broadcastRotatedApiKey,
        webhookSecret: secrets.broadcastRotatedWebhookSecret,
      }),
    );
    assert.equal(updatedBroadcastSender.credentialVersion, 2);

    // 2. inbox.mailbox.configureWebhook
    const inboxMailbox = InboxResult.parse(
      await asOwner("inbox.mailbox.configureWebhook", {
        name: "Webhook Mailbox",
        provider: "resend",
        email: `inbox-${randomUUID().slice(0, 6)}@mail.example.test`,
        apiKey: secrets.inboxApiKey,
        webhookSecret: secrets.inboxWebhookSecret,
      }),
    );
    assert.ok(inboxMailbox.id);

    // 3. outbound.mailbox.register + outbound.mailbox.update
    const registeredOutboundMailbox = OutboundMailboxView.parse(
      await asOwner("outbound.mailbox.register", {
        emailSenderId: outboundCoreSender.id,
        label: "Outbound Secret Mailbox",
        providerKind: "agentmail",
        fromAddress: outboundAddress,
        apiKey: secrets.outboundApiKey,
        minSpacingSeconds: 10,
      }),
    );
    const updatedOutboundMailbox = OutboundMailboxView.parse(
      await asOwner("outbound.mailbox.update", {
        id: registeredOutboundMailbox.id,
        expectedVersion: registeredOutboundMailbox.version,
        apiKey: secrets.outboundRotatedApiKey,
      }),
    );
    assert.equal(updatedOutboundMailbox.credentialVersion, 2);

    // 4. agents.connection.save
    const savedAgentConnection = AgentConnection.parse(
      await asOwner("agents.connection.save", {
        id: null,
        expectedVersion: null,
        name: "OpenAI Secret Connection",
        provider: "openai",
        apiKey: secrets.agentConnectionApiKey,
        models: [
          {
            id: "gpt-4o",
            inputMicroUsdPerMillion: 2_500_000,
            outputMicroUsdPerMillion: 10_000_000,
          },
        ],
      }),
    );
    assert.equal(savedAgentConnection.provider, "openai");

    // 5. agents.profile.save
    const savedAgentProfile = AgentProfile.parse(
      await asOwner("agents.profile.save", {
        agentId: existingAgentId,
        runnerKind: "webhook",
        webhookConfig: {
          url: "http://127.0.0.1:4100/webhook",
          secret: secrets.agentProfileWebhookSecret,
          timeoutMs: 15_000,
        },
      }),
    );
    assert.equal(savedAgentProfile.webhookConfig?.hasSecret, true);

    // 6. agents.template.instantiate
    const instantiatedTemplate = z
      .object({ identity: AgentIdentity, profile: AgentProfile })
      .parse(
        await asOwner("agents.template.instantiate", {
          templateId: "support-triager",
          agentId: `agent:tpl-secret-${randomUUID().slice(0, 8)}`,
          responsibleUserId: owner.userId,
          runnerKind: "webhook",
          webhookConfig: {
            url: "http://127.0.0.1:4101/webhook",
            secret: secrets.agentTemplateWebhookSecret,
            timeoutMs: 15_000,
          },
        }),
      );
    assert.equal(instantiatedTemplate.profile.webhookConfig?.hasSecret, true);

    // 7. workspace.app.configure
    const configuredSupportApp = WorkspaceAppView.parse(
      await asOwner("workspace.app.configure", {
        appId: "support",
        config: { emailInbox: `help-${randomUUID().slice(0, 6)}@example.test` },
        secrets: {
          emailApiKey: secrets.supportEmailApiKey,
          emailWebhookSecret: secrets.supportEmailWebhookSecret,
        },
      }),
    );
    assert.equal(configuredSupportApp.id, "support");

    // 8. workspace.connection.create
    const createdWorkspaceConnection = WorkspaceConnectionView.parse(
      await asOwner("workspace.connection.create", {
        domain: "chat",
        provider: "slack",
        label: "Slack Secret App",
        kind: "custom",
        scope: "workspace",
        metadata: { teamId: `T${randomUUID().slice(0, 8).toUpperCase()}` },
        secrets: { botToken: secrets.slackBotToken },
      }),
    );
    assert.equal(createdWorkspaceConnection.provider, "slack");

    // 9. team.invitation.create
    const invitation = Invitation.parse(
      await asOwner("team.invitation.create", {
        email: `invitee-${randomUUID().slice(0, 6)}@example.test`,
        role: "editor",
        token: secrets.invitationToken,
      }),
    );
    assert.ok(invitation.id);

    // Verify ZERO workspace_approvals rows exist and ZERO secrets appear in approval APIs.
    const dbApprovalRows = await t.platform.db
      .select()
      .from(workspaceApprovals)
      .where(eq(workspaceApprovals.organizationId, organizationId));
    assert.equal(dbApprovalRows.length, 0);

    const listedPending = WorkspaceApprovalPage.parse(
      await asOwner("workspace.approval.list", { status: "pending" }),
    );
    assert.equal(listedPending.rows.length, 0);

    const listedAll = WorkspaceApprovalPage.parse(
      await asOwner("workspace.approval.list", {}),
    );
    assert.equal(listedAll.rows.length, 0);

    await expectActionError(
      asOwner("workspace.approval.get", { id: randomUUID() }),
      "NOT_FOUND",
    );

    const serializedApprovals = JSON.stringify({ dbApprovalRows, listedAll });
    for (const [label, secretValue] of Object.entries(secrets)) {
      assert.equal(
        serializedApprovals.includes(secretValue),
        false,
        `Approval surface leaked secret ${label}`,
      );
    }

    // Confirm the same broad Extra Checks rule DOES intercept non-excluded mutations.
    const nonExcludedOrg = `org-${randomUUID()}`;
    const nonExcludedOwner = await createMember(t.platform, nonExcludedOrg, "owner", {
      rolePermissions,
    });
    const asNonExcludedOwner = call(t.platform, nonExcludedOwner.principal);
    await asNonExcludedOwner("workspace.app.enable", { appId: "broadcasts" });
    await asNonExcludedOwner("workspace.approval.policy.publish", {
      content: {
        schemaVersion: 2,
        humanConfirmationForAiSends: true,
        fourEyesApproval: true,
        extraChecks: [
          {
            id: "broad-module-gate",
            name: "Require approval for all covered module mutations",
            enabled: true,
            modules: ["broadcasts", "inbox", "outbound", "agents", "workspace"],
            effect: "require_approval",
            approverEligibility: "owner_only",
            requireFourEyes: true,
          },
        ],
        trustGrants: [],
      },
      expectedRevision: null,
    });

    const intercepted = PendingApprovalOutcome.parse(
      await asNonExcludedOwner("broadcasts.audience.create", {
        name: "Intercepted Audience",
        slug: `aud-${randomUUID().slice(0, 6)}`,
        topicKey: "news",
      }),
    );
    assert.equal(intercepted.status, "pending_approval");
    assert.ok(BroadcastAudienceView);

    const fetchedApproval = WorkspaceApproval.parse(
      await asNonExcludedOwner("workspace.approval.get", {
        id: intercepted.approvalId,
      }),
    );
    assert.equal(fetchedApproval.action, "broadcasts.audience.create");
  },
);
