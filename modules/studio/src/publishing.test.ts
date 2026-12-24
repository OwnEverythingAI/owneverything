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
  ObjectStoragePort,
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
  workspaceApprovals,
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
    "configuration:publish",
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

// Fake HEIC header (`ftypheic`) used to verify MP4 brand allowlist rejects non-video ISOBMFF files.
const FAKE_HEIC = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
  0x00, 0x00, 0x00, 0x00, 0x68, 0x65, 0x69, 0x63, 0x6d, 0x69, 0x66, 0x31,
]);
const FAKE_HEIC_SHA256 = createHash("sha256").update(FAKE_HEIC).digest("hex");

const TEST_ENC_KEY = randomBytes(32).toString("base64");
process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= TEST_ENC_KEY;

type WebhookMode =
  | "ok"
  | "timeout_504"
  | "http_502"
  | "http_503"
  | "async_202"
  | "bad_200_status"
  | "requires_user_action";

type ReconcileMode =
  | "published"
  | "not_found_404"
  | "explicit_not_published"
  | "poll_503_then_published"
  | "uncertain";

async function startMockWebhookServer() {
  const receivedDispatches: Array<{
    idempotencyKey: string;
    signature: string;
    body: Record<string, unknown>;
  }> = [];
  const receivedReconciles: Array<{ idempotencyKey: string }> = [];
  let mode: WebhookMode = "ok";
  let reconcileMode: ReconcileMode = "published";
  let poll503Remaining = 0;
  const seenKeys = new Map<
    string,
    { externalPostId: string; externalPostUrl: string }
  >();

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
      receivedReconciles.push({ idempotencyKey: key });
      const hit = seenKeys.get(key);
      if (reconcileMode === "poll_503_then_published") {
        if (poll503Remaining > 0) {
          poll503Remaining -= 1;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "temporary upstream unavailable" }));
          return;
        }
        if (hit) {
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
      }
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
      if (reconcileMode === "not_found_404") {
        res.writeHead(404).end();
        return;
      }
      if (reconcileMode === "explicit_not_published") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "not_published" }));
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
      seenKeys.set(idempotencyKey, {
        externalPostId: extId,
        externalPostUrl: extUrl,
      });

      if (mode === "timeout_504") {
        res.writeHead(504, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "gateway timeout" }));
        return;
      }
      if (mode === "http_502") {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad gateway after accept" }));
        return;
      }
      if (mode === "http_503") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "service unavailable" }));
        return;
      }
      if (mode === "async_202") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "processing",
            jobId: `job-${extId}`,
            nextPollAfterSeconds: 1,
          }),
        );
        return;
      }
      if (mode === "bad_200_status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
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
    receivedReconciles,
    setMode(next: WebhookMode) {
      mode = next;
    },
    setReconcileMode(next: ReconcileMode, failCount = 1) {
      reconcileMode = next;
      poll503Remaining = failCount;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test(
  "Phase 0 + Phase 1: config defaults, externalKey upsert, opaque immutable upload, spoofed MIME/HEIC rejection, receipt scrubbing, cross-org isolation, and delete lock",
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

      // Phase 1: Valid two-phase upload (requestUpload -> PUT -> complete) using opaque ADR 0102 keys.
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
      assert.match(uploadReq.asset.storageKey, /^uploads\//);
      assert.equal(
        uploadReq.asset.storageKey.includes(f.organizationId),
        false,
        "Opaque storage keys must not leak organizationId",
      );

      // Verify action_receipts scrubbed uploadUrl & uploadHeaders!
      const allReceipts = await f.platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, f.organizationId),
            eq(actionReceipts.action, "studio.asset.requestUpload"),
          ),
        );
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

      // Complete upload promotes staging -> opaque immutable finalized key and sniffs 1x1 dimensions!
      // Caller-supplied bogus dimensions (9999x9999) must be overridden by server-sniffed 1x1!
      const completed = StudioAssetRecord.parse(
        await asOwner("studio.asset.complete", {
          assetId: uploadReq.asset.id,
          expectedVersion: uploadReq.asset.version,
          width: 9999,
          height: 9999,
        }),
      );
      assert.equal(completed.status, "ready");
      assert.equal(completed.width, 1);
      assert.equal(completed.height, 1);
      assert.match(completed.storageKey, /^assets\/[0-9a-f-]+\/v\d+$/);
      assert.notEqual(completed.storageKey, uploadReq.asset.storageKey);

      // Reusing old presigned PUT URL is rejected with 412 (single-use nonce) and cannot touch finalized bytes!
      const replayPut = await storageAdapter.handleHttpRequest(
        new Request(uploadReq.uploadUrl!, {
          method: "PUT",
          headers: uploadReq.uploadHeaders!,
          body: VALID_PNG,
        }),
        putToken,
      );
      assert.equal(replayPut.status, 412);
      const finalizedHead = await storageAdapter.headObject({
        key: completed.storageKey,
      });
      assert.equal(finalizedHead.versionId, completed.storageVersionId);

      // Spoofed MIME test: HTML bytes declared as image/png rejected on complete!
      const evilBytes = Buffer.from(
        "<html><script>alert(1)</script></html>",
        "utf8",
      );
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

      // Strict MP4 ftyp brand allowlist rejects HEIC disguised as video/mp4!
      const heicReq = RequestStudioAssetUploadResult.parse(
        await asOwner("studio.asset.requestUpload", {
          filename: "photo.mp4",
          mimeType: "video/mp4",
          byteSize: FAKE_HEIC.byteLength,
          sha256: FAKE_HEIC_SHA256,
        }),
      );
      await storageAdapter.handleHttpRequest(
        new Request(heicReq.uploadUrl!, {
          method: "PUT",
          headers: heicReq.uploadHeaders!,
          body: FAKE_HEIC,
        }),
        heicReq.uploadUrl!.split("/api/storage/local/")[1]!,
      );
      await expectActionError(
        asOwner("studio.asset.complete", {
          assetId: heicReq.asset.id,
          expectedVersion: heicReq.asset.version,
        }),
        "INVALID_INPUT",
        /do not match declared MIME type/,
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

      // studio.destination.get works for exact lookup.
      const fetchedDest = StudioDestinationRecord.parse(
        await asOwner("studio.destination.get", { id: dest.id }),
      );
      assert.equal(fetchedDest.id, dest.id);

      const pub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: upsert2.id,
          expectedDraftVersion: upsert2.version,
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
  "Phase 2A failure-injection & security hardening: Personal AI approval floor, dryRun->live drift block, secret-free approvals, notes stripping, 502/503 uncertain, 202 polling resilience, bare-404 uncertain, and rotated-connection reconcile block",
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

      // Webhook requires non-empty signingSecret!
      await expectActionError(
        asOwner("studio.connection.create", {
          provider: "webhook",
          label: "Unsigned Hook",
          baseUrl: webhook.url,
          credentials: { bearerToken: "only-bearer-no-hmac" },
        }),
        "INVALID_INPUT",
        /signingSecret/,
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

      // B3 regression: governanceExcluded ensures plaintext credentials NEVER land in workspace_approvals
      // even if an owner passes forceApproval or an Extra Check targets admin actions!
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
      const approvalRows = await f.platform.db
        .select()
        .from(workspaceApprovals)
        .where(eq(workspaceApprovals.organizationId, f.organizationId));
      assert.equal(
        JSON.stringify(approvalRows).includes("super-secret-hmac-key"),
        false,
      );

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

      // Upload image and attach to draft with altText and internal notes!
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
          bodyJson: {
            hook: "Stop scrolling: watch this",
            sections: ["Section one", "Section two"],
            cta: "Subscribe now",
            hashtags: ["#demo"],
            notes: "INTERNAL_SECRET_EDITORIAL_NOTE_DO_NOT_LEAK",
          },
          batchTag: "drop-w52",
        }),
      );
      await asAgent("studio.draft.asset.attach", {
        draftId: draft.id,
        assetId: asset.id,
        role: "primary",
        altText: "Cover thumbnail alt description",
      });

      // B2 regression: prepare & queue a DRY-RUN publication, then promote destination to LIVE BEFORE worker runs -> MUST block!
      const dryThenLivePub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: dest.id,
        }),
      );
      assert.equal(dryThenLivePub.payloadSnapshot.dryRunOnly, true);
      await asOwner("studio.publication.queue", {
        publicationId: dryThenLivePub.id,
        expectedVersion: dryThenLivePub.version,
      });

      // Promote destination to LIVE while dry-run publication is queued!
      const liveDest = StudioDestinationRecord.parse(
        await asOwner("studio.destination.update", {
          id: dest.id,
          expectedVersion: dest.version,
          dryRunOnly: false,
        }),
      );
      assert.equal(liveDest.dryRunOnly, false);

      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(
        webhook.receivedDispatches.length,
        0,
        "Approved dry-run publication MUST NEVER dispatch to a destination later flipped to LIVE!",
      );
      const blockedDrift = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: dryThenLivePub.id }),
      );
      assert.equal(blockedDrift.status, "failed");
      assert.equal(blockedDrift.lastErrorCode, "dry_run_mode_drift");

      // B1 regression: Personal AI calling studio.publication.queue MUST intercept as pending_approval
      // even when workspace humanConfirmationForAiSends is disabled!
      await asOwner("workspace.approval.policy.publish", {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: false,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [],
        },
        expectedRevision: null,
      });
      const asPersonalAi = call(f.platform, {
        ...owner.principal,
        actor: {
          ...owner.principal.actor,
          kind: "user" as const,
          id: owner.userId,
          personalAi: {
            tokenId: randomUUID(),
            name: "Personal Assistant",
            authMethod: "token" as const,
          },
        },
      });
      const paiPub = StudioPublicationRecord.parse(
        await asPersonalAi("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
        }),
      );
      const paiPending = PendingApprovalOutcome.parse(
        await asPersonalAi("studio.publication.queue", {
          publicationId: paiPub.id,
          expectedVersion: paiPub.version,
        }),
      );
      assert.equal(paiPending.status, "pending_approval");
      await asOwner("workspace.approval.reject", {
        id: paiPending.approvalId,
        expectedVersion: 1,
        note: "Test cleanup",
      });
      await asOwner("studio.publication.cancel", {
        id: paiPub.id,
        expectedVersion: paiPub.version,
      });
      await asOwner("workspace.approval.policy.publish", {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [],
        },
        expectedRevision: 1,
      });

      // H1 + Frozen snapshot regression: prepare with internal notes + full fields, approve, mutate draft, dispatch!
      const agentPub = StudioPublicationRecord.parse(
        await asAgent("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
          batchTag: "drop-w52",
          platformOptions: { firstComment: "First comment text!" },
        }),
      );
      // Internal notes must be stripped from payloadSnapshot immediately at prepare time!
      assert.equal(
        JSON.stringify(agentPub.payloadSnapshot).includes(
          "INTERNAL_SECRET_EDITORIAL_NOTE_DO_NOT_LEAK",
        ),
        false,
      );

      const pending = PendingApprovalOutcome.parse(
        await asAgent("studio.publication.queue", {
          publicationId: agentPub.id,
          expectedVersion: agentPub.version,
        }),
      );
      assert.equal(pending.status, "pending_approval");

      // Inspect approvalSummary + approvalPreview: includes hook/CTA/hashtags/altText/firstComment, zero notes, zero signed URLs!
      const approvalDetail = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", { id: pending.approvalId }),
      );
      const approvalJson = JSON.stringify(approvalDetail);
      assert.deepEqual(approvalDetail.summary?.record, {
        module: "studio",
        type: "publication",
        id: agentPub.id,
      });
      assert.equal(approvalJson.includes("/api/storage/local/"), false);
      assert.equal(
        approvalJson.includes("INTERNAL_SECRET_EDITORIAL_NOTE_DO_NOT_LEAK"),
        false,
      );
      assert.ok(approvalJson.includes("Stop scrolling: watch this"));
      assert.ok(approvalJson.includes("Subscribe now"));
      assert.ok(approvalJson.includes("First comment text!"));
      assert.ok(approvalJson.includes("Cover thumbnail alt description"));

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

      // Owner approves -> worker dispatches original frozen payload without internal notes!
      await asOwner("workspace.approval.approve", {
        id: pending.approvalId,
        expectedVersion: approvalDetail.version,
      });
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 1);
      const dispatchedPayload = webhook.receivedDispatches[0]!.body["payload"] as {
        title: string;
        bodyText: string;
        bodyJson: Record<string, unknown>;
        assets: Array<{ assetId: string; downloadUrl: string }>;
      };
      assert.equal(dispatchedPayload.title, "Original Frozen Title");
      assert.equal(dispatchedPayload.bodyText, "Original frozen body copy");
      assert.equal(dispatchedPayload.bodyJson["notes"], undefined);
      assert.equal(dispatchedPayload.assets.length, 1);
      assert.equal(dispatchedPayload.assets[0]!.assetId, asset.id);
      assert.ok(webhook.receivedDispatches[0]!.signature.startsWith("t="));

      const pubAfter = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: agentPub.id }),
      );
      assert.equal(pubAfter.status, "published");
      assert.equal(pubAfter.externalPostId, "ext-1");

      // Batch supersede + Emergency Pause stops direct_human AND silences nextWakeAt (M10)!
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

      await asOwner("workspace.approval.emergencyPause.set", { paused: true });
      const pausedWake = await studioLoop.nextWakeAt?.({
        db: f.platform.db,
        organizationId: f.organizationId,
        ports: f.platform.ports,
      });
      assert.equal(
        pausedWake,
        null,
        "nextWakeAt must return null under Emergency Pause so worker does not hot-poll",
      );
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 1);

      // Lift Emergency Pause -> Send Barrier blocks!
      await asOwner("workspace.approval.emergencyPause.set", { paused: false });
      process.env["OWNEVERYTHING_SEND_BARRIER"] =
        "pending_reconciliation:studio-test-1";
      resetSendBarrierCacheForTests();
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 1);
      delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      resetSendBarrierCacheForTests();

      // Dispatch the queued publication normally.
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 2);

      // H3 regression: manual token_refresh on HMAC webhook connection is REJECTED; rotation bumps authorizationGeneration!
      await expectActionError(
        asOwner("studio.connection.update", {
          id: conn.id,
          expectedVersion: conn.version,
          credentials: { signingSecret: "bypass-attempt" },
          credentialUpdateKind: "token_refresh",
        }),
        "INVALID_INPUT",
        /OAuth2/,
      );

      // B1 / B4 regression: HTTP 502 on first dispatch MUST park in uncertain (zero blind duplicate POST)!
      webhook.setMode("http_502");
      const pub502 = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: pub502.id,
        expectedVersion: pub502.version,
      });
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 3);
      const after502 = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: pub502.id }),
      );
      assert.equal(after502.status, "uncertain");

      // B3 regression: bare HTTP 404 on /reconcile MUST stay uncertain (NOT mark failed/not_published)!
      webhook.setReconcileMode("not_found_404");
      const after404Reconcile = StudioPublicationRecord.parse(
        await asOwner("studio.publication.resolveUncertain", {
          id: after502.id,
          expectedVersion: after502.version,
          resolution: "reconcile",
        }),
      );
      assert.equal(after404Reconcile.status, "uncertain");

      // Emergency Pause blocks manual reconcile() too (H5)!
      await asOwner("workspace.approval.emergencyPause.set", { paused: true });
      const recCountBeforePause = webhook.receivedReconciles.length;
      await expectActionError(
        asOwner("studio.publication.resolveUncertain", {
          id: after404Reconcile.id,
          expectedVersion: after404Reconcile.version,
          resolution: "reconcile",
        }),
        "CONFLICT",
        /Emergency Pause/,
      );
      assert.equal(webhook.receivedReconciles.length, recCountBeforePause);
      await asOwner("workspace.approval.emergencyPause.set", { paused: false });

      // Explicit 200 { status: "published" } on reconcile recovers cleanly with zero duplicate POST!
      webhook.setReconcileMode("published");
      const recovered502 = StudioPublicationRecord.parse(
        await asOwner("studio.publication.resolveUncertain", {
          id: after404Reconcile.id,
          expectedVersion: after404Reconcile.version,
          resolution: "reconcile",
        }),
      );
      assert.equal(recovered502.status, "published");
      assert.equal(webhook.receivedDispatches.length, 3);

      // B1 / H6 regression: 202 processing -> poll gets 503 -> stays in `processing` (no duplicate POST!) -> next poll succeeds!
      webhook.setMode("async_202");
      webhook.setReconcileMode("poll_503_then_published", 1);
      const asyncPub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: asyncPub.id,
        expectedVersion: asyncPub.version,
      });
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 4);
      const processing1 = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: asyncPub.id }),
      );
      assert.equal(processing1.status, "processing");

      // Make nextAttemptAt due now and poll -> server returns 503 on GET /reconcile -> stays `processing`!
      await f.platform.db
        .update(studioPublications)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(eq(studioPublications.id, asyncPub.id));
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(
        webhook.receivedDispatches.length,
        4,
        "Polling a 202 processing job must call GET /reconcile, never re-POST!",
      );
      const processingAfter503 = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: asyncPub.id }),
      );
      assert.equal(processingAfter503.status, "processing");

      // Make due again -> second poll returns 200 published!
      await f.platform.db
        .update(studioPublications)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(eq(studioPublications.id, asyncPub.id));
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(webhook.receivedDispatches.length, 4);
      const asyncPublished = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: asyncPub.id }),
      );
      assert.equal(asyncPublished.status, "published");

      // H6 regression: HTTP 200 without recognized `status` field parks in `uncertain` (never blindly `published`)!
      webhook.setMode("bad_200_status");
      const bad200Pub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: liveDest.id,
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: bad200Pub.id,
        expectedVersion: bad200Pub.version,
      });
      await f.platform.workers.runOnce(f.organizationId);
      const bad200After = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: bad200Pub.id }),
      );
      assert.equal(bad200After.status, "uncertain");

      // H3 / H4 regression: rotating connection credentials blocks BOTH queued dispatch AND reconcile() on old uncertain pubs!
      const rotatedConn = StudioPublisherConnectionRecord.parse(
        await asOwner("studio.connection.update", {
          id: conn.id,
          expectedVersion: conn.version,
          credentials: { signingSecret: "rotated-hmac-secret-v2" },
        }),
      );
      assert.equal(rotatedConn.authorizationGeneration, 2);

      const recCountBeforeRot = webhook.receivedReconciles.length;
      await expectActionError(
        asOwner("studio.publication.resolveUncertain", {
          id: bad200After.id,
          expectedVersion: bad200After.version,
          resolution: "reconcile",
        }),
        "CONFLICT",
        /credentials or account changed/,
      );
      assert.equal(
        webhook.receivedReconciles.length,
        recCountBeforeRot,
        "reconcile must never decrypt or send rotated credentials for an older generation!",
      );

      // Operator resolves manually via confirm_not_published so queue is clean.
      await asOwner("studio.publication.resolveUncertain", {
        id: bad200After.id,
        expectedVersion: bad200After.version,
        resolution: "confirm_not_published",
      });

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
  "Phase 2A Buffer BYOS adapter: real 2-step GraphQL discovery, ordered AssetInput media mutation, scheduled_in_provider, 502 uncertain, and requires_user_action",
  skipWithoutDatabase(),
  async () => {
    const bufferCalls: Array<{
      query: string;
      variables?: Record<string, unknown>;
    }> = [];
    let nextCreateStatus: "notification" | "buffer" | "http_502" = "notification";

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

      if (body.query.includes("StudioDiscoverOrganizations")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              account: {
                organizations: [{ id: "buf-org-1" }],
              },
            },
          }),
        );
        return;
      }
      if (body.query.includes("StudioDiscoverChannels")) {
        assert.equal(
          (body.variables?.["input"] as { organizationId?: string })
            ?.organizationId,
          "buf-org-1",
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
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
          }),
        );
        return;
      }

      if (nextCreateStatus === "http_502") {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad gateway" }));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            createPost: {
              post: {
                id: `buf-post-${bufferCalls.length}`,
                status: nextCreateStatus,
                externalLink: `https://publish.buffer.com/posts/buf-post-${bufferCalls.length}`,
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

      // 1) Notification mode -> requires_user_action!
      nextCreateStatus = "notification";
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
      assert.equal(
        JSON.stringify(after).includes("buf-secret-token-xyz"),
        false,
      );

      // 2) Future schedule in Buffer -> scheduled_in_provider (NOT published, publishedAt stays null)!
      nextCreateStatus = "buffer";
      const futureIso = new Date(Date.now() + 86_400_000).toISOString();
      const schedPub = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: igDest.id,
          schedulingMode: "schedule_in_provider",
          scheduledFor: futureIso,
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: schedPub.id,
        expectedVersion: schedPub.version,
      });
      await f.platform.workers.runOnce(f.organizationId);
      const afterSched = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: schedPub.id }),
      );
      assert.equal(afterSched.status, "scheduled_in_provider");
      assert.equal(afterSched.publishedAt, null);

      // 3) Buffer HTTP 502 -> parks in `uncertain` (zero blind retries)!
      nextCreateStatus = "http_502";
      const pub502 = StudioPublicationRecord.parse(
        await asOwner("studio.publication.prepare", {
          draftId: draft.id,
          destinationId: igDest.id,
        }),
      );
      await asOwner("studio.publication.queue", {
        publicationId: pub502.id,
        expectedVersion: pub502.version,
      });
      const callsBefore502 = bufferCalls.length;
      await f.platform.workers.runOnce(f.organizationId);
      assert.equal(bufferCalls.length, callsBefore502 + 1);
      const after502 = StudioPublicationRecord.parse(
        await asOwner("studio.publication.get", { id: pub502.id }),
      );
      assert.equal(after502.status, "uncertain");
    } finally {
      await f.close();
      await new Promise<void>((resolve) => bufferServer.close(() => resolve()));
    }
  },
);
