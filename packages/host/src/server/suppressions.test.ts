import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import {
  EmailOutboundPort,
  OutboundEmail,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  assertSendBarrierCleared,
  coreSchema,
  dispatchOutboundEmail,
  findActiveSuppression,
  isSendBarrierBlocked,
  resetSendBarrierCacheForTests,
  sendBarrierResolutions,
  setWorkspaceAppEnabled,
  signContextTimestampedHmac,
  signTimestampedHmac,
  withDnsResolver,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { corePlugins, createPlatform } from "./index.ts";
import {
  SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
  handleSuppressionReconcile,
  MAX_SUPPRESSION_RECONCILE_BYTES,
} from "./suppressions.ts";
import type { Workspace } from "./workspace.ts";

const secret = "disposable-suppression-reconcile-secret";
const nowMs = 1_800_000_000_000;

function signedReconcileRequest(
  body: string | Buffer<ArrayBuffer>,
  overrides: {
    secret?: string;
    timestamp?: string;
    signature?: string | null;
    signatureContext?: string | null;
    scheme?: "v1" | "v2";
    method?: string;
  } = {},
) {
  const timestamp = overrides.timestamp ?? String(nowMs / 1000);
  const signature =
    overrides.signature === undefined
      ? overrides.scheme === "v2"
        ? signContextTimestampedHmac(
            overrides.signatureContext ?? SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
            overrides.secret ?? secret,
            timestamp,
            body,
          )
        : signTimestampedHmac("v1", overrides.secret ?? secret, timestamp, body)
      : overrides.signature;
  const method = overrides.method ?? "POST";
  return new Request("https://workspace.test/api/internal/suppressions/reconcile", {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-OwnEverything-Timestamp": timestamp,
      ...(signature === null ? {} : { "X-OwnEverything-Signature": signature }),
      ...(overrides.signatureContext
        ? { "X-OwnEverything-Signature-Context": overrides.signatureContext }
        : {}),
    },
    ...(method === "POST" ? { body } : {}),
  });
}

