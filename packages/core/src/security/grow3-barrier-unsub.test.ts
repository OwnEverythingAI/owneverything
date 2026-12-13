import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import {
  PLUGIN_API_VERSION,
  SuppressionReplayPort,
  type BufferedSuppressionItem,
} from "@owneverything/contracts";
import { ActionError, ActionRegistry, AttributeRegistry } from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PortRegistry } from "../plugins/ports.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { WorkerLoopRegistry, runWorkerLoopsOnce } from "../plugins/workers.ts";
import { setWorkspaceAppEnabled } from "../workspace/apps.ts";
import { workspaceManifest } from "../workspace/manifest.ts";
import { workspacePlugin } from "../workspace/plugin.ts";
import {
  sendBarrierResolutions,
  workspaceReplayedSuppressions,
} from "../workspace/suppression-schema.ts";
import {
  SUPPRESSION_RECONCILE,
  isRecipientSuppressedByReplay,
} from "../workspace/suppressions.ts";
import {
  assertSendBarrierCleared,
  isSendBarrierBlocked,
  parseSendBarrierEnv,
  resetSendBarrierCacheForTests,
} from "./send-barrier.ts";
import {
  parseUnsubscribeSecrets,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from "./unsubscribe-token.ts";

function randomB64UrlKey(): string {
  return randomBytes(32).toString("base64url");
}

test("parseUnsubscribeSecrets parses single and rotated version rings and fails closed on invalid input", () => {
  const k1 = randomB64UrlKey();
  const k2 = randomB64UrlKey();

  const single = parseUnsubscribeSecrets(`v1:${k1}`);
  assert.ok(single);
  assert.equal(single.activeVersion, "v1");
  assert.equal(single.keysByVersion.size, 1);

  const rotated = parseUnsubscribeSecrets(`v2:${k2}, v1:${k1}`);
  assert.ok(rotated);
  assert.equal(rotated.activeVersion, "v2");
  assert.equal(rotated.keysByVersion.size, 2);
  assert.deepEqual(rotated.keysByVersion.get("v1"), Buffer.from(k1, "base64url"));
  assert.deepEqual(rotated.keysByVersion.get("v2"), Buffer.from(k2, "base64url"));

  for (const bad of [
    undefined,
    "",
    "   ",
    `v0:${k1}`,
    `v1:too-short`,
    `v1:${k1},v1:${k2}`,
    `v1:${k1},`,
    k1,
  ]) {
    assert.equal(parseUnsubscribeSecrets(bad), null);
  }
});

test("signUnsubscribeToken and verifyUnsubscribeToken enforce tenant binding and support zero-downtime key rotation", () => {
  const k1 = randomB64UrlKey();
  const k2 = randomB64UrlKey();
  const orgA = `org_${randomUUID()}`;
  const orgB = `org_${randomUUID()}`;

  const tokenV1 = signUnsubscribeToken(
    {
      organizationId: orgA,
      subject: "  Alice+Newsletter@Example.COM ",
      kind: "address",
      scope: "marketing_all",
      campaignId: "camp_1",
      issuedAtSeconds: 1_797_000_000,
    },
    `v1:${k1}`,
  );
  assert.ok(tokenV1.startsWith("v1."));

  // Valid under v1 for orgA
  const okV1 = verifyUnsubscribeToken(tokenV1, {
    expectedOrganizationId: orgA,
    secretEnv: `v1:${k1}`,
  });
  assert.equal(okV1.ok, true);
  if (okV1.ok) {
    assert.equal(okV1.version, "v1");
    assert.equal(okV1.claims.org, orgA);
    assert.equal(okV1.claims.sub, "alice+newsletter@example.com");
    assert.equal(okV1.claims.kind, "address");
    assert.equal(okV1.claims.scope, "marketing_all");
    assert.equal(okV1.claims.cid, "camp_1");
  }

  // Tenant mismatch rejected
  const crossTenant = verifyUnsubscribeToken(tokenV1, {
    expectedOrganizationId: orgB,
    secretEnv: `v1:${k1}`,
  });
  assert.equal(crossTenant.ok, false);
  if (!crossTenant.ok) {
    assert.match(crossTenant.reason, /tenant mismatch/i);
  }

  // Rotate to v2:v1 -> v1 token still verifies, new tokens sign with v2
  const rotatedEnv = `v2:${k2},v1:${k1}`;
  const okAfterRotation = verifyUnsubscribeToken(tokenV1, {
    expectedOrganizationId: orgA,
    secretEnv: rotatedEnv,
  });
  assert.equal(okAfterRotation.ok, true);

  const tokenV2 = signUnsubscribeToken(
    {
      organizationId: orgA,
      subject: "  Example.COM. ",
      kind: "domain",
      scope: "broadcast",
      issuedAtSeconds: 1_797_000_100,
    },
    rotatedEnv,
  );
  assert.ok(tokenV2.startsWith("v2."));
  const okV2 = verifyUnsubscribeToken(tokenV2, {
    expectedOrganizationId: orgA,
    secretEnv: rotatedEnv,
  });
  assert.equal(okV2.ok, true);
  if (okV2.ok) {
    assert.equal(okV2.version, "v2");
    assert.equal(okV2.claims.sub, "example.com");
    assert.equal(okV2.claims.kind, "domain");
  }

  // Removing v1 rejects v1 token
  const retiredV1 = verifyUnsubscribeToken(tokenV1, {
    expectedOrganizationId: orgA,
    secretEnv: `v2:${k2}`,
  });
  assert.equal(retiredV1.ok, false);

  // Tampered signature / payload rejected
  const parts = tokenV2.split(".");
  const tamperedPayload = Buffer.from(
    JSON.stringify({
      v: 1,
      org: orgB,
      sub: "victim@example.com",
      kind: "address",
      scope: "marketing_all",
      iat: 1_797_000_100,
    }),
    "utf8",
  ).toString("base64url");
  assert.equal(
    verifyUnsubscribeToken(`${parts[0]}.${tamperedPayload}.${parts[2]}`, {
      expectedOrganizationId: orgB,
      secretEnv: rotatedEnv,
    }).ok,
    false,
  );

  // Non-canonical trailing base64url bits in signature or payload rejected
  const sigPart = parts[2]!;
  const b64Alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const lastIdx = b64Alphabet.indexOf(sigPart.at(-1)!);
  // 32-byte SHA-256 signature encodes to 43 base64url chars (258 bits -> 2 unused LSBs)
  const nonCanonicalLastChar = b64Alphabet[lastIdx ^ 1]!;
  const nonCanonicalSig = `${sigPart.slice(0, -1)}${nonCanonicalLastChar}`;
  assert.equal(
    Buffer.from(nonCanonicalSig, "base64url").equals(
      Buffer.from(sigPart, "base64url"),
    ),
    true,
  );
  assert.equal(
    verifyUnsubscribeToken(`${parts[0]}.${parts[1]}.${nonCanonicalSig}`, {
      expectedOrganizationId: orgA,
      secretEnv: rotatedEnv,
    }).ok,
    false,
  );
});

test("parseSendBarrierEnv handles clear, unconditional, barrier-scoped, and malformed values fail-closed", () => {
  assert.deepEqual(parseSendBarrierEnv({}), { state: "clear", active: false });
  assert.deepEqual(parseSendBarrierEnv({ OWNEVERYTHING_SEND_BARRIER: "" }), {
    state: "clear",
    active: false,
  });
  assert.deepEqual(parseSendBarrierEnv({ OWNEVERYTHING_SEND_BARRIER: "clear" }), {
    state: "clear",
    active: false,
  });
  assert.deepEqual(
    parseSendBarrierEnv({
      OWNEVERYTHING_SEND_BARRIER: "pending_reconciliation",
    }),
    { state: "active", active: true, barrierId: null },
  );
  assert.deepEqual(
    parseSendBarrierEnv({
      OWNEVERYTHING_SEND_BARRIER: "pending_reconciliation:sb_123",
    }),
    { state: "active", active: true, barrierId: "sb_123" },
  );
  assert.deepEqual(
    parseSendBarrierEnv({
      OWNEVERYTHING_SEND_BARRIER: "pending_reconciliation:",
    }),
    { state: "malformed", active: true, barrierId: null },
  );
  assert.deepEqual(
    parseSendBarrierEnv({ OWNEVERYTHING_SEND_BARRIER: "unknown_value" }),
    { state: "malformed", active: true, barrierId: null },
  );
});

const databaseUrl = process.env["DATABASE_URL"];
const skip = databaseUrl ? false : "DATABASE_URL not set";

let db: Db;
let close: (() => Promise<void>) | undefined;

before(async () => {
  if (!databaseUrl) return;
  ({ db, close } = createDb(databaseUrl));
  await migrateCore(db);
});

after(async () => {
  await close?.();
});

test(
  "OWNEVERYTHING_SEND_BARRIER blocks worker loops and assertSendBarrierCleared across restarts until workspace.suppression.reconcile replays",
  { skip },
  async () => {
    resetSendBarrierCacheForTests();
    const orgId = `org_${randomUUID()}`;
    const barrierId = `sb_${randomUUID()}`;
    const prevBarrierEnv = process.env["OWNEVERYTHING_SEND_BARRIER"];

    const plugins = new PluginRegistry();
    plugins.register(workspaceManifest);
    plugins.register({
      name: "inbox",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
    });
    plugins.register({
      name: "memory",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
    });
    plugins.register({
      name: "suppression-consumer",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      provides: [SuppressionReplayPort.key],
    });

    const actions = new ActionRegistry(plugins);
    const ports = new PortRegistry(plugins);
    const replayedViaPort: BufferedSuppressionItem[] = [];
    ports.provide("suppression-consumer", SuppressionReplayPort, {
      async replaySuppressions(_tx, input) {
        replayedViaPort.push(...input.suppressions);
        return { appliedCount: input.suppressions.length };
      },
    });

    const runtime = new ActionRuntime(db, actions, undefined, ports);
    const workers = new WorkerLoopRegistry(plugins);

    const bus = new InMemoryEventBus();
    workspacePlugin.install({
      actions,
      attributes: new AttributeRegistry(plugins),
      bus,
      configurations: new ConfigurationRegistry(),
      execute: runtime.execute.bind(runtime),
      ports,
      workers,
    });

    let gatedLoopRuns = 0;
    let normalLoopRuns = 0;
    workers.register("inbox", {
      id: "mailbox-sync",
      requiresSendBarrierClear: true,
      async runOnce() {
        gatedLoopRuns += 1;
        return true;
      },
    });
    workers.register("memory", {
      id: "slack-reply",
      async runOnce() {
        normalLoopRuns += 1;
        return true;
      },
    });
    await setWorkspaceAppEnabled(db, orgId, "inbox", true);

    process.env["OWNEVERYTHING_SEND_BARRIER"] = `pending_reconciliation:${barrierId}`;
    try {
      // 1. Barrier active -> blocked across simulated restarts
      assert.equal(await isSendBarrierBlocked(db, orgId), true);
      await assert.rejects(
        () => assertSendBarrierCleared(db, orgId),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "CONFLICT" &&
          /paused pending suppression reconciliation/.test(err.message),
      );

      // Simulate restart before reconciliation: still blocked
      resetSendBarrierCacheForTests();
      assert.equal(await isSendBarrierBlocked(db, orgId), true);

      // Worker loop with requiresSendBarrierClear is skipped while non-gated loop runs
      const blockedRun = await runWorkerLoopsOnce(
        {
          db,
          runtime,
          ports,
          organizationId: orgId,
          signal: new AbortController().signal,
        },
        workers.list(),
      );
      assert.equal(gatedLoopRuns, 0);
      assert.equal(normalLoopRuns, 1);
      const gatedStatus = blockedRun.find((r) => r.plugin === "inbox");
      assert.equal(gatedStatus?.status, "skipped_unconfigured");
      assert.match(gatedStatus?.reason ?? "", /Send barrier active/);

      // Non-service actor cannot call workspace.suppression.reconcile
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.suppression.reconcile",
            { barrierId, suppressions: [] },
            {
              organizationId: orgId,
              actor: { kind: "user", id: "user_1" },
              permissions: [SUPPRESSION_RECONCILE],
            },
            `user-denied-${randomUUID()}`,
          ),
        /Only trusted host services/,
      );

      // 2. Mismatched barrierId is rejected (CONFLICT) and Phase 1 multi-batch
      //    (barrierId omitted or finalize: false) keeps barrier active.
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.suppression.reconcile",
            { barrierId: "sb_wrong_generation", suppressions: [] },
            {
              organizationId: orgId,
              actor: { kind: "service", id: "control-plane:suppression-reconcile" },
              permissions: [SUPPRESSION_RECONCILE],
            },
            `reconcile-wrong-${randomUUID()}`,
          ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "CONFLICT" &&
          /does not match active send barrier/.test(err.message),
      );

      const suppressions: BufferedSuppressionItem[] = [
        {
          channel: "email",
          matchKind: "address",
          targetNormalized: "Bounced@Example.com",
          scope: "marketing_all",
          reason: "hard_bounce",
          sourceEventId: `evt_bounce_${randomUUID()}`,
          createdAt: "2026-12-13T00:00:00.000Z",
        },
        {
          channel: "email",
          matchKind: "address",
          targetNormalized: "unsub@example.com",
          scope: "broadcast",
          reason: "unsubscribe",
          sourceEventId: `evt_unsub_${randomUUID()}`,
          createdAt: "2026-12-13T00:01:00.000Z",
        },
      ];

      // Phase 1 batch (omitted barrierId): replays item 0 without clearing active named barrier
      const phase1Res = await runtime.execute(
        "workspace.suppression.reconcile",
        { suppressions: [suppressions[0]!] },
        {
          organizationId: orgId,
          actor: { kind: "service", id: "control-plane:suppression-reconcile" },
          permissions: [SUPPRESSION_RECONCILE],
        },
        `reconcile-phase1-${randomUUID()}`,
      );
      assert.deepEqual(phase1Res, {
        ok: true,
        barrierCleared: false,
        barrierId: null,
        replayedCount: 1,
        insertedCount: 1,
        portAppliedCount: 1,
      });
      assert.equal(await isSendBarrierBlocked(db, orgId), true);

      // Phase 2 with finalize: false keeps barrier blocked even when barrierId matches
      const nonFinalRes = await runtime.execute(
        "workspace.suppression.reconcile",
        { barrierId, finalize: false, suppressions: [suppressions[1]!] },
        {
          organizationId: orgId,
          actor: { kind: "service", id: "control-plane:suppression-reconcile" },
          permissions: [SUPPRESSION_RECONCILE],
        },
        `reconcile-nonfinal-${randomUUID()}`,
      );
      assert.deepEqual(nonFinalRes, {
        ok: true,
        barrierCleared: false,
        barrierId,
        replayedCount: 1,
        insertedCount: 1,
        portAppliedCount: 1,
      });
      assert.equal(await isSendBarrierBlocked(db, orgId), true);

      // Finalize call clears barrier; already-persisted duplicates do not re-invoke port
      const res = await runtime.execute(
        "workspace.suppression.reconcile",
        { barrierId, finalize: true, suppressions },
        {
          organizationId: orgId,
          actor: { kind: "service", id: "control-plane:suppression-reconcile" },
          permissions: [SUPPRESSION_RECONCILE],
        },
        `reconcile:${barrierId}`,
      );
      assert.deepEqual(res, {
        ok: true,
        barrierCleared: true,
        barrierId,
        replayedCount: 0,
        insertedCount: 0,
        portAppliedCount: 0,
      });

      assert.equal(replayedViaPort.length, 2);
      assert.equal(replayedViaPort[0]?.targetNormalized, "bounced@example.com");

      // Conflicting payload for an existing sourceEventId throws CONFLICT
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.suppression.reconcile",
            {
              barrierId,
              suppressions: [
                {
                  ...suppressions[0]!,
                  targetNormalized: "different@example.com",
                },
              ],
            },
            {
              organizationId: orgId,
              actor: { kind: "service", id: "control-plane:suppression-reconcile" },
              permissions: [SUPPRESSION_RECONCILE],
            },
            `reconcile-conflict-${randomUUID()}`,
          ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "CONFLICT" &&
          /Conflicting suppression payload/.test(err.message),
      );

      // isRecipientSuppressedByReplay checks address/domain, scope, and reason filters
      assert.equal(
        await isRecipientSuppressedByReplay(db, orgId, "Bounced@Example.com", ["marketing_all"]),
        true,
      );
      assert.equal(
        await isRecipientSuppressedByReplay(db, orgId, "bounced@example.com", ["outbound"]),
        false,
      );
      // Transactional reply policy: marketing_all unsubscribe does NOT block,
      // while hard_bounce / complaint / outbound always block.
      assert.equal(
        await isRecipientSuppressedByReplay(db, orgId, "unsub@example.com", {
          scopes: ["outbound"],
          reasons: ["hard_bounce", "complaint"],
          matchMode: "any",
        }),
        false,
      );
      assert.equal(
        await isRecipientSuppressedByReplay(db, orgId, "bounced@example.com", {
          scopes: ["outbound"],
          reasons: ["hard_bounce", "complaint"],
          matchMode: "any",
        }),
        true,
      );

      const ledgerRows = await db
        .select()
        .from(workspaceReplayedSuppressions)
        .where(eq(workspaceReplayedSuppressions.organizationId, orgId));
      assert.equal(ledgerRows.length, 2);

      const resolutionRows = await db
        .select()
        .from(sendBarrierResolutions)
        .where(eq(sendBarrierResolutions.organizationId, orgId));
      assert.equal(resolutionRows.length, 1);
      assert.equal(resolutionRows[0]?.barrierId, barrierId);
      assert.equal(resolutionRows[0]?.replayedCount, 0);

      // Unblocked immediately in memory
      assert.equal(await isSendBarrierBlocked(db, orgId), false);
      await assertSendBarrierCleared(db, orgId);

      // Simulate restart with same barrierId env -> DB resolution keeps it unblocked
      resetSendBarrierCacheForTests();
      assert.equal(await isSendBarrierBlocked(db, orgId), false);
      await assertSendBarrierCleared(db, orgId);

      // Worker loop now runs
      const unblockedRun = await runWorkerLoopsOnce(
        {
          db,
          runtime,
          ports,
          organizationId: orgId,
          signal: new AbortController().signal,
        },
        workers.list(),
      );
      assert.equal(gatedLoopRuns, 1);
      assert.equal(
        unblockedRun.find((r) => r.plugin === "inbox")?.status,
        "ran",
      );

      // Malformed barrier env fails closed and rejects reconcile with CONFLICT
      process.env["OWNEVERYTHING_SEND_BARRIER"] = "malformed_state";
      assert.equal(await isSendBarrierBlocked(db, orgId), true);
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.suppression.reconcile",
            { suppressions: [] },
            {
              organizationId: orgId,
              actor: { kind: "service", id: "control-plane:suppression-reconcile" },
              permissions: [SUPPRESSION_RECONCILE],
            },
            `reconcile-malformed-${randomUUID()}`,
          ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "CONFLICT" &&
          /malformed/i.test(err.message),
      );

      // A subsequent rollback/resume with a NEW barrierId blocks again
      const nextBarrierId = `sb_${randomUUID()}`;
      process.env["OWNEVERYTHING_SEND_BARRIER"] =
        `pending_reconciliation:${nextBarrierId}`;
      assert.equal(await isSendBarrierBlocked(db, orgId), true);

      // Replaying the same sourceEventId under the new barrier is idempotent on
      // workspace_replayed_suppressions and does not re-invoke SuppressionReplayPort.
      const replayRes = await runtime.execute(
        "workspace.suppression.reconcile",
        { barrierId: nextBarrierId, suppressions: [suppressions[0]!] },
        {
          organizationId: orgId,
          actor: { kind: "service", id: "control-plane:suppression-reconcile" },
          permissions: [SUPPRESSION_RECONCILE],
        },
        `reconcile:${nextBarrierId}`,
      );
      assert.deepEqual(replayRes, {
        ok: true,
        barrierCleared: true,
        barrierId: nextBarrierId,
        replayedCount: 0,
        insertedCount: 0,
        portAppliedCount: 0,
      });
      assert.equal(replayedViaPort.length, 2);
      const ledgerAfterReplay = await db
        .select()
        .from(workspaceReplayedSuppressions)
        .where(eq(workspaceReplayedSuppressions.organizationId, orgId));
      assert.equal(ledgerAfterReplay.length, 2);
      assert.equal(await isSendBarrierBlocked(db, orgId), false);

      // runWorkerLoopsOnce catches transient DB failures on isSendBarrierBlocked
      // without running the gated loop or aborting subsequent loops.
      const thirdBarrierId = `sb_${randomUUID()}`;
      process.env["OWNEVERYTHING_SEND_BARRIER"] =
        `pending_reconciliation:${thirdBarrierId}`;
      const client = (
        db as unknown as {
          $client: {
            unsafe: (
              ...args: unknown[]
            ) => Promise<unknown> & { values?: () => Promise<unknown> };
          };
        }
      ).$client;
      const origUnsafe = client.unsafe.bind(client);
      let failedBarrierOnce = false;
      client.unsafe = ((...args: unknown[]) => {
        const sqlText = String(args[0] ?? "");
        if (!failedBarrierOnce && sqlText.includes("send_barrier_resolutions")) {
          failedBarrierOnce = true;
          client.unsafe = origUnsafe;
          return {
            values: () => Promise.reject(new Error("Simulated DB timeout")),
            then: (
              _onFulfilled?: ((value: unknown) => unknown) | null,
              onRejected?: ((reason: unknown) => unknown) | null,
            ) =>
              Promise.reject(new Error("Simulated DB timeout")).then(
                undefined,
                onRejected,
              ),
          } as unknown as ReturnType<typeof origUnsafe>;
        }
        return origUnsafe(...args);
      }) as typeof client.unsafe;
      const runsBeforeError = gatedLoopRuns;
      const normalBeforeError = normalLoopRuns;
      try {
        const errRun = await runWorkerLoopsOnce(
          {
            db,
            runtime,
            ports,
            organizationId: orgId,
            signal: new AbortController().signal,
          },
          workers.list(),
        );
        assert.equal(failedBarrierOnce, true);
        assert.equal(gatedLoopRuns, runsBeforeError);
        assert.equal(normalLoopRuns, normalBeforeError + 1);
        const gatedErr = errRun.find((r) => r.plugin === "inbox");
        assert.equal(gatedErr?.status, "error");
        assert.match(gatedErr?.reason ?? "", /Failed query:.*send_barrier_resolutions/);
        assert.equal(errRun.find((r) => r.plugin === "memory")?.status, "ran");
      } finally {
        client.unsafe = origUnsafe;
      }
    } finally {
      resetSendBarrierCacheForTests();
      if (prevBarrierEnv === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrierEnv;
      }
    }
  },
);
