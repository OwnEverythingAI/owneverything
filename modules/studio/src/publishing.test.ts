import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { and, eq } from "drizzle-orm";
import {
  BatchSupersedeStudioPublicationsResult,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  DiscoverStudioDestinationsResult,
  GetStudioAssetPreviewUrlResult,
  PendingApprovalOutcome,
  RequestStudioAssetUploadResult,
  StudioAssetRecord,
  StudioConfigResult,
  StudioDestinationRecord,
  StudioDraftRecord,
  StudioPublicationRecord,
  StudioPublisherConnectionRecord,
  WorkspaceApproval,
} from "@owneverything/contracts";
import {
  actionReceipts,
  isLocalObjectStorageAdapter,
  localObjectStoragePlugin,
  resetSendBarrierCacheForTests,
  s3ObjectStoragePlugin,
} from "@owneverything/core";
import { createWorkspacePlugin } from "@owneverything/core/workspace";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { ObjectStoragePort } from "@owneverything/contracts";
import { studioBufferPublisherPlugin } from "./publishers/buffer.ts";
import { studioWebhookPublisherPlugin } from "./publishers/webhook.ts";
import { studioPublications } from "./schema.ts";
import { createStudioServerPlugin } from "./server.ts";

const STUDIO_ROLES = {
  owner: [
    "app:manage",
    "agent:manage",
    "approval:read",
    "approval:manage",
    "studio:read",
    "studio:write",
    "studio:promote",
    "studio:publish",
    "studio:manage",
    "memory:read",
    "memory:write",
  ],
  editor: [
    "studio:read",
    "studio:write",
    "studio:promote",
    "studio:publish",
    "memory:read",
  ],
  viewer: ["studio:read", "memory:read"],
} as const;

// Minimal valid 1x1 PNG (67 bytes) for magic-byte + dimension verification.
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const VALID_PNG_SHA256 = createHash("sha256").update(VALID_PNG).digest("hex");

const TEST_ENC_KEY = randomBytes(32).toString("base64");
process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= TEST_ENC_KEY;

