import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import {
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  PluginRegistry,
  PortRegistry,
  PostgresOutboxEventBus,
  SUPPRESSION_RECONCILE,
  coreSchema,
  createDb,
  migrateCore,
  runSuppressionMirrorOnce,
  verifyContextTimestampedHmac,
  type Db,
  type Principal,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import {
  SUPPRESSION_MIRROR_SIGNATURE_CONTEXT,
  createControlPlaneSuppressionMirrorAdapter,
  createControlPlaneSuppressionMirrorPlugin,
  resolveControlPlaneSuppressionMirrorConfig,
} from "./suppression-mirror.ts";

const DATABASE_URL = process.env["DATABASE_URL"];

test("resolveControlPlaneSuppressionMirrorConfig requires opt-in flag, secret length, HTTPS, and boot-safe outbound URL validation", () => {
  assert.equal(resolveControlPlaneSuppressionMirrorConfig({}), undefined);
  // Without explicit opt-in flag, returns undefined even when URL + tick secret are set
  assert.equal(
    resolveControlPlaneSuppressionMirrorConfig({
      OWNEVERYTHING_CONTROL_PLANE_URL: "https://cloud.example.test",
      OWNEVERYTHING_TICK_SECRET: "tick_secret_0123456789abcdef",
    }),
    undefined,
  );
  assert.equal(
    resolveControlPlaneSuppressionMirrorConfig({
      OWNEVERYTHING_SUPPRESSION_MIRROR_ENABLED: "1",
      OWNEVERYTHING_CONTROL_PLANE_URL: "https://cloud.example.test",
      OWNEVERYTHING_TICK_SECRET: "short",
    }),
    undefined,
  );
  assert.equal(
    resolveControlPlaneSuppressionMirrorConfig({
      OWNEVERYTHING_SUPPRESSION_MIRROR_ENABLED: "1",
      OWNEVERYTHING_CONTROL_PLANE_URL: "http://cloud.example.test",
      OWNEVERYTHING_TICK_SECRET: "tick_secret_0123456789abcdef",
    }),
    undefined,
  );
  // Private/loopback IP without allow flags returns undefined (never crashes boot!)
  assert.equal(
    resolveControlPlaneSuppressionMirrorConfig({
      OWNEVERYTHING_SUPPRESSION_MIRROR_ENABLED: "1",
      OWNEVERYTHING_CONTROL_PLANE_URL: "https://10.0.0.5",
      OWNEVERYTHING_TICK_SECRET: "tick_secret_0123456789abcdef",
    }),
    undefined,
  );

  const httpsCfg = resolveControlPlaneSuppressionMirrorConfig({
    OWNEVERYTHING_SUPPRESSION_MIRROR_ENABLED: "1",
    OWNEVERYTHING_CONTROL_PLANE_URL: "https://cloud.example.test/",
    OWNEVERYTHING_TICK_SECRET: "tick_secret_0123456789abcdef",
  });
  assert.ok(httpsCfg);
  assert.equal(httpsCfg.baseUrl, "https://cloud.example.test");
  assert.equal(httpsCfg.secret, "tick_secret_0123456789abcdef");

  const loopbackTestCfg = resolveControlPlaneSuppressionMirrorConfig({
    OWNEVERYTHING_SUPPRESSION_MIRROR_ENABLED: "1",
    OWNEVERYTHING_CONTROL_PLANE_URL: "http://127.0.0.1:4000",
    OWNEVERYTHING_TICK_SECRET: "tick_secret_0123456789abcdef",
    NODE_ENV: "test",
  });
  assert.ok(loopbackTestCfg);
  assert.equal(loopbackTestCfg.secret, "tick_secret_0123456789abcdef");
  assert.equal(loopbackTestCfg.allowLoopbackHttp, true);
});

test("createControlPlaneSuppressionMirrorAdapter signs v2 HMAC requests and throws on HTTP errors", async () => {
  const secret = "mirror_unit_secret_0123456789abcdef";
  const received: Array<{
    url: string;
    context: string | null;
    timestamp: string | null;
    signature: string | null;
    rawBody: string;
  }> = [];
  let statusToReturn = 200;

  const adapter = createControlPlaneSuppressionMirrorAdapter({
    baseUrl: "https://cloud.example.test",
    secret,
    now: () => 1_700_000_000_000,
    fetcher: async (input, init) => {
      const headers = new Headers(init?.headers);
      const rawBody = String(init?.body ?? "");
      received.push({
        url: String(input),
        context: headers.get("x-owneverything-signature-context"),
        timestamp: headers.get("x-owneverything-timestamp"),
        signature: headers.get("x-owneverything-signature"),
        rawBody,
      });
      if (statusToReturn !== 200) {
        return new Response(JSON.stringify({ error: "retry" }), {
          status: statusToReturn,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({ ok: true, bufferedCount: 1, totalReceived: 1 });
    },
  });

  const res = await adapter.mirrorSuppressions({
    organizationId: "org_mirror_unit",
    suppressions: [
      {
        channel: "email",
        matchKind: "address",
        targetNormalized: "optout@example.test",
        scope: "marketing_all",
        reason: "unsubscribe",
        sourceEventId: "live:evt-1",
        createdAt: "2026-12-13T10:00:00.000Z",
      },
    ],
  });
  assert.deepEqual(res, { bufferedCount: 1 });
  assert.equal(received.length, 1);
  assert.equal(
    received[0]!.url,
    "https://cloud.example.test/api/internal/suppressions/mirror",
  );
  assert.equal(received[0]!.context, SUPPRESSION_MIRROR_SIGNATURE_CONTEXT);
  assert.equal(
    verifyContextTimestampedHmac({
      context: SUPPRESSION_MIRROR_SIGNATURE_CONTEXT,
      secret,
      timestamp: received[0]!.timestamp,
      signature: received[0]!.signature,
      rawBody: received[0]!.rawBody,
      nowMs: 1_700_000_000_000,
    }),
    true,
  );

  statusToReturn = 503;
  await assert.rejects(
    () =>
      adapter.mirrorSuppressions({
        organizationId: "org_mirror_unit",
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: "optout@example.test",
            scope: "marketing_all",
            reason: "unsubscribe",
            sourceEventId: "live:evt-2",
            createdAt: "2026-12-13T10:00:00.000Z",
          },
        ],
      }),
    /HTTP 503/,
  );
});

if (DATABASE_URL) {
  let db: Db;
  let close: () => Promise<void>;

  before(async () => {
    const conn = createDb(DATABASE_URL);
    db = conn.db;
    close = conn.close;
    await migrateCore(db);
  });

  after(async () => {
    await close();
  });

  test("workspacePlugin enqueues live compliance suppressions without HTTP in outbox tx, isolates co-subscribers, and worker mirrors & retries out-of-band", async () => {
    const orgId = `org-mirror-e2e-${randomUUID().slice(0, 8)}`;
    const secret = "live_mirror_e2e_secret_0123456789abcdef";
    await db.delete(coreSchema.outbox);
    await db.delete(coreSchema.workspaceSuppressionMirrors);
    let failFirstRequest = true;
    let totalHttpAttempts = 0;
    const coSubscriberSeen: string[] = [];
    const mirroredPayloads: Array<{
      organizationId: string;
      suppressions: Array<{
        targetNormalized: string;
        reason: string;
        sourceEventId: string;
      }>;
    }> = [];

    const mockServer = createServer(async (req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks);
      totalHttpAttempts += 1;

      const okSig = verifyContextTimestampedHmac({
        context: SUPPRESSION_MIRROR_SIGNATURE_CONTEXT,
        secret,
        timestamp: String(req.headers["x-owneverything-timestamp"] ?? ""),
        signature: String(req.headers["x-owneverything-signature"] ?? ""),
        rawBody,
      });
      if (!okSig) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      if (failFirstRequest) {
        failFirstRequest = false;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Temporary maintenance" }));
        return;
      }

      const body = JSON.parse(rawBody.toString("utf8")) as {
        organizationId: string;
        suppressions: Array<{
          targetNormalized: string;
          reason: string;
          sourceEventId: string;
        }>;
      };
      mirroredPayloads.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          bufferedCount: body.suppressions.length,
          totalReceived: body.suppressions.length,
        }),
      );
    });

    await new Promise<void>((resolve) =>
      mockServer.listen(0, "127.0.0.1", resolve),
    );
    const port = (mockServer.address() as AddressInfo).port;

    try {
      const plugins = new PluginRegistry();
      const actions = new ActionRegistry(plugins);
      const attributes = new AttributeRegistry(plugins);
      const configurations = new ConfigurationRegistry();
      const ports = new PortRegistry(plugins);
      const bus = new PostgresOutboxEventBus(db, {
        backoffMs: [0],
        maxAttempts: 5,
      });
      const runtime = new ActionRuntime(db, actions, bus, ports);

      const mirrorPlugin = createControlPlaneSuppressionMirrorPlugin({
        baseUrl: `http://127.0.0.1:${port}`,
        secret,
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      });

      plugins.register(workspacePlugin.manifest);
      plugins.register(mirrorPlugin.manifest);

      const installCtx = {
        actions,
        attributes,
        configurations,
        bus,
        ports,
        execute: runtime.execute.bind(runtime),
      };
      workspacePlugin.install(installCtx);
      mirrorPlugin.install(installCtx);
      // Register a co-subscriber (analogous to broadcasts.suppression.syncWorkspace) AFTER workspacePlugin
      bus.subscribe<{ id: string }>("workspace.suppression.added", async (event) => {
        if (event.organizationId === orgId) {
          coSubscriberSeen.push(event.payload.id);
        }
      });

      const servicePrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "service", id: "public.unsubscribe" },
        permissions: ["email:manage", "email:read"],
      };

      // 1. Live unsubscribe writes contact_suppression + metadata-only outbox event (no email in payload).
      await runtime.execute(
        "workspace.suppression.add",
        {
          matchKind: "address",
          target: "Resident@Example.Test",
          scope: "marketing_all",
          reason: "unsubscribe",
        },
        servicePrincipal,
        randomUUID(),
      );

      const outboxRows = await db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, orgId));
      const addedRow = outboxRows.find(
        (row) => row.type === "workspace.suppression.added",
      );
      assert.ok(addedRow, "Expected workspace.suppression.added outbox row");
      assert.equal(
        JSON.stringify(addedRow.payload).toLowerCase().includes("resident@"),
        false,
        "Outbox payload must remain metadata-only (zero PII)",
      );

      // Outbox drain ONLY enqueues into workspace_suppression_mirrors (zero HTTP inside outbox tx!)
      // and co-subscribers execute cleanly immediately even while Control Plane will return 503.
      await bus.drain();
      assert.equal(totalHttpAttempts, 0, "Outbox drain must never perform mirror HTTP inside the outbox tx");
      assert.equal(coSubscriberSeen.length, 1, "Co-subscribers must receive workspace.suppression.added immediately");

      const queuedRows = await db
        .select()
        .from(coreSchema.workspaceSuppressionMirrors)
        .where(eq(coreSchema.workspaceSuppressionMirrors.organizationId, orgId));
      assert.equal(queuedRows.length, 1);
      assert.equal(queuedRows[0]!.status, "queued");

      // Worker pass 1 hits 503 -> backs off as queued; pass 2 (after backoff window) succeeds!
      let clockMs = Date.now();
      const ran1 = await runSuppressionMirrorOnce({ db, ports }, orgId, {
        now: () => new Date(clockMs),
      });
      assert.equal(ran1, true);
      assert.equal(totalHttpAttempts, 1);
      assert.equal(mirroredPayloads.length, 0);

      clockMs += 10_000;
      const ran2 = await runSuppressionMirrorOnce({ db, ports }, orgId, {
        now: () => new Date(clockMs),
      });
      assert.equal(ran2, true);
      assert.equal(totalHttpAttempts, 2);
      assert.equal(mirroredPayloads.length, 1);
      assert.equal(mirroredPayloads[0]!.organizationId, orgId);
      assert.equal(
        mirroredPayloads[0]!.suppressions[0]!.targetNormalized,
        "resident@example.test",
      );
      assert.equal(mirroredPayloads[0]!.suppressions[0]!.reason, "unsubscribe");
      assert.match(
        mirroredPayloads[0]!.suppressions[0]!.sourceEventId,
        /^live:/,
      );

      // 2. manual_dnc is NOT enqueued or mirrored to Control Plane compliance buffer.
      await runtime.execute(
        "workspace.suppression.add",
        {
          matchKind: "address",
          target: "manual-only@example.test",
          scope: "outbound",
          reason: "manual_dnc",
        },
        servicePrincipal,
        randomUUID(),
      );
      await bus.drain();
      await runSuppressionMirrorOnce({ db, ports }, orgId, {
        now: () => new Date(clockMs + 10_000),
      });
      assert.equal(mirroredPayloads.length, 1);

      // 3. Replayed suppressions from workspace.suppression.reconcile do NOT ping-pong back.
      await runtime.execute(
        "workspace.suppression.reconcile",
        {
          finalize: true,
          suppressions: [
            {
              channel: "email",
              matchKind: "address",
              targetNormalized: "replayed@example.test",
              scope: "marketing_all",
              reason: "complaint",
              sourceEventId: `cp:replay:${randomUUID()}`,
              createdAt: new Date().toISOString(),
            },
          ],
        },
        {
          organizationId: orgId,
          actor: { kind: "service", id: "control-plane:suppression-reconcile" },
          permissions: [SUPPRESSION_RECONCILE],
        },
        randomUUID(),
      );
      await bus.drain();
      await runSuppressionMirrorOnce({ db, ports }, orgId, {
        now: () => new Date(clockMs + 20_000),
      });
      assert.equal(mirroredPayloads.length, 1);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });
}
