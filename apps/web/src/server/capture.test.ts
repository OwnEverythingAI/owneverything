import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  CaptureFormRecord,
  CaptureSubmissionRecord,
  ContactRecord,
  CrmList,
  DealRecord,
  EmailOutboundPort,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  agentCallableActionsForPrincipal,
  personalAiCallableActionsForPrincipal,
  withMigrationAdvisoryLock,
  type ServerPlugin,
} from "@owneverything/core";
import { configureServerHost, corePlugins } from "@owneverything/host/server";
import { serverHost } from "./workspace.ts";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { createCapturePublicHandler } from "@owneverything/mod-capture/public";
import { createCaptureServerPlugin } from "@owneverything/mod-capture/server";
import {
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { handleCapturePublicConfirm, handleCapturePublicForm } from "./capture.ts";
import {
  resolveCapturePublicBaseUrl,
  resolveCaptureTokenSecret,
} from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

test("resolveCaptureTokenSecret and resolveCapturePublicBaseUrl enforce server-bound configuration", () => {
  assert.equal(resolveCaptureTokenSecret({}), undefined);
  assert.equal(
    resolveCaptureTokenSecret({
      OWNEVERYTHING_CAPTURE_TOKEN_SECRET: "explicit-secret",
      OWNEVERYTHING_AUTH_SECRET: "fallback-auth-secret",
    }),
    "explicit-secret",
  );
  const derived1 = resolveCaptureTokenSecret({
    OWNEVERYTHING_AUTH_SECRET: "auth-secret-32-chars-minimum-len",
  });
  const derived2 = resolveCaptureTokenSecret({
    OWNEVERYTHING_AUTH_SECRET: "auth-secret-32-chars-minimum-len",
  });
  assert.ok(derived1 && derived1.length === 64);
  assert.equal(derived1, derived2);

  assert.equal(resolveCapturePublicBaseUrl({}), undefined);
  assert.equal(resolveCapturePublicBaseUrl({ OWNEVERYTHING_PUBLIC_URL: "ftp://bad" }), undefined);
  assert.equal(resolveCapturePublicBaseUrl({ OWNEVERYTHING_PUBLIC_URL: "not-a-url" }), undefined);
  assert.equal(
    resolveCapturePublicBaseUrl({
      OWNEVERYTHING_PUBLIC_URL: "https://workspace.example.test///",
    }),
    "https://workspace.example.test",
  );
});

test("handleCapturePublicForm and handleCapturePublicConfirm fail closed (503) when workspace is unconfigured", async () => {
  configureServerHost(serverHost);
  const prevDbUrl = process.env["DATABASE_URL"];
  const prevAuthMode = process.env["OWNEVERYTHING_AUTH_MODE"];
  delete process.env["DATABASE_URL"];
  delete process.env["OWNEVERYTHING_AUTH_MODE"];
  try {
    const formRes = await handleCapturePublicForm(
      new Request("https://workspace.example.test/p/f/demo"),
      "demo",
    );
    assert.equal(formRes.status, 503);
    assert.equal(formRes.headers.get("cache-control"), "no-store");

    const confirmRes = await handleCapturePublicConfirm(
      new Request("https://workspace.example.test/p/f/demo/confirm"),
      "demo",
    );
    assert.equal(confirmRes.status, 503);
    assert.equal(confirmRes.headers.get("cache-control"), "no-store");
  } finally {
    if (prevDbUrl !== undefined) {
      process.env["DATABASE_URL"] = prevDbUrl;
    }
    if (prevAuthMode !== undefined) {
      process.env["OWNEVERYTHING_AUTH_MODE"] = prevAuthMode;
    }
  }
});

test(
  "end-to-end Capture + real CRM lead ingestion preserves trusted contacts and excludes service actions from MCP surfaces",
  skipWithoutDatabase(),
  async () => {
    const tokenSecret = resolveCaptureTokenSecret({
      OWNEVERYTHING_AUTH_SECRET: "e2e-capture-crm-auth-secret-32-chars",
    })!;
    const publicBaseUrl = "https://crm-capture.example.test";
    const sentUrls: string[] = [];

    const mockOutbound: ServerPlugin = {
      manifest: {
        name: "test-email-outbound",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [EmailOutboundPort.key],
      },
      install({ ports }) {
        ports.provide("test-email-outbound", EmailOutboundPort, {
          provider: "agentmail",
          async send({ message }) {
            const match = message.text.match(/https:\/\/[^\s]+/);
            if (match?.[0]) sentUrls.push(match[0]);
            return {
              status: "sent",
              providerMessageId: "msg-e2e-1",
              internetMessageId: null,
              providerThreadId: null,
            };
          },
        });
      },
    };

    const { platform, organizationId, close } = await withMigrationAdvisoryLock(
      process.env["DATABASE_URL"]!,
      () =>
        createTestPlatform({
          plugins: [
            ...corePlugins,
            crm,
            createCaptureServerPlugin({
              rolePermissions,
              tokenSecret,
              publicBaseUrl,
            }),
            mockOutbound,
          ],
          enableApps: ["crm", "capture"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);

      // Verify MCP agentCallableActions and personalAiCallableActions exclude internal capture service actions
      const agentActions = agentCallableActionsForPrincipal(
        platform.actions,
        {
          organizationId,
          actor: { kind: "agent", id: "agent:test" },
          permissions: rolePermissions.owner,
        },
        ["crm", "capture"],
      );
      const personalAiActions = personalAiCallableActionsForPrincipal(
        platform.actions,
        {
          organizationId,
          actor: {
            kind: "user",
            id: owner.userId,
            personalAi: {
              tokenId: randomUUID(),
              name: "Test Personal AI",
              authMethod: "token",
            },
          },
          permissions: rolePermissions.owner,
        },
        ["crm", "capture"],
      );
      for (const excluded of [
        "capture.public.form.get",
        "capture.public.submit",
        "capture.public.confirm",
        "capture.doi.claim",
        "capture.doi.finish",
        "capture.submission.getForSync",
        "capture.submission.recordSync",
      ]) {
        assert.equal(
          agentActions.some((a) => a.name === excluded),
          false,
          `${excluded} must not be agent-callable`,
        );
        assert.equal(
          personalAiActions.some((a) => a.name === excluded),
          false,
          `${excluded} must not be personal-AI-callable`,
        );
      }

      // Configure Capture sender & create a trusted existing contact
      await asOwner("workspace.app.configure", {
        appId: "capture",
        config: { defaultConfirmationFrom: "hello@example.test" },
      });
      await asOwner("workspace.email.sender.register", {
        senderKey: "capture:default",
        module: "capture",
        fromAddress: "hello@example.test",
        mailLane: "transactional",
        providerKind: "agentmail",
        transport: "email.outbound",
      });
      const existingContact = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Trusted Ada",
          email: "ada@example.test",
          title: "Founder",
        }),
      );
      const targetList = CrmList.parse(
        await asOwner("crm.list.create", {
          name: "Captured Leads",
          targetKind: "contact",
        }),
      );

      const form = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "demo-request",
          name: "Request Demo",
          doubleOptInRequired: true,
          targetCrmListId: targetList.id,
          createDeal: true,
          defaultDealValueMinor: 50000,
          defaultDealCurrency: "USD",
        }),
      );

      const handler = createCapturePublicHandler(
        platform.db,
        platform.runtime,
        {
          organizationId,
          tokenSecret,
          publicBaseUrl,
          ports: platform.ports,
          trustFlyIp: true,
        },
      );

      const submitRes = await handler.handleForm(
        new Request("https://evil.example/p/f/demo-request", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.50",
          },
          body: JSON.stringify({
            email: "ADA@EXAMPLE.TEST",
            displayName: "Untrusted Spoofed Ada",
            title: "Spoofed Title",
            utmSource: "producthunt",
            utmCampaign: "launch",
          }),
        }),
        form.slug,
      );
      assert.equal(submitRes.status, 202);
      const submitJson = (await submitRes.json()) as { submissionId: string };

      const loop = platform.workers
        .list()
        .find((w) => w.plugin === "capture" && w.id === "doi-dispatch")!;
      await loop.runOnce({
        db: platform.db,
        organizationId,
        ports: platform.ports,
        runtime: platform.runtime,
        signal: new AbortController().signal,
      });
      assert.equal(sentUrls.length, 1);

      const confirmUrl = new URL(sentUrls[0]!);
      const token = confirmUrl.searchParams.get("token")!;
      const confirmRes = await handler.handleConfirm(
        new Request(`${publicBaseUrl}/p/f/demo-request/confirm`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.50",
          },
          body: JSON.stringify({ token }),
        }),
        form.slug,
      );
      assert.equal(confirmRes.status, 200);

      await drainEvents(platform);

      const syncedSub = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.get", { id: submitJson.submissionId }),
      );
      assert.equal(syncedSub.status, "confirmed");
      assert.equal(syncedSub.crmSyncStatus, "synced");
      assert.equal(syncedSub.crmContactId, existingContact.id);
      assert.ok(syncedSub.crmDealId);
      assert.ok(syncedSub.crmListEntryId);

      // Trusted CRM contact fields must remain unmutated
      const reloadedContact = ContactRecord.parse(
        await asOwner("crm.contact.get", { id: existingContact.id }),
      );
      assert.equal(reloadedContact.displayName, "Trusted Ada");
      assert.equal(reloadedContact.title, "Founder");

      const deal = DealRecord.parse(
        await asOwner("crm.deal.get", { id: syncedSub.crmDealId! }),
      );
      assert.equal(deal.valueMinor, 50000);
      assert.equal(deal.currency, "USD");
      assert.equal(deal.source, "producthunt");
    } finally {
      await close();
    }
  },
);