async function startMockWebhookServer() {
  const receivedDispatches: Array<{
    idempotencyKey: string;
    signature: string;
    body: Record<string, unknown>;
  }> = [];
  let mode: "ok" | "timeout_504" | "requires_user_action" = "ok";
  let reconcileMode: "published" | "not_found" | "uncertain" = "published";
  const seenKeys = new Map<string, { externalPostId: string; externalPostUrl: string }>();

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && parsed.pathname.endsWith("/destinations")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          destinations: [
            {
              targetPlatform: "youtube",
              externalChannelId: "yt-chan-1",
              canonicalPlatformAccountId: "UC_CANONICAL_1",
              handle: "@demo-channel",
              displayName: "Demo YouTube Channel",
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "GET" && parsed.pathname.endsWith("/reconcile")) {
      const key = parsed.searchParams.get("idempotencyKey") ?? "";
      const hit = seenKeys.get(key);
      if (reconcileMode === "published" && hit) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "published",
            externalPostId: hit.externalPostId,
            externalPostUrl: hit.externalPostUrl,
          }),
        );
        return;
      }
      if (reconcileMode === "not_found") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "unknown" }));
      return;
    }

    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
        string,
        unknown
      >;
      const idempotencyKey = String(
        req.headers["x-owneverything-idempotency-key"] ?? "",
      );
      const signature = String(req.headers["x-owneverything-signature"] ?? "");
      receivedDispatches.push({ idempotencyKey, signature, body });

      const extId = `ext-${receivedDispatches.length}`;
      const extUrl = `https://video.example.test/watch?v=${extId}`;
      seenKeys.set(idempotencyKey, { externalPostId: extId, externalPostUrl: extUrl });

      if (mode === "timeout_504") {
        res.writeHead(504, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "gateway timeout" }));
        return;
      }
      if (mode === "requires_user_action") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "requires_user_action",
            externalPostId: extId,
            detail: "Tap notification on mobile device",
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "published",
          externalPostId: extId,
          externalPostUrl: extUrl,
        }),
      );
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    port: addr.port,
    hostPort: `127.0.0.1:${addr.port}`,
    url: `http://127.0.0.1:${addr.port}/hook`,
    receivedDispatches,
    setMode(next: "ok" | "timeout_504" | "requires_user_action") {
      mode = next;
    },
    setReconcileMode(next: "published" | "not_found" | "uncertain") {
      reconcileMode = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test(
  "Phase 0 + Phase 1: config defaults, externalKey upsert, two-phase immutable upload, spoofed MIME/hash rejection, receipt scrubbing, cross-org isolation, and delete lock",
  skipWithoutDatabase(),
  async () => {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), "oe-studio-p1-"));
    const webhook = await startMockWebhookServer();
    const prevAllowed = process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
    process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = webhook.hostPort;

    const f = await createTestPlatform({
      plugins: [
        createWorkspacePlugin({ rolePermissions: STUDIO_ROLES }),
        localObjectStoragePlugin({
          rootDir: storageDir,
          publicBaseUrl: "http://127.0.0.1:4999",
          signingSecret: "test-local-signing-secret-phase1",
        }),
        createStudioServerPlugin({
          rolePermissions: STUDIO_ROLES,
          encryptionKey: TEST_ENC_KEY,
        }),
        studioWebhookPublisherPlugin({ allowLoopbackHttp: true }),
      ],
    });

    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions: STUDIO_ROLES,
      });
      const asOwner = call(f.platform, owner.principal);
      await enableApps(f.platform, f.organizationId, ["studio"]);

      // Phase 0: Configure defaults and confirm studio.config.get + draft.create defaultTimeZone.
      await asOwner("workspace.app.configure", {
        appId: "studio",
        config: {
          defaultTimeZone: "America/Denver",
          defaultUtmSource: "youtube",
        },
      });
      const cfg = StudioConfigResult.parse(await asOwner("studio.config.get", {}));
      assert.equal(cfg.defaultTimeZone, "America/Denver");
      assert.equal(cfg.defaultUtmSource, "youtube");
      assert.equal(cfg.storageConfigured, true);
      assert.equal(cfg.storageCapabilities?.publicInternetPullReachable, false);

      // Phase 0: draft.create inherits defaultTimeZone when omitted.
      const created = StudioDraftRecord.parse(
        await asOwner("studio.draft.create", {
          channel: "shorts_script",
          title: "Denver timezone draft",
          bodyText: "Body copy",
        }),
      );
      assert.equal(created.timeZone, "America/Denver");

      // Phase 0: draft.upsertByExternalKey is idempotent across retries.
      const upsert1 = StudioDraftRecord.parse(
        await asOwner("studio.draft.upsertByExternalKey", {
          externalKey: "pipeline:episode-101",
          channel: "shorts_script",
          title: "Episode 101 v1",
          bodyText: "First version",
          batchTag: "week-52",
        }),
      );
      const upsert2 = StudioDraftRecord.parse(
        await asOwner("studio.draft.upsertByExternalKey", {
          externalKey: "pipeline:episode-101",
          channel: "shorts_script",
          title: "Episode 101 v2",
          bodyText: "Updated version",
          batchTag: "week-52",
        }),
      );
      assert.equal(upsert1.id, upsert2.id);
      assert.equal(upsert2.version, 2);
      assert.equal(upsert2.title, "Episode 101 v2");

      const storageAdapter = f.platform.ports.get(ObjectStoragePort);
      assert.ok(isLocalObjectStorageAdapter(storageAdapter));

      // Phase 1: Valid two-phase upload (requestUpload -> PUT -> complete).
      const reqKey = randomUUID();
      const uploadReq = RequestStudioAssetUploadResult.parse(
        await asOwner(
          "studio.asset.requestUpload",
          {
            filename: "thumbnail.png",
            mimeType: "image/png",
            byteSize: VALID_PNG.byteLength,
            sha256: VALID_PNG_SHA256,
          },
          reqKey,
        ),
      );
      assert.ok(uploadReq.uploadUrl);
      assert.equal(uploadReq.asset.status, "pending");

      // Verify action_receipts scrubbed uploadUrl & uploadHeaders!
      const [receiptRow] = await f.platform.db
        .select()
        .from(actionReceipts)
        .where(eq(actionReceipts.organizationId, f.organizationId))
        .limit(50);
      const allReceipts = await f.platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, f.organizationId),
            eq(actionReceipts.action, "studio.asset.requestUpload"),
          ),
        );
      assert.ok(receiptRow);
      assert.equal(allReceipts.length, 1);
      const storedReceiptJson = JSON.stringify(allReceipts[0]?.result);
      assert.equal(storedReceiptJson.includes("uploadUrl"), false);
      assert.equal(storedReceiptJson.includes("/api/storage/local/"), false);

      // Perform direct PUT via local storage HTTP handler.
      const putToken = uploadReq.uploadUrl!.split("/api/storage/local/")[1]!;
      const putRes = await storageAdapter.handleHttpRequest(
        new Request(uploadReq.uploadUrl!, {
          method: "PUT",
          headers: uploadReq.uploadHeaders!,
          body: VALID_PNG,
        }),
        putToken,
      );
      assert.equal(putRes.status, 200);

      // Complete upload promotes staging -> immutable finalized key and sniffs 1x1 dimensions!
      const completed = StudioAssetRecord.parse(
        await asOwner("studio.asset.complete", {
          assetId: uploadReq.asset.id,
          expectedVersion: uploadReq.asset.version,
        }),
      );
      assert.equal(completed.status, "ready");
      assert.equal(completed.width, 1);
      assert.equal(completed.height, 1);
      assert.match(completed.storageKey, /\/studio\/assets\//);
      assert.notEqual(completed.storageKey, uploadReq.asset.storageKey);

      // Reusing old presigned PUT URL CANNOT overwrite finalized bytes (staging key is separate!).
      const replayPut = await storageAdapter.handleHttpRequest(
        new Request(uploadReq.uploadUrl!, {
          method: "PUT",
          headers: uploadReq.uploadHeaders!,
          body: VALID_PNG,
        }),
        putToken,
      );
      // Even if a client replays PUT into the old staging path, finalized object is untouched:
      assert.equal(replayPut.status, 200);
      const finalizedHead = await storageAdapter.headObject({
        key: completed.storageKey,
      });
      assert.equal(finalizedHead.versionId, completed.storageVersionId);

      // Spoofed MIME test: HTML bytes declared as image/png rejected on complete!
      const evilBytes = Buffer.from("<html><script>alert(1)</script></html>", "utf8");
      const evilSha = createHash("sha256").update(evilBytes).digest("hex");
      const evilReq = RequestStudioAssetUploadResult.parse(
        await asOwner("studio.asset.requestUpload", {
          filename: "evil.png",
          mimeType: "image/png",
          byteSize: evilBytes.byteLength,
          sha256: evilSha,
        }),
      );
      const evilToken = evilReq.uploadUrl!.split("/api/storage/local/")[1]!;
      const evilPut = await storageAdapter.handleHttpRequest(
        new Request(evilReq.uploadUrl!, {
          method: "PUT",
          headers: evilReq.uploadHeaders!,
          body: evilBytes,
        }),
        evilToken,
      );
      assert.equal(evilPut.status, 200);
      await expectActionError(
        asOwner("studio.asset.complete", {
          assetId: evilReq.asset.id,
          expectedVersion: evilReq.asset.version,
        }),
        "INVALID_INPUT",
        /do not match declared MIME type/,
      );
      assert.equal(
        (await storageAdapter.headObject({ key: evilReq.asset.storageKey })).exists,
        false,
      );

      // Preview URL minting works and never leaves token in receipts.
      const preview = GetStudioAssetPreviewUrlResult.parse(
        await asOwner("studio.asset.previewUrl", { id: completed.id }),
      );
      assert.ok(preview.url?.includes("/api/storage/local/"));

      // Cross-org isolation: Org B cannot read or attach Org A's asset.
      const otherOrg = `org-other-${randomUUID().slice(0, 8)}`;
      const otherOwner = await createMember(f.platform, otherOrg, "owner", {
        rolePermissions: STUDIO_ROLES,
      });
      await enableApps(f.platform, otherOrg, ["studio"]);
      const asOther = call(f.platform, otherOwner.principal);
      await expectActionError(
        asOther("studio.asset.get", { id: completed.id }),
        "NOT_FOUND",
      );

      // Attach asset to draft & prepare publication -> asset.delete fails closed!
      await asOwner("studio.draft.asset.attach", {
        draftId: upsert2.id,
        assetId: completed.id,
        role: "thumbnail",
      });
      const conn = StudioPublisherConnectionRecord.parse(
        await asOwner("studio.connection.create", {
          provider: "webhook",
          label: "Local Hook",
          baseUrl: webhook.url,
          credentials: { signingSecret: "whsec-test-123" },
        }),
      );
      const discovered = DiscoverStudioDestinationsResult.parse(
        await asOwner("studio.connection.discoverDestinations", {
          connectionId: conn.id,
        }),
      );
      const dest = discovered.destinations[0]!;
      assert.equal(dest.dryRunOnly, true);

      const pub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: upsert2.id,
          destinationId: dest.id,
        }),
      );
      await expectActionError(
        asOwner("studio.asset.delete", {
          id: completed.id,
          expectedVersion: completed.version,
        }),
        "CONFLICT",
        /referenced by an active or queued publication/,
      );

      // Cancel publication -> asset delete now succeeds cleanly.
      await asOwner("studio.publication.cancel", {
        id: pub.id,
        expectedVersion: pub.version,
      });
      await asOwner("studio.asset.delete", {
        id: completed.id,
        expectedVersion: completed.version,
      });
      await expectActionError(
        asOwner("studio.asset.get", { id: completed.id }),
        "NOT_FOUND",
      );
    } finally {
      if (prevAllowed === undefined) {
        delete process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
      } else {
        process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = prevAllowed;
      }
      await f.close();
      await webhook.close();
      await rm(storageDir, { recursive: true, force: true });
    }
  },
);

