import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  APP_CATALOG,
  BroadcastCampaignPage,
  BroadcastCampaignView,
  BroadcastSenderView,
  BroadcastSuppressionPage,
  ContactRecord,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PendingApprovalOutcome,
  WorkspaceAppView,
  WorkspaceApproval,
} from "@owneverything/contracts";
import { withDnsResolver, type DnsResolver } from "@owneverything/core";
import { signCampaignUnsubscribeToken } from "@owneverything/mod-broadcasts/unsubscribe";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { handleBroadcastUnsubscribe } from "./broadcasts.ts";
import {
  createDefaultPlugins,
  resolveCapturePublicBaseUrl,
} from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= randomBytes(32).toString(
  "base64",
);

test("broadcasts catalog entry and role permissions enforce least privilege", () => {
  const entry = APP_CATALOG.find((app) => app.id === "broadcasts");
  assert.ok(entry, "broadcasts must be registered in APP_CATALOG");
  assert.equal(entry.category, "communication");
  assert.equal(entry.starter, false);
  assert.equal(entry.defaultEnabled, false);

  assert.deepEqual(
    rolePermissions.owner.filter((p) => p.startsWith("broadcasts:")).sort(),
    [
      "broadcasts:manage",
      "broadcasts:read",
      "broadcasts:send",
      "broadcasts:write",
    ],
  );
  assert.ok(
    !rolePermissions.owner.includes("broadcasts:mail"),
    "broadcasts:mail is strictly service-only",
  );
  assert.ok(
    !rolePermissions.owner.includes("broadcasts:ingest"),
    "broadcasts:ingest is strictly service-only",
  );
  assert.deepEqual(
    rolePermissions.editor.filter((p) => p.startsWith("broadcasts:")).sort(),
    ["broadcasts:read", "broadcasts:send", "broadcasts:write"],
  );
  assert.deepEqual(
    rolePermissions.viewer.filter((p) => p.startsWith("broadcasts:")).sort(),
    ["broadcasts:read"],
  );
});

test("handleBroadcastUnsubscribe fails closed with 503 when workspace is unconfigured", async () => {
  const getRes = await handleBroadcastUnsubscribe(
    new Request(
      "https://workspace.example.test/api/broadcasts/unsubscribe?token=v1.abc.def",
      { method: "GET" },
    ),
    null,
  );
  assert.equal(getRes.status, 503);

  const postRes = await handleBroadcastUnsubscribe(
    new Request("https://workspace.example.test/api/broadcasts/unsubscribe", {
      method: "POST",
      body: "List-Unsubscribe=One-Click",
    }),
    null,
  );
  assert.equal(postRes.status, 503);

  assert.equal(
    resolveCapturePublicBaseUrl({
      OWNEVERYTHING_PUBLIC_URL: "https://user:pass@workspace.example.test",
    }),
    undefined,
  );
});