test("handleSuppressionReconcile enforces HTTP method, secret config, HMAC auth, Tick-body separation, size cap, schema, and tenant match", async () => {
  const orgId = `org_${randomUUID()}`;
  const seenKeys: string[] = [];
  let executeCalls = 0;
  const workspace = {
    config: { organizationId: orgId },
    platform: {
      runtime: {
        async execute(
          _name: string,
          _input: unknown,
          _principal: unknown,
          idempotencyKey: string,
        ) {
          executeCalls += 1;
          seenKeys.push(idempotencyKey);
          return {
            ok: true,
            barrierCleared: true,
            barrierId: "sb_1",
            replayedCount: 0,
            insertedCount: 0,
            portAppliedCount: 0,
          };
        },
      },
    },
  } as unknown as Workspace;

  const validBody = JSON.stringify({
    organizationId: orgId,
    barrierId: "sb_1",
    suppressions: [],
  });

  const getRes = await handleSuppressionReconcile(
    signedReconcileRequest(validBody, { method: "GET" }),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get("allow"), "POST");

  const unconfiguredRes = await handleSuppressionReconcile(
    signedReconcileRequest(validBody),
    workspace,
    { secret: "too-short", now: () => nowMs },
  );
  assert.equal(unconfiguredRes.status, 503);

  const badSigRes = await handleSuppressionReconcile(
    signedReconcileRequest(validBody, { signature: "v1=deadbeef" }),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(badSigRes.status, 401);

  const oversized = Buffer.alloc(MAX_SUPPRESSION_RECONCILE_BYTES + 1, 0x61);
  const tooLargeRes = await handleSuppressionReconcile(
    signedReconcileRequest(oversized),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(tooLargeRes.status, 413);

  const badJsonRes = await handleSuppressionReconcile(
    signedReconcileRequest("{not-json"),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(badJsonRes.status, 400);

  const wrongOrgBody = JSON.stringify({
    organizationId: "org_other",
    barrierId: "sb_1",
    suppressions: [],
  });
  const wrongOrgRes = await handleSuppressionReconcile(
    signedReconcileRequest(wrongOrgBody),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(wrongOrgRes.status, 403);
  assert.equal(executeCalls, 0);

  // Captured Tick payload {"organizationId": "..."} (missing suppressions) is rejected with 400.
  const tickPayloadRes = await handleSuppressionReconcile(
    signedReconcileRequest(JSON.stringify({ organizationId: orgId })),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(tickPayloadRes.status, 400);
  assert.equal(executeCalls, 0);

  // Explicit X-OwnEverything-Signature-Context rejects v1 Tick signatures and accepts v2.
  const v1WithContextRes = await handleSuppressionReconcile(
    signedReconcileRequest(validBody, {
      scheme: "v1",
      signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
    }),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(v1WithContextRes.status, 401);

  const wrongContextRes = await handleSuppressionReconcile(
    signedReconcileRequest(validBody, {
      scheme: "v2",
      signatureContext: "tick",
    }),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(wrongContextRes.status, 401);

  const okRes = await handleSuppressionReconcile(
    signedReconcileRequest(validBody, {
      scheme: "v2",
      signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
    }),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(okRes.status, 200);
  assert.equal(executeCalls, 1);
  assert.deepEqual(await okRes.json(), {
    ok: true,
    barrierCleared: true,
    barrierId: "sb_1",
    replayedCount: 0,
    insertedCount: 0,
    portAppliedCount: 0,
  });

  // Reordered JSON keys produce the same canonical idempotencyKey.
  const reorderedBody = JSON.stringify({
    suppressions: [],
    barrierId: "sb_1",
    organizationId: orgId,
  });
  const reorderedRes = await handleSuppressionReconcile(
    signedReconcileRequest(reorderedBody),
    workspace,
    { secret, now: () => nowMs },
  );
  assert.equal(reorderedRes.status, 200);
  assert.equal(seenKeys.length, 2);
  assert.equal(seenKeys[0], seenKeys[1]);
});

const databaseUrl = process.env["DATABASE_URL"];

test(
  "handleSuppressionReconcile replays suppressions, clears send barrier, and wakes requiresSendBarrierClear worker loops",
  { skip: databaseUrl ? false : "DATABASE_URL not set" },
  async () => {
    resetSendBarrierCacheForTests();
    const orgId = `org_host_barrier_${randomUUID()}`;
    const barrierId = `sb_${randomUUID()}`;
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    let gatedRuns = 0;

    const gatedLoopPlugin: ServerPlugin = {
      manifest: {
        name: "inbox",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
      },
      install({ workers }) {
        workers?.register("inbox", {
          id: "mailbox-sync",
          requiresSendBarrierClear: true,
          idleIntervalMs: 60_000,
          async runOnce() {
            gatedRuns += 1;
            return false;
          },
        });
      },
    };

    const platform = createPlatform(databaseUrl!, [
      ...corePlugins,
      gatedLoopPlugin,
    ]);
    await platform.migrate();
    await setWorkspaceAppEnabled(platform.db, orgId, "inbox", true);

    const workspace = {
      config: { organizationId: orgId },
      platform,
    } as unknown as Workspace;

    process.env["OWNEVERYTHING_SEND_BARRIER"] = `pending_reconciliation:${barrierId}`;
    const workerController = new AbortController();
    try {
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), true);
      await assert.rejects(
        () => assertSendBarrierCleared(platform.db, orgId),
        /paused pending suppression reconciliation/,
      );

      // Polling once via platform.workers.runOnce skips the gated loop.
      const blocked = await platform.workers.runOnce(orgId);
      const inboxResult = blocked.find((r) => r.plugin === "inbox");
      assert.equal(inboxResult?.status, "skipped_unconfigured");
      assert.equal(gatedRuns, 0);

      // Start event-driven workers; gated loop remains paused while barrier is active.
      platform.workers.start(orgId, {
        mode: "event-driven",
        signal: workerController.signal,
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(gatedRuns, 0);

      // Signed reconcile request replays suppressions, clears barrier, and wakes gated loop.
      const body = JSON.stringify({
        organizationId: orgId,
        barrierId,
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: "Bounced@Example.com",
            scope: "marketing_all",
            reason: "hard_bounce",
            sourceEventId: `evt_${randomUUID()}`,
            createdAt: "2026-12-13T00:00:00.000Z",
          },
        ],
      });
      const res = await handleSuppressionReconcile(
        signedReconcileRequest(body),
        workspace,
        { secret, now: () => nowMs },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true,
        barrierCleared: true,
        barrierId,
        replayedCount: 1,
        insertedCount: 1,
        portAppliedCount: 1,
      });
      const firstSuppressedRows = await platform.db
        .select()
        .from(coreSchema.contactSuppressions)
        .where(eq(coreSchema.contactSuppressions.organizationId, orgId));
      assert.equal(firstSuppressedRows.length, 1);
      assert.equal(firstSuppressedRows[0]?.targetNormalized, "bounced@example.com");
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), false);

      // Wait briefly for dispatchMutationWakes -> wakeSpecificLoop to run the gated loop.
      const deadline = Date.now() + 2000;
      while (gatedRuns === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(gatedRuns >= 1, "Expected gated loop to wake after reconciliation");

      // Idempotent retry returns 200 without duplicating replay.
      const retryRes = await handleSuppressionReconcile(
        signedReconcileRequest(body),
        workspace,
        { secret, now: () => nowMs },
      );
      assert.equal(retryRes.status, 200);
      const afterRetryRows = await platform.db
        .select()
        .from(coreSchema.contactSuppressions)
        .where(eq(coreSchema.contactSuppressions.organizationId, orgId));
      assert.equal(afterRetryRows.length, 1);

      // Different payload sharing the same barrierId succeeds (never 409 Conflict).
      const secondPayloadBody = JSON.stringify({
        organizationId: orgId,
        barrierId,
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: "second@example.com",
            scope: "marketing_all",
            reason: "complaint",
            sourceEventId: `evt_${randomUUID()}`,
            createdAt: "2026-12-13T00:01:00.000Z",
          },
        ],
      });
      const secondRes = await handleSuppressionReconcile(
        signedReconcileRequest(secondPayloadBody),
        workspace,
        { secret, now: () => nowMs },
      );
      assert.equal(secondRes.status, 200);
      const afterSecondRows = await platform.db
        .select()
        .from(coreSchema.contactSuppressions)
        .where(eq(coreSchema.contactSuppressions.organizationId, orgId));
      assert.equal(afterSecondRows.length, 2);
      assert.ok(afterSecondRows.some((r) => r.targetNormalized === "second@example.com"));

      // Mismatched barrierId returns 409 Conflict; matching max-length (200-char)
      // barrierId stays within ActionRuntime's 200-char idempotencyKey limit.
      const maxBarrierId = `sb_${"x".repeat(197)}`;
      const maxBarrierBody = JSON.stringify({
        organizationId: orgId,
        barrierId: maxBarrierId,
        suppressions: [],
      });
      const mismatchedRes = await handleSuppressionReconcile(
        signedReconcileRequest(maxBarrierBody),
        workspace,
        { secret, now: () => nowMs },
      );
      assert.equal(mismatchedRes.status, 409);

      process.env["OWNEVERYTHING_SEND_BARRIER"] =
        `pending_reconciliation:${maxBarrierId}`;
      const maxBarrierRes = await handleSuppressionReconcile(
        signedReconcileRequest(maxBarrierBody),
        workspace,
        { secret, now: () => nowMs },
      );
      assert.equal(maxBarrierRes.status, 200);
    } finally {
      workerController.abort();
      await platform.close();
      resetSendBarrierCacheForTests();
      if (prevBarrier === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      }
    }
  },
);

test(
  "triggerLoop preserves wakeRequested when workspace.suppression.reconcile commits while isSendBarrierBlocked is in flight",
  { skip: databaseUrl ? false : "DATABASE_URL not set" },
  async () => {
    resetSendBarrierCacheForTests();
    const orgId = `org_host_wake_race_${randomUUID()}`;
    const barrierId = `sb_${randomUUID()}`;
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    let gatedRuns = 0;

    const gatedLoopPlugin: ServerPlugin = {
      manifest: {
        name: "inbox",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
      },
      install({ workers }) {
        workers?.register("inbox", {
          id: "mailbox-sync",
          requiresSendBarrierClear: true,
          idleIntervalMs: 60_000,
          async runOnce() {
            gatedRuns += 1;
            return false;
          },
        });
      },
    };

    const platform = createPlatform(databaseUrl!, [
      ...corePlugins,
      gatedLoopPlugin,
    ]);
    await platform.migrate();
    await setWorkspaceAppEnabled(platform.db, orgId, "inbox", true);

    const workspace = {
      config: { organizationId: orgId },
      platform,
    } as unknown as Workspace;

    // Intercept the first send_barrier_resolutions lookup from triggerLoop's
    // isSendBarrierBlocked check after it executes its pre-commit DB read so we
    // can deterministically commit reconcile while triggerLoop is mid-await.
    const client = (
      platform.db as unknown as {
        $client: {
          unsafe: (
            ...args: unknown[]
          ) => Promise<unknown> & { values?: () => Promise<unknown> };
        };
      }
    ).$client;
    const origUnsafe = client.unsafe.bind(client);
    let intercepted = false;
    let signalQueryEntered!: () => void;
    const queryEntered = new Promise<void>((resolve) => {
      signalQueryEntered = resolve;
    });
    let releaseQuery!: () => void;
    const queryReleased = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    client.unsafe = ((...args: unknown[]) => {
      const sqlText = String(args[0] ?? "");
      if (!intercepted && sqlText.includes("send_barrier_resolutions")) {
        intercepted = true;
        client.unsafe = origUnsafe;
        const pending = origUnsafe(...args);
        return {
          values: async () => {
            const rows = await pending.values!();
            signalQueryEntered();
            await queryReleased;
            return rows;
          },
          then: (
            onFulfilled?: ((value: unknown) => unknown) | null,
            onRejected?: ((reason: unknown) => unknown) | null,
          ) =>
            pending
              .then(async (rows) => {
                signalQueryEntered();
                await queryReleased;
                return rows;
              })
              .then(onFulfilled, onRejected),
        } as unknown as ReturnType<typeof origUnsafe>;
      }
      return origUnsafe(...args);
    }) as typeof client.unsafe;

    process.env["OWNEVERYTHING_SEND_BARRIER"] = `pending_reconciliation:${barrierId}`;
    const workerController = new AbortController();
    try {
      platform.workers.start(orgId, {
        mode: "event-driven",
        signal: workerController.signal,
      });

      await queryEntered;

      const body = JSON.stringify({
        organizationId: orgId,
        barrierId,
        suppressions: [],
      });
      const res = await handleSuppressionReconcile(
        signedReconcileRequest(body),
        workspace,
        { secret, now: () => nowMs },
      );
      assert.equal(res.status, 200);

      releaseQuery();

      const deadline = Date.now() + 2000;
      while (gatedRuns === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        gatedRuns >= 1,
        "Expected triggerLoop to honor wakeRequested after in-flight isSendBarrierBlocked resolves",
      );
    } finally {
      client.unsafe = origUnsafe;
      releaseQuery?.();
      workerController.abort();
      await platform.close();
      resetSendBarrierCacheForTests();
      if (prevBarrier === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      }
    }
  },
);

test(
  "handleSuppressionReconcile clears unnamed barrier on receipt replay and triggerLoop retries cleanly on transient barrier DB errors",
  { skip: databaseUrl ? false : "DATABASE_URL not set" },
  async () => {
    resetSendBarrierCacheForTests();
    const orgId = `org_host_unnamed_err_${randomUUID()}`;
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    const prevDedicatedSecret = process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"];
    let gatedRuns = 0;

    const gatedLoopPlugin: ServerPlugin = {
      manifest: {
        name: "inbox",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
      },
      install({ workers }) {
        workers?.register("inbox", {
          id: "mailbox-sync",
          requiresSendBarrierClear: true,
          idleIntervalMs: 100,
          async runOnce() {
            gatedRuns += 1;
            return false;
          },
        });
      },
    };

    const platform = createPlatform(databaseUrl!, [
      ...corePlugins,
      gatedLoopPlugin,
    ]);
    await platform.migrate();
    await setWorkspaceAppEnabled(platform.db, orgId, "inbox", true);

    const workspace = {
      config: { organizationId: orgId },
      platform,
    } as unknown as Workspace;

    // 1. Unnamed barrier: finalize: false must NOT clear in-memory barrier.
    process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
    process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"] = secret;
    const nonFinalUnnamedBody = JSON.stringify({
      organizationId: orgId,
      finalize: false,
      suppressions: [],
    });
    const unnamedBody = JSON.stringify({
      organizationId: orgId,
      suppressions: [],
    });

    const workerController = new AbortController();
    try {
      const nonFinalRes = await handleSuppressionReconcile(
        signedReconcileRequest(nonFinalUnnamedBody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(nonFinalRes.status, 200);
      assert.equal((await nonFinalRes.json()).barrierCleared, false);
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), true);

      // Dedicated OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET rejects legacy v1 and accepts v2.
      const v1Res = await handleSuppressionReconcile(
        signedReconcileRequest(unnamedBody, { scheme: "v1" }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(v1Res.status, 401);

      const firstRes = await handleSuppressionReconcile(
        signedReconcileRequest(unnamedBody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(firstRes.status, 200);
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), false);

      // Simulate restart (reset cache) + start embedded workers while blocked, then
      // replay the committed unnamed receipt: must restore clearance AND wake the sleeping worker.
      resetSendBarrierCacheForTests();
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), true);
      platform.workers.start(orgId, {
        mode: "event-driven",
        signal: workerController.signal,
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(gatedRuns, 0);

      const replayRes = await handleSuppressionReconcile(
        signedReconcileRequest(unnamedBody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(replayRes.status, 200);
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), false);
      const unnamedWakeDeadline = Date.now() + 2000;
      while (gatedRuns === 0 && Date.now() < unnamedWakeDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        gatedRuns >= 1,
        "Expected unnamed receipt replay to wake already-blocked embedded worker loop",
      );

      // 2. Replaying a committed generation-A receipt while generation B is active returns 409 CONFLICT.
      resetSendBarrierCacheForTests();
      const genA = `sb_genA_${randomUUID()}`;
      const genB = `sb_genB_${randomUUID()}`;
      process.env["OWNEVERYTHING_SEND_BARRIER"] = `pending_reconciliation:${genA}`;
      const genABody = JSON.stringify({
        organizationId: orgId,
        barrierId: genA,
        suppressions: [],
      });
      const genARes = await handleSuppressionReconcile(
        signedReconcileRequest(genABody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(genARes.status, 200);

      process.env["OWNEVERYTHING_SEND_BARRIER"] = `pending_reconciliation:${genB}`;
      const staleGenARes = await handleSuppressionReconcile(
        signedReconcileRequest(genABody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(staleGenARes.status, 409);

      // 2b. Premature finalized request for future generation B while env is clear
      //     returns 409 CONFLICT and writes zero receipt/resolution row, so when
      //     generation B later becomes active the exact identical request succeeds.
      resetSendBarrierCacheForTests();
      delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      const genFuture = `sb_future_${randomUUID()}`;
      const futureBody = JSON.stringify({
        organizationId: orgId,
        barrierId: genFuture,
        finalize: true,
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: "future-gen@example.com",
            scope: "marketing_all",
            reason: "unsubscribe",
            sourceEventId: `evt_future_${randomUUID()}`,
            createdAt: "2026-12-13T00:00:00.000Z",
          },
        ],
      });
      const futurePreRes = await handleSuppressionReconcile(
        signedReconcileRequest(futureBody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(futurePreRes.status, 409);

      const prematureResolutions = await platform.db
        .select()
        .from(sendBarrierResolutions)
        .where(
          and(
            eq(sendBarrierResolutions.organizationId, orgId),
            eq(sendBarrierResolutions.barrierId, genFuture),
          ),
        );
      assert.equal(prematureResolutions.length, 0);
      const prematureReceipts = await platform.db
        .select()
        .from(coreSchema.actionReceipts)
        .where(
          and(
            eq(coreSchema.actionReceipts.organizationId, orgId),
            eq(coreSchema.actionReceipts.action, "workspace.suppression.reconcile"),
          ),
        );
      assert.equal(
        prematureReceipts.some((r) => r.key.startsWith(`reconcile:${genFuture}:`)),
        false,
      );

      process.env["OWNEVERYTHING_SEND_BARRIER"] = `pending_reconciliation:${genFuture}`;
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), true);

      const futureActiveRes = await handleSuppressionReconcile(
        signedReconcileRequest(futureBody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(futureActiveRes.status, 200);
      assert.deepEqual(await futureActiveRes.json(), {
        ok: true,
        barrierCleared: true,
        barrierId: genFuture,
        replayedCount: 1,
        insertedCount: 1,
        portAppliedCount: 1,
      });
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), false);

      // 2c. ID-less receipt committed while clear returns barrierCleared: false if replayed while a named barrier is active.
      delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      const idlessClearBody = JSON.stringify({
        organizationId: orgId,
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: "clear-idless@example.com",
            scope: "marketing_all",
            reason: "unsubscribe",
            sourceEventId: `evt_clear_idless_${randomUUID()}`,
            createdAt: "2026-12-13T00:00:00.000Z",
          },
        ],
      });
      const clearCommitRes = await handleSuppressionReconcile(
        signedReconcileRequest(idlessClearBody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(clearCommitRes.status, 200);
      assert.equal((await clearCommitRes.json()).barrierCleared, true);

      const genActiveForIdless = `sb_active_${randomUUID()}`;
      process.env["OWNEVERYTHING_SEND_BARRIER"] =
        `pending_reconciliation:${genActiveForIdless}`;
      const idlessReplayWhileBlocked = await handleSuppressionReconcile(
        signedReconcileRequest(idlessClearBody, {
          scheme: "v2",
          signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        }),
        workspace,
        { now: () => nowMs },
      );
      assert.equal(idlessReplayWhileBlocked.status, 200);
      assert.equal((await idlessReplayWhileBlocked.json()).barrierCleared, false);
      assert.equal(await isSendBarrierBlocked(platform.db, orgId), true);

      // 3. Transient DB error during triggerLoop's isSendBarrierBlocked stays fail-closed and retries.
      await platform.workers.stop();
      gatedRuns = 0;
      const errController = new AbortController();
      resetSendBarrierCacheForTests();
      const namedBarrierId = `sb_${randomUUID()}`;
      process.env["OWNEVERYTHING_SEND_BARRIER"] =
        `pending_reconciliation:${namedBarrierId}`;

      const client = (
        platform.db as unknown as {
          $client: { unsafe: (...args: unknown[]) => unknown };
        }
      ).$client;
      const origUnsafe = client.unsafe.bind(client);
      let failedOnce = false;
      let signalFailed!: () => void;
      const failedPromise = new Promise<void>((resolve) => {
        signalFailed = resolve;
      });
      client.unsafe = ((...args: unknown[]) => {
        const sqlText = String(args[0] ?? "");
        if (!failedOnce && sqlText.includes("send_barrier_resolutions")) {
          failedOnce = true;
          client.unsafe = origUnsafe;
          signalFailed();
          return {
            values: () => Promise.reject(new Error("Transient barrier DB failure")),
            then: (
              _onFulfilled?: ((value: unknown) => unknown) | null,
              onRejected?: ((reason: unknown) => unknown) | null,
            ) =>
              Promise.reject(new Error("Transient barrier DB failure")).then(
                undefined,
                onRejected,
              ),
          };
        }
        return origUnsafe(...args);
      }) as typeof client.unsafe;

      try {
        platform.workers.start(orgId, {
          mode: "event-driven",
          signal: errController.signal,
        });

        await failedPromise;
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(gatedRuns, 0);

        // Now reconcile cleanly and confirm the scheduled retry wakes & runs after clearing.
        const clearBody = JSON.stringify({
          organizationId: orgId,
          barrierId: namedBarrierId,
          suppressions: [],
        });
        const clearRes = await handleSuppressionReconcile(
          signedReconcileRequest(clearBody, {
            scheme: "v2",
            signatureContext: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
          }),
          workspace,
          { now: () => nowMs },
        );
        assert.equal(clearRes.status, 200);

        const deadline = Date.now() + 2000;
        while (gatedRuns === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(gatedRuns >= 1, "Expected gated loop to recover after transient DB error");
      } finally {
        errController.abort();
      }
    } finally {
      workerController.abort();
      await platform.close();
      resetSendBarrierCacheForTests();
      if (prevDedicatedSecret === undefined) {
        delete process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"];
      } else {
        process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"] = prevDedicatedSecret;
      }
      if (prevBarrier === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      }
    }
  },
);

test(
  "replayed suppressions bridge into contact_suppressions, block dispatchOutboundEmail, and revoke across both ledgers",
  { skip: databaseUrl ? false : "DATABASE_URL not set" },
  async () => {
    resetSendBarrierCacheForTests();
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    const orgId = `org_${randomUUID()}`;
    const barrierId = `sb_${randomUUID()}`;
    let outboundSends = 0;

    const outboundPlugin: ServerPlugin = {
      manifest: {
        name: "test-outbound",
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
        ports.provide("test-outbound", EmailOutboundPort, {
          provider: "resend",
          async send() {
            outboundSends += 1;
            return {
              status: "sent",
              providerMessageId: `msg_${outboundSends}`,
              internetMessageId: null,
              providerThreadId: null,
            };
          },
        });
      },
    };

    const platform = createPlatform(databaseUrl!, [...corePlugins, outboundPlugin]);
    await platform.migrate();
    const workspace = {
      config: { organizationId: orgId },
      platform,
    } as unknown as Workspace;

    process.env["OWNEVERYTHING_SEND_BARRIER"] = `pending_reconciliation:${barrierId}`;
    try {
      const ownerId = `usr_${randomUUID()}`;
      const now = new Date();
      await platform.db.insert(coreSchema.user).values({
        id: ownerId,
        name: "Owner",
        email: `owner-${ownerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await platform.db.insert(coreSchema.memberships).values({
        organizationId: orgId,
        userId: ownerId,
        role: "owner",
      });
      const ownerMember: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: ["email:read", "email:manage"],
      };

      const sender = (await platform.runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "support:default",
          module: "support",
          fromAddress: "support@example.test",
          mailLane: "transactional",
          providerKind: "resend",
          transport: "email.outbound",
        },
        ownerMember,
        randomUUID(),
      )) as { id: string };

      const targetEmail = `blocked-${randomUUID().slice(0, 8)}@recipient.test`;
      const reconcileBody = JSON.stringify({
        organizationId: orgId,
        barrierId,
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: targetEmail.toUpperCase(),
            scope: "marketing_all",
            reason: "hard_bounce",
            sourceEventId: `evt_${randomUUID()}`,
            createdAt: "2026-12-13T00:00:00.000Z",
          },
        ],
      });
      const reconcileRes = await handleSuppressionReconcile(
        signedReconcileRequest(reconcileBody),
        workspace,
        { secret, now: () => nowMs },
      );
      assert.equal(reconcileRes.status, 200);

      const contactRows = await platform.db
        .select()
        .from(coreSchema.contactSuppressions)
        .where(
          and(
            eq(coreSchema.contactSuppressions.organizationId, orgId),
            eq(coreSchema.contactSuppressions.targetNormalized, targetEmail),
          ),
        );
      assert.equal(contactRows.length, 1);
      assert.equal(contactRows[0]?.revokedAt, null);

      const replayedRows = await platform.db
        .select()
        .from(coreSchema.workspaceReplayedSuppressions)
        .where(
          and(
            eq(coreSchema.workspaceReplayedSuppressions.organizationId, orgId),
            eq(
              coreSchema.workspaceReplayedSuppressions.targetNormalized,
              targetEmail,
            ),
          ),
        );
      assert.equal(replayedRows.length, 1);
      assert.equal(replayedRows[0]?.revokedAt, null);

      const blockedOutcome = await withDnsResolver(
        {
          resolveMx: async () => [{ exchange: "mx.recipient.test", priority: 10 }],
          resolveTxt: async () => [],
        },
        () =>
          dispatchOutboundEmail({
            db: platform.db,
            ports: platform.ports,
            organizationId: orgId,
            sourceModule: "support",
            senderId: sender.id,
            senderKey: "support:default",
            respectMarketingSuppression: true,
            credentials: { apiKey: "dummy-key" },
            message: OutboundEmail.parse({
              from: "support@example.test",
              to: targetEmail,
              subject: "Test blocked by replayed suppression",
              text: "Hello",
              inReplyTo: null,
              references: [],
              replyToProviderMessageId: null,
              idempotencyKey: `blocked-${randomUUID()}`,
            }),
          }),
      );
      assert.equal(blockedOutcome.status, "blocked");
      assert.equal(
        blockedOutcome.status === "blocked" ? blockedOutcome.blockReason : null,
        "suppressed",
      );
      assert.equal(outboundSends, 0);

      await platform.runtime.execute(
        "workspace.suppression.revoke",
        { id: contactRows[0]!.id, reason: "Verified deliverable after bounce" },
        ownerMember,
        randomUUID(),
      );

      assert.equal(
        await findActiveSuppression(platform.db, orgId, targetEmail, [
          "marketing_all",
          "outbound",
          "broadcast",
        ]),
        null,
      );

      const [revokedReplayed] = await platform.db
        .select()
        .from(coreSchema.workspaceReplayedSuppressions)
        .where(
          and(
            eq(coreSchema.workspaceReplayedSuppressions.organizationId, orgId),
            eq(coreSchema.workspaceReplayedSuppressions.id, replayedRows[0]!.id),
          ),
        );
      assert.ok(revokedReplayed?.revokedAt);

      const allowedOutcome = await withDnsResolver(
        {
          resolveMx: async () => [{ exchange: "mx.recipient.test", priority: 10 }],
          resolveTxt: async () => [],
        },
        () =>
          dispatchOutboundEmail({
            db: platform.db,
            ports: platform.ports,
            organizationId: orgId,
            sourceModule: "support",
            senderId: sender.id,
            senderKey: "support:default",
            respectMarketingSuppression: true,
            credentials: { apiKey: "dummy-key" },
            message: OutboundEmail.parse({
              from: "support@example.test",
              to: targetEmail,
              subject: "Allowed after revoke",
              text: "Hello again",
              inReplyTo: null,
              references: [],
              replyToProviderMessageId: null,
              idempotencyKey: `allowed-${randomUUID()}`,
            }),
          }),
      );
      assert.equal(allowedOutcome.status, "accepted");
      assert.equal(outboundSends, 1);
    } finally {
      await platform.close();
      resetSendBarrierCacheForTests();
      if (prevBarrier === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      }
    }
  },
);