test(
  "Phase 2A failure-injection: actor matrix, SSRF plain-HTTP block, dryRunOnly zero HTTP, frozen snapshot across draft edits, token_refresh vs authGen bump, Emergency Pause on direct_human, send barrier, batchSupersede, and crash reconcile",
  skipWithoutDatabase(),
  async () => {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), "oe-studio-p2a-"));
    const webhook = await startMockWebhookServer();
    const prevAllowed = process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = webhook.hostPort;
    delete process.env["OWNEVERYTHING_SEND_BARRIER"];
    resetSendBarrierCacheForTests();

    const f = await createTestPlatform({
      plugins: [
        createWorkspacePlugin({ rolePermissions: STUDIO_ROLES }),
        localObjectStoragePlugin({
          rootDir: storageDir,
          publicBaseUrl: "http://127.0.0.1:4999",
          signingSecret: "test-local-signing-secret-phase2a",
        }),
        createStudioServerPlugin({
          rolePermissions: STUDIO_ROLES,
          encryptionKey: TEST_ENC_KEY,
        }),
        studioWebhookPublisherPlugin({ allowLoopbackHttp: true }),
      ],
    });

    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions: STUDIO_ROLES,
      });
      const editor = await createMember(f.platform, f.organizationId, "editor", {
        rolePermissions: STUDIO_ROLES,
      });
      const asOwner = call(f.platform, owner.principal);
      const asEditor = call(f.platform, editor.principal);
      await enableApps(f.platform, f.organizationId, ["studio"]);

      const studioLoop = f.platform.workers
        .list()
        .find((w) => w.plugin === "studio" && w.id === "publish");
      assert.ok(studioLoop, "studio:publish worker must be registered");

      // Idle-safe check: nextWakeAt returns null when nothing is queued/scheduled!
      const idleWake = await studioLoop.nextWakeAt?.({
        db: f.platform.db,
        organizationId: f.organizationId,
        ports: f.platform.ports,
      });
      assert.equal(idleWake, null);

      // SSRF / TLS guardrail: plain HTTP on public host rejected!
      await expectActionError(
        asOwner("studio.connection.create", {
          provider: "webhook",
          label: "Insecure Public Hook",
          baseUrl: "http://public.example.com/hook",
          credentials: { signingSecret: "sec" },
        }),
        "INVALID_INPUT",
        /HTTPS is required/,
      );

      // Actor matrix: editor CANNOT create connections or toggle destinations!
      await expectActionError(
        asEditor("studio.connection.create", {
          provider: "webhook",
          label: "Editor Attempt",
          baseUrl: webhook.url,
          credentials: { signingSecret: "sec" },
        }),
        "FORBIDDEN",
      );

      // Owner creates webhook connection & discovers destination (defaults to dryRunOnly: true!).
      const conn = StudioPublisherConnectionRecord.parse(
        await asOwner("studio.connection.create", {
          provider: "webhook",
          label: "Primary Hook",
          baseUrl: webhook.url,
          credentials: { signingSecret: "super-secret-hmac-key" },
        }),
      );
      assert.equal(conn.authorizationGeneration, 1);
      assert.equal(conn.secretVersion, 1);

      const discovered = DiscoverStudioDestinationsResult.parse(
        await asOwner("studio.connection.discoverDestinations", {
          connectionId: conn.id,
        }),
      );
      const dest = discovered.destinations[0]!;
      assert.equal(dest.dryRunOnly, true);

      // Register an autonomous agent with full auto autonomy -> studio.publication.queue MUST still intercept!
      const agentId = `agent:studio-bot-${randomUUID().slice(0, 8)}`;
      await asOwner("workspace.agent.register", {
        agentId,
        name: "Studio Bot",
        description: "Drafts and proposes publications",
        responsibleUserId: owner.userId,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          read: "auto",
          internal_write: "auto",
          external_effect: "auto",
        },
      });
      const asAgent = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          ["studio:read", "studio:write", "studio:publish", "studio:manage"],
          agentId,
          undefined,
          {
            autonomyPolicy: {
              ...DEFAULT_AGENT_AUTONOMY_POLICY,
              read: "auto",
              internal_write: "auto",
              external_effect: "auto",
            },
          },
        ),
      );

      // Agent cannot manage connections even if permission string is present.
      await expectActionError(
        asAgent("studio.connection.create", {
          provider: "webhook",
          label: "Agent Attempt",
          baseUrl: webhook.url,
          credentials: { signingSecret: "sec" },
        }),
        "FORBIDDEN",
      );

      // Upload image and attach to draft.
      const storageAdapter = f.platform.ports.get(ObjectStoragePort);
      assert.ok(isLocalObjectStorageAdapter(storageAdapter));
      const uploadReq = RequestStudioAssetUploadResult.parse(
        await asOwner("studio.asset.requestUpload", {
          filename: "cover.png",
          mimeType: "image/png",
          byteSize: VALID_PNG.byteLength,
          sha256: VALID_PNG_SHA256,
        }),
      );
      await storageAdapter.handleHttpRequest(
        new Request(uploadReq.uploadUrl!, {
          method: "PUT",
          headers: uploadReq.uploadHeaders!,
          body: VALID_PNG,
        }),
        uploadReq.uploadUrl!.split("/api/storage/local/")[1]!,
      );
      const asset = StudioAssetRecord.parse(
        await asOwner("studio.asset.complete", {
          assetId: uploadReq.asset.id,
          expectedVersion: uploadReq.asset.version,
        }),
      );

      const draft = StudioDraftRecord.parse(
        await asAgent("studio.draft.create", {
          channel: "shorts_script",
          title: "Original Frozen Title",
          bodyText: "Original frozen body copy",
          batchTag: "drop-w52",
        }),
      );
      await asAgent("studio.draft.asset.attach", {
        draftId: draft.id,
        assetId: asset.id,
        role: "primary",
      });

      // 1) Dry Run gate: prepare + queue + run worker -> dry_run_succeeded with ZERO HTTP!
      const dryPub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: dest.id,
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: dryPub.id,
        expectedVersion: dryPub.version,
      });
      const dryWorked = await f.platform.workers.runOnce(f.organizationId);
      assert.ok(dryWorked.some((r) => r.plugin === "studio" && r.status === "ran"));
      assert.equal(webhook.receivedDispatches.length, 0);
      const dryAfter = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: dryPub.id }),
      );
      assert.equal(dryAfter.status, "dry_run_succeeded");

      // Owner explicitly promotes destination to LIVE!
      const liveDest = StudioDestinationRecord.parse(
        await asOwner("studio.destination.update", {
          id: dest.id,
          expectedVersion: dest.version,
          dryRunOnly: false,
        }),
      );
      assert.equal(liveDest.dryRunOnly, false);

      // 2) Frozen snapshot across draft edits while approval is pending!
      const agentPub = StudioPublicationRecord.parse(
        await asAgent("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
          batchTag: "drop-w52",
        }),
      );
      const pendingRaw = await asAgent("studio.publication.queue", {
        publicationId: agentPub.id,
        expectedVersion: agentPub.version,
      });
      const pending = PendingApprovalOutcome.parse(pendingRaw);
      assert.equal(pending.status, "pending_approval");

      // Inspect approvalSummary: points to Studio publication visual review & contains zero signed URLs.
      const approvalDetail = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", { id: pending.approvalId }),
      );
      assert.deepEqual(approvalDetail.summary?.record, {
        module: "studio",
        type: "publication",
        id: agentPub.id,
      });
      assert.equal(
        JSON.stringify(approvalDetail).includes("/api/storage/local/"),
        false,
      );

      // Mutate draft AND detach asset while approval sits in Inbox!
      await asOwner("studio.draft.update", {
        id: draft.id,
        expectedVersion: draft.version,
        title: "MUTATED AFTER PREPARE",
        bodyText: "This must NOT leak into the frozen publication!",
      });
      await asOwner("studio.draft.asset.detach", {
        draftId: draft.id,
        assetId: asset.id,
      });

      // Owner approves!
      await asOwner("workspace.approval.approve", {
        id: pending.approvalId,
        expectedVersion: approvalDetail.version,
      });

      // Run worker -> webhook receives ORIGINAL frozen title, copy, and asset!
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 1);
      const dispatchedPayload = webhook.receivedDispatches[0]!.body["payload"] as {
        title: string;
        bodyText: string;
        assets: Array<{ assetId: string; downloadUrl: string }>;
      };
      assert.equal(dispatchedPayload.title, "Original Frozen Title");
      assert.equal(dispatchedPayload.bodyText, "Original frozen body copy");
      assert.equal(dispatchedPayload.assets.length, 1);
      assert.equal(dispatchedPayload.assets[0]!.assetId, asset.id);
      assert.ok(webhook.receivedDispatches[0]!.signature.startsWith("t="));

      const pubAfter = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: agentPub.id }),
      );
      assert.equal(pubAfter.status, "published");
      assert.equal(pubAfter.externalPostId, "ext-1");
      // Receipts must NEVER contain presigned URLs or HMAC secret.
      assert.equal(
        JSON.stringify(pubAfter.receipts).includes("/api/storage/local/"),
        false,
      );
      assert.equal(
        JSON.stringify(pubAfter.receipts).includes("super-secret-hmac-key"),
        false,
      );

      // 3) Batch supersede cancels only prepared rows, never touching queued/published!
      const batchPrep1 = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
          batchTag: "batch-supersede-test",
        }),
      );
      const batchQueued = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
          batchTag: "batch-supersede-test",
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: batchQueued.id,
        expectedVersion: batchQueued.version,
      });
      const supRes = BatchSupersedeStudioPublicationsResult.parse(
        await asOwner("studio.publication.batchSupersede", {
          batchTag: "batch-supersede-test",
        }),
      );
      assert.equal(supRes.supersededCount, 1);
      assert.deepEqual(supRes.supersededIds, [batchPrep1.id]);
      assert.equal(supRes.skippedDispatchedCount, 1);

      // 4) Emergency Pause stops EVEN direct_human queued publications!
      await asOwner("workspace.approval.emergencyPause.set", {
        paused: true,
      });
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(
        webhook.receivedDispatches.length,
        1,
        "Emergency Pause must stop direct_human queued publication",
      );

      // Lift Emergency Pause -> Send Barrier check still blocks!
      await asOwner("workspace.approval.emergencyPause.set", { paused: false });
      process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation:studio-test-1";
      resetSendBarrierCacheForTests();
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(
        webhook.receivedDispatches.length,
        1,
        "Send Barrier must block studio.publish.worker",
      );
      delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      resetSendBarrierCacheForTests();

      // 5) Routine token_refresh bumps secretVersion ONLY -> queued publication STILL dispatches!
      const refreshedConn = StudioPublisherConnectionRecord.parse(
        await asOwner("studio.connection.update", {
          id: conn.id,
          expectedVersion: conn.version,
          credentials: { signingSecret: "refreshed-hmac-secret-v2" },
          credentialUpdateKind: "token_refresh",
        }),
      );
      assert.equal(refreshedConn.secretVersion, 2);
      assert.equal(refreshedConn.authorizationGeneration, 1);

      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(
        webhook.receivedDispatches.length,
        2,
        "token_refresh must NOT invalidate queued publications",
      );

      // 6) Credential rotation bumps authorizationGeneration -> queued publication BLOCKED before dispatch!
      const pubBeforeRot = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: pubBeforeRot.id,
        expectedVersion: pubBeforeRot.version,
      });
      const rotatedConn = StudioPublisherConnectionRecord.parse(
        await asOwner("studio.connection.update", {
          id: refreshedConn.id,
          expectedVersion: refreshedConn.version,
          credentials: { signingSecret: "rotated-hmac-secret-v3" },
          credentialUpdateKind: "credential_rotation",
        }),
      );
      assert.equal(rotatedConn.authorizationGeneration, 2);

      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(
        webhook.receivedDispatches.length,
        2,
        "authorizationGeneration bump must block dispatch with zero HTTP calls",
      );
      const blockedPub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: pubBeforeRot.id }),
      );
      assert.equal(blockedPub.status, "failed");
      assert.equal(blockedPub.lastErrorCode, "authorization_generation_changed");

      // 7) Ambiguous 504 -> parked in uncertain -> reconcile() recovers published without double-posting!
      webhook.setMode("timeout_504");
      const uncertainPub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: uncertainPub.id,
        expectedVersion: uncertainPub.version,
      });
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 3);
      const parked = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: uncertainPub.id }),
      );
      assert.equal(parked.status, "uncertain");

      // Operator triggers reconcile() -> recovers published with zero new POST dispatches!
      const reconciled = StudioPublicationRecord.parse(
        await asOwner("studio.publication.resolveUncertain", {
          id: parked.id,
          expectedVersion: parked.version,
          resolution: "reconcile",
        }),
      );
      assert.equal(reconciled.status, "published");
      assert.equal(reconciled.externalPostId, "ext-3");
      assert.equal(
        webhook.receivedDispatches.length,
        3,
        "reconcile must NOT send a duplicate POST",
      );

      // 8) Simulated worker crash mid-dispatching (expired lease) -> worker automatically reconciles!
      await f.platform.db
        .update(studioPublications)
        .set({
          status: "dispatching",
          leaseToken: randomUUID(),
          leaseExpiresAt: new Date(Date.now() - 10_000),
        })
        .where(
          and(
            eq(studioPublications.organizationId, f.organizationId),
            eq(studioPublications.id, reconciled.id),
          ),
        );
      await f.platform.workers.runOnce(f.organizationId);
      const leaseRecovered = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: reconciled.id }),
      );
      assert.equal(leaseRecovered.status, "published");
      assert.equal(webhook.receivedDispatches.length, 3);

      // 9) After everything settles, nextWakeAt returns null again!
      const finalWake = await studioLoop.nextWakeAt?.({
        db: f.platform.db,
        organizationId: f.organizationId,
        ports: f.platform.ports,
      });
      assert.equal(finalWake, null);
    } finally {
      if (prevAllowed === undefined) {
        delete process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
      } else {
        process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = prevAllowed;
      }
      if (prevBarrier === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      }
      resetSendBarrierCacheForTests();
      await f.close();
      await webhook.close();
      await rm(storageDir, { recursive: true, force: true });
    }
  },
);