test(
  "composed host platform gates broadcasts until enabled, enforces agent approval on send/schedule, and handles RFC 8058 GET/POST unsubscribe",
  skipWithoutDatabase(),
  async () => {
    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        OWNEVERYTHING_PUBLIC_URL: "https://workspace.example.test",
      }),
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const editor = await createMember(
        f.platform,
        f.organizationId,
        "editor",
        { rolePermissions },
      );
      const viewer = await createMember(
        f.platform,
        f.organizationId,
        "viewer",
        { rolePermissions },
      );
      const asOwner = call(f.platform, owner.principal);
      const asEditor = call(f.platform, editor.principal);
      const asViewer = call(f.platform, viewer.principal);

      const unsubscribeWorkspace = {
        config: { organizationId: f.organizationId },
        platform: f.platform,
      } as Parameters<typeof handleBroadcastUnsubscribe>[1];

      // Broadcasts is a catalog app: disabled by default in APP_CATALOG.
      const apps = WorkspaceAppView.array().parse(
        await asOwner("workspace.app.list", {}),
      );
      const broadcastsApp = apps.find((app) => app.id === "broadcasts");
      assert.equal(broadcastsApp?.enabled, false);
      await expectActionError(
        asOwner("broadcasts.campaign.list", {}),
        "FORBIDDEN",
        /disabled/i,
      );

      // Unsubscribe endpoint returns 404 when Broadcasts is disabled.
      const disabledGet = await handleBroadcastUnsubscribe(
        new Request(
          "https://workspace.example.test/api/broadcasts/unsubscribe?token=v1.abc.def",
          { method: "GET" },
        ),
        unsubscribeWorkspace,
      );
      assert.equal(disabledGet.status, 404);
      const disabledPost = await handleBroadcastUnsubscribe(
        new Request(
          "https://workspace.example.test/api/broadcasts/unsubscribe?token=v1.abc.def",
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: "List-Unsubscribe=One-Click",
          },
        ),
        unsubscribeWorkspace,
      );
      assert.equal(disabledPost.status, 404);

      // Enable CRM and Broadcasts.
      await asOwner("workspace.app.enable", { appId: "crm" });
      await asOwner("workspace.app.enable", { appId: "broadcasts" });

      const unsubscribeSecret = `unsub_${randomBytes(24).toString("hex")}`;
      await asOwner("workspace.app.configure", {
        appId: "broadcasts",
        config: {
          defaultFromName: "Updates Team",
          defaultFromEmail: "updates@acme.example.test",
        },
        secrets: {
          emailApiKey: `mail_${randomBytes(16).toString("hex")}`,
          unsubscribeSigningSecret: unsubscribeSecret,
        },
      });

      // Viewer cannot create campaigns.
      await expectActionError(
        asViewer("broadcasts.campaign.create", {
          name: "Viewer attempt",
          subject: "Blocked",
          bodyMarkdown: "Nope",
        }),
        "FORBIDDEN",
      );

      // Editor creates a draft campaign; viewer can list and read it.
      const draft = BroadcastCampaignView.parse(
        await asEditor("broadcasts.campaign.create", {
          name: "Product Newsletter",
          subject: "December Release",
          bodyMarkdown: "Here is what shipped this month.",
        }),
      );
      assert.equal(draft.status, "draft");
      assert.equal(draft.fromName, "Updates Team");

      const listed = BroadcastCampaignPage.parse(
        await asViewer("broadcasts.campaign.list", {}),
      );
      assert.equal(listed.rows.length, 1);
      assert.equal(listed.rows[0]?.id, draft.id);

      // Invalid/tampered token fails closed with 400 on GET and POST.
      const badGet = await handleBroadcastUnsubscribe(
        new Request(
          "https://workspace.example.test/api/broadcasts/unsubscribe?token=v1.tampered.sig",
          { method: "GET" },
        ),
        unsubscribeWorkspace,
      );
      assert.equal(badGet.status, 400);
      const badPost = await handleBroadcastUnsubscribe(
        new Request(
          "https://workspace.example.test/api/broadcasts/unsubscribe?token=v1.tampered.sig",
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: "List-Unsubscribe=One-Click",
          },
        ),
        unsubscribeWorkspace,
      );
      assert.equal(badPost.status, 400);

      // Valid signed token: GET is strictly read-only, POST performs RFC 8058 suppression.
      const token = await signCampaignUnsubscribeToken(f.platform.db, {
        organizationId: f.organizationId,
        email: "  Reader@Acme.Example.TEST ",
        campaignId: draft.id,
      });

      const confirmGet = await handleBroadcastUnsubscribe(
        new Request(
          `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(token)}`,
          { method: "GET" },
        ),
        unsubscribeWorkspace,
      );
      assert.equal(confirmGet.status, 200);
      const confirmHtml = await confirmGet.text();
      assert.match(confirmHtml, /<form method="POST">/);
      assert.match(confirmHtml, /reader@acme\.example\.test/);

      const beforePostSuppressions = BroadcastSuppressionPage.parse(
        await asOwner("broadcasts.suppression.list", {}),
      );
      assert.equal(beforePostSuppressions.rows.length, 0);

      const oneClickPost = await handleBroadcastUnsubscribe(
        new Request(
          `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(token)}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: "List-Unsubscribe=One-Click",
          },
        ),
        unsubscribeWorkspace,
      );
      assert.equal(oneClickPost.status, 200);

      const afterPostSuppressions = BroadcastSuppressionPage.parse(
        await asOwner("broadcasts.suppression.list", {}),
      );
      assert.equal(afterPostSuppressions.rows.length, 1);
      assert.equal(
        afterPostSuppressions.rows[0]?.email,
        "reader@acme.example.test",
      );
      assert.equal(afterPostSuppressions.rows[0]?.reason, "unsubscribe");

      // Idempotent JSON POST replay of the same token returns the cached result and keeps single normalized suppression.
      const replayPost = await handleBroadcastUnsubscribe(
        new Request(
          "https://workspace.example.test/api/broadcasts/unsubscribe",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
          },
        ),
        unsubscribeWorkspace,
      );
      assert.equal(replayPost.status, 200);
      assert.deepEqual(await replayPost.json(), {
        ok: true,
        suppressed: true,
        email: "reader@acme.example.test",
        alreadySuppressed: false,
      });

      // A new token for the same address (without campaignId) executes and reports alreadySuppressed: true.
      const secondToken = await signCampaignUnsubscribeToken(f.platform.db, {
        organizationId: f.organizationId,
        email: "reader@acme.example.test",
      });
      const secondPost = await handleBroadcastUnsubscribe(
        new Request(
          "https://workspace.example.test/api/broadcasts/unsubscribe",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: secondToken }),
          },
        ),
        unsubscribeWorkspace,
      );
      assert.equal(secondPost.status, 200);
      assert.deepEqual(await secondPost.json(), {
        ok: true,
        suppressed: true,
        email: "reader@acme.example.test",
        alreadySuppressed: true,
      });
      assert.equal(
        BroadcastSuppressionPage.parse(
          await asOwner("broadcasts.suppression.list", {}),
        ).rows.length,
        1,
      );

      // Autonomous agent approval gating on send and schedule.
      const agentId = `agent:broadcasts-${randomUUID().slice(0, 8)}`;
      await asOwner("workspace.agent.register", {
        agentId,
        name: "Broadcasts Assistant",
        responsibleUserId: owner.userId,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          external_effect: "auto",
        },
      });
      const asAgent = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          [
            "broadcasts:read",
            "broadcasts:write",
            "broadcasts:send",
            "broadcasts:manage",
          ],
          agentId,
          `run-${randomUUID().slice(0, 8)}`,
        ),
      );

      // internal_write executes directly for the agent.
      const agentCampaign = BroadcastCampaignView.parse(
        await asAgent("broadcasts.campaign.create", {
          name: "Agent Launch Note",
          subject: "Hello from agent",
          bodyMarkdown: "Campaign created by autonomous agent.",
        }),
      );
      assert.equal(agentCampaign.status, "draft");

      // Sending or scheduling without a registered & DNS-verified sender fails fast with CONFLICT.
      await expectActionError(
        asOwner("broadcasts.campaign.send", {
          id: agentCampaign.id,
          expectedVersion: agentCampaign.version,
        }),
        "CONFLICT",
      );

      // Register and DNS-verify the dedicated subdomain sender using Resend's send.<domain> layout.
      const resendDns: DnsResolver = {
        async resolveTxt(host) {
          if (host === "acme.example.test") {
            throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
          }
          if (host === "send.acme.example.test") {
            return [["v=spf1 include:_spf.forge.rmta.net ~all"]];
          }
          if (host === "resend._domainkey.acme.example.test") {
            return [["p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"]];
          }
          if (host === "_dmarc.example.test") {
            return [["v=DMARC1; p=none;"]];
          }
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
        async resolveMx(host) {
          if (host === "send.acme.example.test") {
            return [{ exchange: "feedback.forge.rmta.net", priority: 10 }];
          }
          throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
        },
      };
      const registeredSender = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.register", {
          senderKey: "updates-acme",
          label: "Updates Team",
          providerKind: "resend",
          fromAddress: "updates@acme.example.test",
        }),
      );
      const verifiedSender = BroadcastSenderView.parse(
        await withDnsResolver(resendDns, () =>
          asOwner("broadcasts.sender.verifyDns", {
            id: registeredSender.id,
            expectedVersion: registeredSender.version,
          }),
        ),
      );
      assert.equal(verifiedSender.status, "active");
      assert.equal(verifiedSender.dnsStatus?.ok, true);

      // broadcasts.campaign.schedule forces pending_approval even with external_effect: "auto".
      const pendingSchedule = PendingApprovalOutcome.parse(
        await asAgent("broadcasts.campaign.schedule", {
          id: agentCampaign.id,
          scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
          expectedVersion: agentCampaign.version,
        }),
      );
      assert.equal(pendingSchedule.status, "pending_approval");
      const scheduleApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", {
          id: pendingSchedule.approvalId,
        }),
      );
      assert.equal(scheduleApproval.action, "broadcasts.campaign.schedule");

      // Create an eligible CRM contact so send queues a delivery upon approval.
      ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Eligible Subscriber",
          email: "subscriber@acme.example.test",
        }),
      );

      // broadcasts.campaign.send forces pending_approval even with external_effect: "auto".
      const pendingSend = PendingApprovalOutcome.parse(
        await asAgent("broadcasts.campaign.send", {
          id: agentCampaign.id,
          expectedVersion: agentCampaign.version,
        }),
      );
      assert.equal(pendingSend.status, "pending_approval");
      const sendApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", { id: pendingSend.approvalId }),
      );
      assert.equal(sendApproval.action, "broadcasts.campaign.send");

      // Owner approves -> campaign snapshots recipient and transitions to sending.
      const approvedSend = WorkspaceApproval.parse(
        await asOwner("workspace.approval.approve", {
          id: pendingSend.approvalId,
        }),
      );
      assert.equal(approvedSend.status, "approved");

      const sendingCampaign = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: agentCampaign.id }),
      );
      assert.equal(sendingCampaign.status, "sending");
      assert.equal(sendingCampaign.recipientCount, 1);
      assert.equal(sendingCampaign.queuedCount, 1);

      // broadcasts.suppression.remove also forces pending_approval for agents.
      const pendingSuppressionRemove = PendingApprovalOutcome.parse(
        await asAgent("broadcasts.suppression.remove", {
          email: "reader@acme.example.test",
        }),
      );
      assert.equal(pendingSuppressionRemove.status, "pending_approval");
      const suppressionRemoveApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", {
          id: pendingSuppressionRemove.approvalId,
        }),
      );
      assert.equal(
        suppressionRemoveApproval.action,
        "broadcasts.suppression.remove",
      );
    } finally {
      await f.close();
    }
  },
);