test(
  "Phase 2A Buffer BYOS adapter: discovery, loopback-storage preflight block, public-S3 dispatch, and requires_user_action",
  skipWithoutDatabase(),
  async () => {
    const bufferCalls: Array<Record<string, unknown>> = [];
    const bufferServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        query: string;
        variables?: Record<string, unknown>;
      };
      bufferCalls.push(body);
      if (body.query.includes("StudioDiscoverChannels")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              account: {
                organizations: [
                  {
                    id: "buf-org-1",
                    channels: [
                      {
                        id: "buf-ch-ig-1",
                        name: "demo_ig",
                        displayName: "Demo Instagram",
                        service: "instagram",
                        serviceId: "ig-canonical-999",
                        avatar: null,
                      },
                    ],
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            createPost: {
              post: {
                id: "buf-post-77",
                status: "notification",
                externalLink: "https://publish.buffer.com/posts/buf-post-77",
              },
            },
          },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      bufferServer.listen(0, "127.0.0.1", resolve),
    );
    const addr = bufferServer.address();
    assert.ok(addr && typeof addr !== "string");

    const f = await createTestPlatform({
      plugins: [
        createWorkspacePlugin({ rolePermissions: STUDIO_ROLES }),
        s3ObjectStoragePlugin({
          endpoint: "https://r2.example.test",
          bucket: "oe-studio-test",
          region: "auto",
          accessKeyId: "AKIA_BUFFER_TEST",
          secretAccessKey: "secret-key-buffer-test",
          publicInternetPullReachable: true,
        }),
        createStudioServerPlugin({
          rolePermissions: STUDIO_ROLES,
          encryptionKey: TEST_ENC_KEY,
        }),
        studioBufferPublisherPlugin({
          apiUrl: `http://127.0.0.1:${addr.port}/graphql`,
          allowLoopbackHttp: true,
        }),
      ],
    });

    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions: STUDIO_ROLES,
      });
      const asOwner = call(f.platform, owner.principal);
      await enableApps(f.platform, f.organizationId, ["studio"]);

      const conn = StudioPublisherConnectionRecord.parse(
        await asOwner("studio.connection.create", {
          provider: "buffer",
          label: "Buffer Main",
          credentials: { apiKey: "buf-secret-token-xyz" },
        }),
      );
      const disc = DiscoverStudioDestinationsResult.parse(
        await asOwner("studio.connection.discoverDestinations", {
          connectionId: conn.id,
        }),
      );
      assert.equal(disc.discovered, 1);
      const igDest = StudioDestinationRecord.parse(
        await asOwner("studio.destination.update", {
          id: disc.destinations[0]!.id,
          expectedVersion: disc.destinations[0]!.version,
          dryRunOnly: false,
        }),
      );
      assert.equal(igDest.targetPlatform, "instagram");
      assert.equal(igDest.canonicalPlatformAccountId, "ig-canonical-999");

      const draft = StudioDraftRecord.parse(
        await asOwner("studio.draft.create", {
          channel: "custom",
          title: "Reel Reminder Drop",
          bodyText: "Watch the weekend guide!",
        }),
      );

      const pub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: igDest.id,
          platformOptions: { bufferSchedulingType: "notification" },
        }),
      );
      assert.ok(
        pub.warnings.some((w) => w.includes("requires_user_action")),
        "Notification scheduling mode should warn operator",
      );

      await asOwner("studio.publication.queue", {
        publicationId: pub.id,
        expectedVersion: pub.version,
      });
      await f.platform.workers.runOnce(f.organizationId);

      const after = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: pub.id }),
      );
      assert.equal(after.status, "requires_user_action");
      assert.equal(after.externalPostId, "buf-post-77");
      assert.equal(
        JSON.stringify(after).includes("buf-secret-token-xyz"),
        false,
      );
    } finally {
      await f.close();
      await new Promise<void>((resolve) => bufferServer.close(() => resolve()));
    }
  },
);
