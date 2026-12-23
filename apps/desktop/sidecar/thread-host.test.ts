import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http, { type Server } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import { PolicyError } from "./policy.ts";
import {
  ProcessLedger,
  buildChildLedgerEnv,
  generateChildLedgerMarker,
  parsePsOutputLine,
} from "./process-ledger.ts";
import { FakeDriver } from "./providers/fake-driver.ts";
import { SessionPool } from "./providers/session-pool.ts";
import type { ProviderDriver } from "./providers/types.ts";

function withReferenceRepoSupport(driver: ProviderDriver): ProviderDriver {
  return {
    capabilities: {
      ...driver.capabilities,
      supportsReferenceRepos: true,
    },
    probe: driver.probe.bind(driver),
    startOrResumeSession: driver.startOrResumeSession.bind(driver),
  };
}
import { ThreadStore } from "./store/thread-store.ts";
import {
  SidecarRpcError,
  ThreadHost,
  assertSafePathSegment,
  clampExecutionPolicy,
  computeAgentReceiptLookupHashes,
  computePersonalReceiptKey,
  computeReceiptLookupHashes,
  sanitizeNotificationText,
} from "./thread-host.ts";
import type {
  StreamDeltaPayload,
  ThreadEvent,
  ThreadNotificationEvent,
} from "./types.ts";
import { WorkspaceConnectionRegistry } from "./workspace-connection.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ThreadHost state machine & FakeDriver", () => {
  it("validates capabilityProfile/environmentKind matrix and fails closed on unsupported driver profile", async () => {
    const appDataDir = makeTempDir("oe-th-matrix-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const restrictedDriver = new FakeDriver({
      id: "restricted",
      supportedProfiles: ["code-execution"],
    });
    const grantedDir = makeTempDir("oe-th-granted-");
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver(), restrictedDriver],
      grantedFolders: [grantedDir],
    });

    try {
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "local",
            capabilityProfile: "business",
            environmentKind: "granted-folder",
            environmentConfig: { cwd: grantedDir },
          }),
        /Invalid capabilityProfile/,
      );

      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "local",
            providerId: "restricted",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "UNSUPPORTED_PROFILE",
      );

      const { thread } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "restricted",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: grantedDir },
        confirmEscalation: true,
      });
      assert.equal(thread.executionPolicy.capabilityProfile, "code-execution");
      assert.equal(thread.environmentKind, "granted-folder");
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("batches streaming deltas, tracks activeTurnsCount, and supports follow-up queue edit/reorder/cancel/auto-dispatch", async () => {
    const appDataDir = makeTempDir("oe-th-queue-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    const deltas: StreamDeltaPayload[] = [];
    const events: ThreadEvent[] = [];
    const activeCounts: number[] = [];

    const host = new ThreadHost({
      store,
      appDataDir,
      streamFlushMs: 160,
      drivers: [withReferenceRepoSupport(new FakeDriver({ chunkDelayMs: 60 }))],
      hooks: {
        onStreamDelta: (d) => deltas.push(d),
        onThreadEvent: (e) => events.push(e),
        onActiveTurnsChanged: (c) => activeCounts.push(c),
      },
    });

    try {
      const { thread } = await host.createThread({
        title: "Queue Test",
        workspaceConnectionId: "local",
      });

      const first = await host.sendTurn({
        threadId: thread.id,
        text: "[chunks:One |Two |Three][delay:70]",
      });
      assert.equal(first.queued, false);
      assert.ok(first.turnId);
      assert.equal(host.activeTurnsCount, 1);

      // Enqueue while running via both sendTurn and enqueueFollowUp
      const q1 = await host.sendTurn({
        threadId: thread.id,
        text: "[chunks:FollowUp1][delay:10]",
      });
      assert.equal(q1.queued, true);
      assert.ok(q1.queuedInputId);

      const q2 = await host.enqueueFollowUp({
        threadId: thread.id,
        text: "[chunks:FollowUp2][delay:10]",
      });
      const q3 = await host.enqueueFollowUp({
        threadId: thread.id,
        text: "[chunks:CancelMe][delay:10]",
      });

      await host.editQueuedInput({
        threadId: thread.id,
        inputId: q2.queuedInput!.id,
        text: "[chunks:FollowUp2Edited][delay:10]",
      });
      await host.reorderQueuedInput({
        threadId: thread.id,
        orderedIds: [q2.queuedInput!.id, q1.queuedInputId!, q3.queuedInput!.id],
      });
      await host.cancelQueuedInput({
        threadId: thread.id,
        inputId: q3.queuedInput!.id,
      });

      // Wait until first turn AND the two remaining queued follow-ups all complete
      await waitUntil(
        () =>
          events.filter((e) => e.kind === "turn_completed").length === 3 &&
          host.activeTurnsCount === 0,
        8_000,
      );

      const snapshot = await host.getThreadSnapshot(thread.id);
      assert.equal(snapshot.turns.length, 3);
      assert.equal(snapshot.queuedInputs.length, 0);
      assert.ok(deltas.length > 0);
      assert.ok(activeCounts.includes(1));
      assert.equal(activeCounts[activeCounts.length - 1], 0);

      // Reordered q2 ran before q1
      const userMessages = snapshot.messages.filter((m) => m.role === "user");
      assert.equal(userMessages.length, 3);
      assert.equal(userMessages[1]!.content.text, "[chunks:FollowUp2Edited][delay:10]");
      assert.equal(userMessages[2]!.content.text, "[chunks:FollowUp1][delay:10]");

      // Subscription resync & draft/read/archive
      await host.setDraft({ threadId: thread.id, draftText: "unsent draft" });
      await host.markRead({ threadId: thread.id, lastReadSeq: snapshot.lastSeq });
      const sub = await host.subscribe({ threadId: thread.id, afterSeq: 2 });
      assert.equal(sub.gapDetected, false);
      assert.ok(sub.events.every((e) => e.seq > 2));
      assert.equal(sub.snapshot.viewState.draftText, "unsent draft");
      assert.equal(sub.snapshot.thread.unreadCount, 0);

      const archived = await host.archiveThread(thread.id, true);
      assert.ok(archived.thread.archivedAt);
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("handles provider_permission pause/resume, rate limit errors, and cooperative interrupt", async () => {
    const appDataDir = makeTempDir("oe-th-inter-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      streamFlushMs: 150,
      drivers: [new FakeDriver({ chunkDelayMs: 40 })],
      hooks: {
        onThreadEvent: (e) => events.push(e),
      },
    });

    try {
      const { thread } = await host.createThread({
        workspaceConnectionId: "local",
      });

      // 1. Permission pause -> resolve -> complete
      await host.sendTurn({
        threadId: thread.id,
        text: "[script:permission]",
      });
      await waitUntil(() =>
        events.some((e) => e.kind === "interaction_requested"),
      );
      const midSnap = await host.getThreadSnapshot(thread.id);
      assert.equal(midSnap.thread.status, "waiting_interaction");
      const pending = midSnap.interactions.find((i) => i.status === "pending")!;
      await host.resolveInteraction({
        threadId: thread.id,
        interactionId: pending.id,
        decision: "approve",
        note: "looks good",
      });
      await waitUntil(() =>
        events.some((e) => e.kind === "turn_completed"),
      );
      const afterApprove = await host.getThreadSnapshot(thread.id);
      const assistantMsgs = afterApprove.messages.filter(
        (m) => m.role === "assistant",
      );
      assert.ok(assistantMsgs[0]!.content.text?.includes("Permission granted"));

      // 2. Rate limited
      const resetIso = "2026-12-18T07:00:00.000Z";
      await host.sendTurn({
        threadId: thread.id,
        text: `[rate_limit:${resetIso}]`,
      });
      await waitUntil(() => events.some((e) => e.kind === "turn_failed"));
      const afterRateLimit = await host.getThreadSnapshot(thread.id);
      const failedTurn = afterRateLimit.turns[1]!;
      assert.equal(failedTurn.status, "failed");
      assert.equal(failedTurn.errorCode, "RATE_LIMITED");
      assert.equal(failedTurn.rateLimitResetAt, resetIso);

      // 3. Cooperative interrupt
      await host.sendTurn({
        threadId: thread.id,
        text: "[chunks:A|B|C|D|E|F][delay:120]",
      });
      await waitUntil(() =>
        events.filter((e) => e.kind === "turn_started").length === 3,
      );
      const intRes = await host.interrupt(thread.id);
      assert.equal(intRes.interrupted, true);
      assert.equal(host.activeTurnsCount, 0);
      const afterInt = await host.getThreadSnapshot(thread.id);
      assert.equal(afterInt.turns[2]!.status, "interrupted");
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("reconcileOnBoot recovers mid-mutation & prompt crashes without duplicating side effects", async () => {
    const appDataDir = makeTempDir("oe-th-crash-");
    const dbPath = path.join(appDataDir, "threads.db");
    let upstreamCalls = 0;

    // Session 1: abrupt crash during permission prompt AND mid-mutation
    const store1 = await ThreadStore.open({ dbPath });
    const fake1 = new FakeDriver({
      chunkDelayMs: 10,
      toolInvoker: async (ctx) => {
        // Persist write-ahead intent -> confirmed -> dispatched before abrupt crash
        const exec = await store1.logToolIntent({
          id: ctx.toolCallId,
          threadId: ctx.threadId,
          turnId: ctx.turnId,
          workspaceConnectionId: "local",
          canonicalAction: ctx.canonicalAction,
          viaTool: ctx.toolName,
          riskTier: "external_effect",
          retryKey: ctx.retryKey,
          inputSummary: ctx.input,
        });
        await store1.updateToolExecution({ id: exec.id, status: "confirmed" });
        await store1.updateToolExecution({ id: exec.id, status: "dispatched" });
        upstreamCalls += 1;
        return { status: "succeeded", output: "sent" };
      },
    });
    const host1 = new ThreadHost({
      store: store1,
      appDataDir,
      drivers: [fake1],
    });

    let permThreadId = "";
    let mutThreadId = "";
    let unconfirmedThreadId = "";

    try {
      const t1 = await host1.createThread({ workspaceConnectionId: "local" });
      permThreadId = t1.thread.id;
      await host1.sendTurn({
        threadId: permThreadId,
        text: "[script:permission]",
      });
      await waitUntil(async () => {
        const s = await host1.getThreadSnapshot(permThreadId);
        return s.thread.status === "waiting_interaction";
      });

      const t2 = await host1.createThread({ workspaceConnectionId: "local" });
      mutThreadId = t2.thread.id;
      await host1.sendTurn({
        threadId: mutThreadId,
        text: "[script:abrupt_crash_mid_mutation]",
      });
      await waitUntil(() => upstreamCalls === 1);

      // Also seed a third thread with intent_logged and confirmed (crashed before dispatch)
      const t3 = await host1.createThread({ workspaceConnectionId: "local" });
      unconfirmedThreadId = t3.thread.id;
      const accepted = await store1.acceptTurn({
        threadId: unconfirmedThreadId,
        turnId: "turn-unconf",
        userMessageId: "msg-unconf",
        text: "Create invoice",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store1.logToolIntent({
        id: "exec-intent",
        threadId: unconfirmedThreadId,
        turnId: accepted.turn.id,
        workspaceConnectionId: "local",
        canonicalAction: "crm.contact.create",
        viaTool: "crm_contact_create",
        riskTier: "external_effect",
        retryKey: "rk-intent",
        inputSummary: {},
        status: "intent_logged",
      });
      await store1.logToolIntent({
        id: "exec-confirmed",
        threadId: unconfirmedThreadId,
        turnId: accepted.turn.id,
        workspaceConnectionId: "local",
        canonicalAction: "crm.contact.create",
        viaTool: "crm_contact_create",
        riskTier: "external_effect",
        retryKey: "rk-confirmed",
        inputSummary: {},
        status: "confirmed",
      });
    } finally {
      await host1.close();
      await store1.close();
    }

    // Boot 2: offline / no audit match -> dispatched becomes unknown_outcome, zero retries
    const store2 = await ThreadStore.open({ dbPath });
    const host2 = new ThreadHost({
      store: store2,
      appDataDir,
      drivers: [new FakeDriver({ chunkDelayMs: 5 })],
    });

    try {
      const reconciled = await host2.reconcileOnBoot();
      assert.equal(reconciled.reconciledTurnIds.length, 3);
      assert.equal(reconciled.expiredInteractionIds.length, 1);
      assert.equal(upstreamCalls, 1, "Must NEVER auto-retry dispatched writes on boot");

      const permSnap = await host2.getThreadSnapshot(permThreadId);
      assert.equal(permSnap.turns[0]!.status, "interrupted");
      assert.equal(permSnap.interactions[0]!.status, "expired");

      const mutSnap = await host2.getThreadSnapshot(mutThreadId);
      assert.equal(mutSnap.turns[0]!.status, "unknown_outcome");
      assert.equal(mutSnap.toolExecutions[0]!.status, "unknown_outcome");

      const unconfSnap = await host2.getThreadSnapshot(unconfirmedThreadId);
      assert.equal(unconfSnap.turns[0]!.status, "unknown_outcome");
      assert.equal(
        unconfSnap.toolExecutions.find((e) => e.id === "exec-intent")!.status,
        "denied",
      );
      assert.equal(
        unconfSnap.toolExecutions.find((e) => e.id === "exec-confirmed")!.status,
        "unknown_outcome",
      );

      // Next turn on interrupted prompt thread resumes cleanly
      const resumed = await host2.sendTurn({
        threadId: permThreadId,
        text: "[chunks:Resumed cleanly]",
      });
      assert.equal(resumed.queued, false);
      await waitUntil(async () => {
        const s = await host2.getThreadSnapshot(permThreadId);
        return s.turns[1]?.status === "completed";
      });
    } finally {
      await host2.close();
      await store2.close();
    }

    // Verify receipt key derivation helper matches packages/mcp/src/server.ts
    const key = computePersonalReceiptKey("user-1", "tok-1", "rk-1");
    assert.ok(key.startsWith("mcp:user:"));
    const hashes = computeReceiptLookupHashes("user-1", "tok-1", "rk-1");
    assert.ok(hashes.receiptId.startsWith("r:"));
    assert.equal(hashes.retryKeyHash.length, 12);
  });
});

describe("ProcessLedger & boot orphan reaper", () => {
  it("parses macOS/Unix ps output lines accurately", () => {
    const parsed = parsePsOutputLine(
      "Thu Dec 17 23:17:16 2026     71023 /usr/local/bin/node",
    );
    assert.ok(parsed);
    assert.equal(parsed.pgid, 71023);
    assert.equal(parsed.comm, "/usr/local/bin/node");
    assert.ok(Number.isFinite(parsed.lstartMs));
  });

  it("reaps matching live orphan processes and NEVER kills mismatched reused OS PIDs", async () => {
    const appDataDir = makeTempDir("oe-ledger-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const ledger = new ProcessLedger(store);

    // Spawn a real detached orphan child and an unrelated "reused PID" child
    const orphanChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      detached: true,
      stdio: "ignore",
    });
    const unrelatedChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      detached: true,
      stdio: "ignore",
    });

    try {
      const orphanPid = orphanChild.pid!;
      const unrelatedPid = unrelatedChild.pid!;
      const nowMs = Date.now();

      await ledger.registerChildProcess({
        pid: orphanPid,
        pgid: orphanPid,
        startedAtMs: nowMs,
        kind: "script",
        commandName: path.basename(process.execPath),
        threadId: null,
      });

      // Register unrelatedChild PID with a very old startedAtMs to simulate OS PID reuse
      await ledger.registerChildProcess({
        pid: unrelatedPid,
        pgid: unrelatedPid,
        startedAtMs: nowMs - 3_600_000,
        kind: "script",
        commandName: path.basename(process.execPath),
        threadId: null,
      });

      const result = await ledger.reapOrphanedChildren({ graceMs: 300 });
      assert.equal(result.reaped.length, 1);
      assert.equal(result.reaped[0]!.pid, orphanPid);
      assert.equal(result.skippedReused.length, 1);
      assert.equal(result.skippedReused[0]!.pid, unrelatedPid);

      // Verify orphan died and unrelatedChild is STILL alive
      await waitUntil(() => {
        try {
          process.kill(orphanPid, 0);
          return false;
        } catch {
          return true;
        }
      }, 2_000);
      assert.doesNotThrow(() => process.kill(unrelatedPid, 0));

      const stillRunning = await store.listRunningChildProcesses();
      assert.equal(stillRunning.length, 0);
    } finally {
      try {
        orphanChild.kill("SIGKILL");
      } catch {}
      try {
        unrelatedChild.kill("SIGKILL");
      } catch {}
      await store.close();
    }
  });

  it("refuses to reap process when commandName basename mismatches even if lstart and pgid match", async () => {
    const appDataDir = makeTempDir("oe-ledger-cmd-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const ledger = new ProcessLedger(store);
    const nowMs = Date.now();
    const kills: Array<{ target: number; signal: unknown }> = [];

    try {
      await ledger.registerChildProcess({
        pid: 42424,
        pgid: 42424,
        startedAtMs: nowMs,
        kind: "codex",
        commandName: "/usr/local/bin/codex",
        threadId: null,
      });

      const res = await ledger.reapOrphanedChildren({
        inspectProcess: async () => ({
          lstartMs: nowMs,
          pgid: 42424,
          comm: "/System/Library/Frameworks/SomeOtherApp",
        }),
        killProcess: (target, signal) => {
          kills.push({ target, signal });
        },
      });
      assert.equal(res.reaped.length, 0);
      assert.equal(res.skippedReused.length, 1);
      assert.equal(kills.length, 0);
    } finally {
      await store.close();
    }
  });

  it("verifies unique OE_LEDGER_MARKER in process env and rejects empty commandName", async () => {
    const appDataDir = makeTempDir("oe-ledger-marker-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const ledger = new ProcessLedger(store);
    const marker = generateChildLedgerMarker();
    const wrongMarkerChild = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, OE_LEDGER_MARKER: "different-marker" },
      },
    );
    const matchingChild = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, ...buildChildLedgerEnv(marker) },
      },
    );

    try {
      await assert.rejects(
        () =>
          ledger.registerChildProcess({
            pid: 12345,
            pgid: 12345,
            startedAtMs: Date.now(),
            kind: "script",
            commandName: "   ",
            threadId: null,
          }),
        /requires a non-empty commandName/,
      );

      const nowMs = Date.now();
      await ledger.registerChildProcess({
        pid: wrongMarkerChild.pid!,
        pgid: wrongMarkerChild.pid!,
        startedAtMs: nowMs,
        kind: "script",
        commandName: path.basename(process.execPath),
        marker,
        threadId: null,
      });
      await ledger.registerChildProcess({
        pid: matchingChild.pid!,
        pgid: matchingChild.pid!,
        startedAtMs: nowMs,
        kind: "script",
        commandName: path.basename(process.execPath),
        marker,
        threadId: null,
      });

      const res = await ledger.reapOrphanedChildren({ graceMs: 300 });
      assert.equal(res.reaped.length, 1);
      assert.equal(res.reaped[0]!.pid, matchingChild.pid!);
      assert.equal(res.skippedReused.length, 1);
      assert.equal(res.skippedReused[0]!.pid, wrongMarkerChild.pid!);
      assert.doesNotThrow(() => process.kill(wrongMarkerChild.pid!, 0));
    } finally {
      try {
        wrongMarkerChild.kill("SIGKILL");
      } catch {}
      try {
        matchingChild.kill("SIGKILL");
      } catch {}
      await store.close();
    }
  });

  it("fails safe when marker env is unreadable and never signals pgid <= 1", async () => {
    const appDataDir = makeTempDir("oe-ledger-strict-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const ledger = new ProcessLedger(store);
    const nowMs = Date.now();
    const kills: Array<{ target: number; signal: unknown }> = [];

    try {
      await ledger.registerChildProcess({
        pid: 43434,
        pgid: 43434,
        startedAtMs: nowMs,
        kind: "codex",
        commandName: "codex",
        marker: "oe-proc-required-marker",
        threadId: null,
      });
      await ledger.registerChildProcess({
        pid: 45454,
        pgid: 1,
        startedAtMs: nowMs,
        kind: "codex",
        commandName: "codex",
        threadId: null,
      });

      const res = await ledger.reapOrphanedChildren({
        inspectProcess: async (pid) => ({
          lstartMs: nowMs,
          pgid: pid === 45454 ? 1 : 43434,
          comm: "/usr/local/bin/codex",
          commandLine: null,
        }),
        killProcess: (target, signal) => {
          if (signal === 0) {
            throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          }
          kills.push({ target, signal });
        },
      });

      // pid 43434 has a marker but commandLine was unreadable -> skipped safely
      assert.ok(res.skippedReused.some((r) => r.pid === 43434));
      // pid 45454 has pgid 1 -> only direct pid 45454 may be signaled, never -1 or 0
      assert.ok(res.reaped.some((r) => r.pid === 45454));
      assert.ok(kills.every((k) => k.target !== -1 && k.target !== 0));
      assert.ok(kills.some((k) => k.target === 45454 && k.signal === "SIGTERM"));
    } finally {
      await store.close();
    }
  });
});

describe("ThreadHost security & lifecycle hardening", () => {
  it("enforces path-segment safety, ExecutionPolicy clamps, PRINCIPAL_MISMATCH across all ops, and folder grant eviction", async () => {
    const appDataDir = makeTempDir("oe-th-hard-");
    const dbPath = path.join(appDataDir, "threads.db");
    const folderA = makeTempDir("oe-folder-a-");
    const folderB = makeTempDir("oe-folder-b-");
    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });
    const startedParams: Array<{
      cwd: string;
      capabilityProfile: string;
      remoteSessionId?: string | null;
    }> = [];
    const baseDriver = new FakeDriver({ chunkDelayMs: 80 });
    const origStart = baseDriver.startOrResumeSession.bind(baseDriver);
    baseDriver.startOrResumeSession = async (p, emit) => {
      startedParams.push({
        cwd: p.cwd,
        capabilityProfile: p.capabilityProfile,
        ...(p.remoteSessionId !== undefined
          ? { remoteSessionId: p.remoteSessionId }
          : {}),
      });
      return origStart(p, emit);
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [baseDriver],
      connectionRegistry: registry,
      grantedFolders: [folderA, folderB],
      clampCallerPolicy: true,
    });

    try {
      assert.throws(
        () => assertSafePathSegment("../bad"),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_PATH_SEGMENT",
      );
      await assert.rejects(
        () =>
          host.createThread({
            id: "../../escape",
            workspaceConnectionId: "ws-sec",
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_PATH_SEGMENT",
      );

      // WebView ExecutionPolicy clamp
      const clamped = clampExecutionPolicy({
        capabilityProfile: "business",
        workspaceAuthority: {
          read: "deny",
          internal_write: "confirm",
          external_effect: "allow",
          destructive: "allow",
          admin: "allow",
        },
      });
      assert.equal(clamped.workspaceAuthority.read, "allow");
      assert.equal(clamped.workspaceAuthority.internal_write, "confirm");
      assert.equal(clamped.workspaceAuthority.external_effect, "confirm");
      assert.equal(clamped.workspaceAuthority.destructive, "confirm");
      assert.equal(clamped.workspaceAuthority.admin, "confirm");

      // Connect Alice via registry mock/stored connection
      await store.upsertConnection({
        id: "ws-sec",
        kind: "paired",
        name: "Sec WS",
        baseUrl: "https://ws.example.com",
        installationId: "inst-sec",
        memberId: "alice",
        memberRole: "owner",
        generation: 1,
        status: "connected",
        updatedAt: new Date().toISOString(),
      });
      await registry.hydrateFromStore();

      const created = await host.createThread({
        title: "Alice Thread",
        workspaceConnectionId: "ws-sec",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "confirm",
            external_effect: "allow",
            destructive: "allow",
            admin: "allow",
          },
        },
      });
      assert.equal(created.thread.executionPolicy.workspaceAuthority.internal_write, "confirm");
      assert.equal(created.thread.executionPolicy.workspaceAuthority.external_effect, "confirm");

      // Create an unguarded folder thread & run turn; verify folder revocation evicts session
      const folderThread = await host.createThread({
        title: "Folder Thread",
        workspaceConnectionId: "ws-sec",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: folderA },
        confirmEscalation: true,
      });
      // Swap connection directly in store to simulate Alice connected while testing folder eviction
      const folderHost = new ThreadHost({
        store,
        appDataDir,
        drivers: [baseDriver],
        grantedFolders: [folderA, folderB],
        clampCallerPolicy: true,
      });
      await folderHost.sendTurn({
        threadId: folderThread.thread.id,
        text: "[chunks:ok][delay:5]",
      });
      await waitUntil(async () => {
        const snap = await folderHost.getThreadSnapshot(folderThread.thread.id);
        return snap.turns[0]?.status === "completed";
      });
      // Revoke folderA -> running next turn must fail closed and not reuse old session
      folderHost.setGrantedFolders([folderB]);
      await assert.rejects(
        () =>
          folderHost.sendTurn({
            threadId: folderThread.thread.id,
            text: "after revoke",
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "WORKING_DIR_NOT_GRANTED",
      );
      await folderHost.close();

      // Swap principal in store from alice -> bob and create a host reading the swapped connection
      await store.upsertConnection({
        id: "ws-sec",
        kind: "paired",
        name: "Sec WS",
        baseUrl: "https://ws.example.com",
        installationId: "inst-sec",
        memberId: "bob",
        memberRole: "owner",
        generation: 2,
        status: "connected",
        updatedAt: new Date().toISOString(),
      });
      const bobRegistry = new WorkspaceConnectionRegistry({ store });
      await bobRegistry.hydrateFromStore();
      const bobHost = new ThreadHost({
        store,
        appDataDir,
        drivers: [baseDriver],
        connectionRegistry: bobRegistry,
        clampCallerPolicy: true,
      });

      const bobThreads = await bobHost.listThreads({ workspaceConnectionId: "ws-sec" });
      assert.equal(
        bobThreads.some((t) => t.id === created.thread.id),
        false,
        "listThreads must filter out threads bound to another principal",
      );

      const ops: Array<() => Promise<unknown>> = [
        () => bobHost.getThreadSnapshot(created.thread.id),
        () => bobHost.subscribe({ threadId: created.thread.id }),
        () => bobHost.sendTurn({ threadId: created.thread.id, text: "hi" }),
        () => bobHost.interrupt(created.thread.id),
        () => bobHost.archiveThread(created.thread.id, true),
        () => bobHost.setDraft({ threadId: created.thread.id, draftText: "x" }),
        () => bobHost.markRead({ threadId: created.thread.id, lastReadSeq: 1 }),
        () => bobHost.enqueueFollowUp({ threadId: created.thread.id, text: "q" }),
        () => bobHost.editQueuedInput({ threadId: created.thread.id, inputId: "qi-1", text: "y" }),
        () => bobHost.reorderQueuedInput({ threadId: created.thread.id, orderedIds: [] }),
        () => bobHost.cancelQueuedInput({ threadId: created.thread.id, inputId: "qi-1" }),
        () =>
          bobHost.resolveInteraction({
            threadId: created.thread.id,
            interactionId: "int-1",
            decision: "approve",
          }),
      ];
      for (const op of ops) {
        await assert.rejects(
          op,
          (err: unknown) =>
            err instanceof SidecarRpcError && err.code === "PRINCIPAL_MISMATCH",
        );
      }
      await bobHost.close();

      // Verify prompt sendTurn returns BEFORE SessionPool slot acquisition and interrupt cancels waiter
      const pool = new SessionPool({ maxConcurrentTurns: 1, idleEvictionMs: 60_000 });
      const poolHost = new ThreadHost({
        store,
        appDataDir,
        drivers: [new FakeDriver({ chunkDelayMs: 120 })],
        sessionPool: pool,
      });
      try {
        const pt1 = (await poolHost.createThread({ workspaceConnectionId: "ws-other" })).thread;
        const pt2 = (await poolHost.createThread({ workspaceConnectionId: "ws-other" })).thread;
        await poolHost.sendTurn({ threadId: pt1.id, text: "[chunks:A|B|C|D][delay:120]" });
        const startMs = Date.now();
        const res2 = await poolHost.sendTurn({ threadId: pt2.id, text: "[chunks:X]" });
        const elapsed = Date.now() - startMs;
        assert.equal(res2.queued, false);
        assert.ok(elapsed < 100, `Expected sendTurn to return before slot wait, took ${elapsed}ms`);
        await poolHost.interrupt(pt2.id);
        await poolHost.interrupt(pt1.id);
      } finally {
        await poolHost.close();
        await pool.close();
      }
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("falls back cleanly when durable resume fails and does not flag succeeded tool calls on boot reconciliation", async () => {
    const appDataDir = makeTempDir("oe-th-resume-fb-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const capturedPrompts: string[] = [];
    const baseDriver = new FakeDriver({ chunkDelayMs: 80 });
    const origStart = baseDriver.startOrResumeSession.bind(baseDriver);
    let rejectResume = true;
    baseDriver.startOrResumeSession = async (p, emit) => {
      if (p.remoteSessionId && rejectResume) {
        throw new Error("Isolated CODEX_HOME no longer exists");
      }
      const handle = await origStart(p, emit);
      const origSend = handle.sendTurn.bind(handle);
      handle.sendTurn = async (input) => {
        capturedPrompts.push(input.prompt);
        return origSend(input);
      };
      return handle;
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [baseDriver],
    });

    try {
      const { thread } = await host.createThread({
        title: "Durable Resume Fallback",
        workspaceConnectionId: "local",
      });

      // Turn 1 establishes a remoteSessionId and succeeds a tool call
      await host.sendTurn({
        threadId: thread.id,
        text: "[chunks:First answer]",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(thread.id);
        return s.turns[0]?.status === "completed";
      });

      // Close host1 to drop in-memory session and simulate restart; next turn attempts durable resume
      await host.close();

      const host2 = new ThreadHost({
        store,
        appDataDir,
        drivers: [baseDriver],
      });
      await host2.sendTurn({
        threadId: thread.id,
        text: "[chunks:Second answer]",
      });
      await waitUntil(async () => {
        const s = await host2.getThreadSnapshot(thread.id);
        return s.turns.length === 2 && s.turns[1]?.status === "completed";
      });

      assert.equal(capturedPrompts.length, 2);
      assert.ok(capturedPrompts[1]!.includes("[Resumed conversation context]"));
      assert.ok(capturedPrompts[1]!.includes("First answer"));

      // Verify already-succeeded tool execution on an interrupted turn does NOT mark turn unknown_outcome
      const accepted = await store.acceptTurn({
        threadId: thread.id,
        turnId: "turn-succ-crash",
        userMessageId: "msg-succ-crash",
        text: "crash after tool succeeded",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store.logToolIntent({
        id: "exec-already-ok",
        threadId: thread.id,
        turnId: accepted.turn.id,
        workspaceConnectionId: "local",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "internal_write",
        retryKey: "rk-already-ok",
        inputSummary: {},
        status: "succeeded",
      });
      await host2.reconcileOnBoot();
      const afterBoot = await host2.getThreadSnapshot(thread.id);
      const tBoot = afterBoot.turns.find((t) => t.id === "turn-succ-crash")!;
      assert.equal(tBoot.status, "interrupted");
      await host2.close();
    } finally {
      await store.close();
    }
  });

  it("retries with remoteSessionId=null and fallbackHistorySummary on RESUME_FAILED after close/eviction", async () => {
    const appDataDir = makeTempDir("oe-th-resume-failed-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const startCalls: Array<{
      remoteSessionId?: string | null;
      fallbackHistorySummary?: string | null;
    }> = [];
    const baseDriver = new FakeDriver({ chunkDelayMs: 80 });
    const origStart = baseDriver.startOrResumeSession.bind(baseDriver);
    const capturedPrompts: string[] = [];
    baseDriver.startOrResumeSession = async (p, emit) => {
      startCalls.push({
        ...(p.remoteSessionId !== undefined
          ? { remoteSessionId: p.remoteSessionId }
          : {}),
        ...(p.fallbackHistorySummary !== undefined
          ? { fallbackHistorySummary: p.fallbackHistorySummary }
          : {}),
      });
      if (p.remoteSessionId) {
        const err = new Error("Session not found on provider") as Error & {
          code: string;
        };
        err.code = "RESUME_FAILED";
        throw err;
      }
      const handle = await origStart(p, emit);
      const origSend = handle.sendTurn.bind(handle);
      handle.sendTurn = async (input) => {
        capturedPrompts.push(input.prompt);
        return origSend(input);
      };
      return handle;
    };

    const host1 = new ThreadHost({
      store,
      appDataDir,
      drivers: [baseDriver],
    });

    try {
      const { thread } = await host1.createThread({
        title: "Structured RESUME_FAILED fallback",
        workspaceConnectionId: "local",
      });

      await host1.sendTurn({
        threadId: thread.id,
        text: "Turn 1 user token alpha-99 [chunks:Turn 1 assistant reply beta-42]",
      });
      await waitUntil(async () => {
        const s = await host1.getThreadSnapshot(thread.id);
        return s.turns[0]?.status === "completed";
      });
      const beforeClose = await host1.getThreadSnapshot(thread.id);
      const originalSessionId = beforeClose.providerSessions[0]!.id;

      // Simulate restart / session eviction
      await host1.close();

      const host2 = new ThreadHost({
        store,
        appDataDir,
        drivers: [baseDriver],
      });
      await host2.sendTurn({
        threadId: thread.id,
        text: "[chunks:Turn 2 completed]",
      });
      await waitUntil(async () => {
        const s = await host2.getThreadSnapshot(thread.id);
        return s.turns.length === 2 && s.turns[1]?.status === "completed";
      });

      // Turn 3 on the same fallback session must NOT prepend the resumed context summary again
      await host2.sendTurn({
        threadId: thread.id,
        text: "[chunks:Turn 3 completed]",
      });
      await waitUntil(async () => {
        const s = await host2.getThreadSnapshot(thread.id);
        return s.turns.length === 3 && s.turns[2]?.status === "completed";
      });

      assert.equal(startCalls.length, 3);
      assert.ok(startCalls[1]!.remoteSessionId);
      assert.equal(startCalls[2]!.remoteSessionId, null);
      assert.ok(startCalls[2]!.fallbackHistorySummary);
      assert.ok(startCalls[2]!.fallbackHistorySummary!.includes("alpha-99"));
      assert.ok(startCalls[2]!.fallbackHistorySummary!.includes("beta-42"));

      assert.equal(capturedPrompts.length, 3);
      assert.ok(capturedPrompts[1]!.includes("[Resumed conversation context]"));
      assert.ok(!capturedPrompts[2]!.includes("[Resumed conversation context]"));
      assert.equal(capturedPrompts[2], "[chunks:Turn 3 completed]");

      const afterResumeFallback = await host2.getThreadSnapshot(thread.id);
      const retiredSession = afterResumeFallback.providerSessions.find(
        (ps) => ps.id === originalSessionId,
      );
      assert.equal(retiredSession?.status, "closed");
      assert.equal(retiredSession?.remoteSessionId, null);
      await host2.close();
    } finally {
      await store.close();
    }
  });

  it("refuses durable resume when provider_session capability_profile is legacy null or mismatched on restart", async () => {
    const appDataDir = makeTempDir("oe-th-cap-resume-");
    const grantDir = makeTempDir("oe-th-cap-grant-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const resumeAttempts: Array<string | null | undefined> = [];

    const baseDriver = new FakeDriver({ chunkDelayMs: 80 });
    const origStart = baseDriver.startOrResumeSession.bind(baseDriver);
    baseDriver.startOrResumeSession = async (p, emit) => {
      resumeAttempts.push(p.remoteSessionId);
      return origStart(p, emit);
    };

    try {
      // 1. Legacy provider_session with capability_profile=null must NOT be resumed
      const host1 = new ThreadHost({
        store,
        appDataDir,
        drivers: [baseDriver],
        grantedFolders: [grantDir],
      });
      const { thread: legacyThread } = await host1.createThread({
        title: "Legacy Null Profile Thread",
        workspaceConnectionId: "local",
      });
      await store.upsertProviderSession({
        id: "ps-legacy-null",
        threadId: legacyThread.id,
        providerId: "fake",
        providerVersion: "1.0.0",
        remoteSessionId: "legacy-remote-should-not-resume",
        model: null,
        effort: null,
        configGeneration: 1,
        capabilityProfile: null,
        environmentKind: "workspace-only",
        cwd: path.join(appDataDir, "scratch", legacyThread.id),
        status: "closed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      await host1.sendTurn({
        threadId: legacyThread.id,
        text: "[chunks:Fresh after legacy]",
      });
      await waitUntil(async () => {
        const s = await host1.getThreadSnapshot(legacyThread.id);
        return s.turns[0]?.status === "completed";
      });
      assert.equal(resumeAttempts[0], null);
      await host1.close();

      // 2. Per-turn code-execution -> restart -> folder-read must NOT reuse code-execution remoteSessionId
      const host2 = new ThreadHost({
        store,
        appDataDir,
        drivers: [baseDriver],
        grantedFolders: [grantDir],
      });
      const { thread: profileThread } = await host2.createThread({
        title: "Profile Switch Thread",
        workspaceConnectionId: "local",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: grantDir },
        confirmEscalation: true,
        executionPolicy: {
          capabilityProfile: "folder-read",
          workspaceAuthority: {
            read: "allow",
            internal_write: "confirm",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      // Attempting direct capability escalation via sendTurn MUST fail fail-closed
      await assert.rejects(
        () =>
          host2.sendTurn({
            threadId: profileThread.id,
            text: "[chunks:Blocked escalation]",
            executionPolicy: {
              capabilityProfile: "code-execution",
              workspaceAuthority: {
                read: "allow",
                internal_write: "allow",
                external_effect: "confirm",
                destructive: "confirm",
                admin: "confirm",
              },
            },
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );

      // Explicit updateEnvironment is required to escalate to code-execution
      await host2.updateEnvironment({
        threadId: profileThread.id,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        confirmEscalation: true,
      });
      await host2.sendTurn({
        threadId: profileThread.id,
        text: "[chunks:Code exec turn]",
      });
      await waitUntil(async () => {
        const s = await host2.getThreadSnapshot(profileThread.id);
        return s.turns[0]?.status === "completed";
      });
      const afterCodeTurn = await host2.getThreadSnapshot(profileThread.id);
      assert.equal(
        afterCodeTurn.providerSessions[0]?.capabilityProfile,
        "code-execution",
      );
      await host2.close();

      // Restart and de-escalate via updateEnvironment to folder-read -> must NOT pass code-execution remoteSessionId
      const host3 = new ThreadHost({
        store,
        appDataDir,
        drivers: [baseDriver],
        grantedFolders: [grantDir],
      });
      await host3.updateEnvironment({
        threadId: profileThread.id,
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
      });
      await host3.sendTurn({
        threadId: profileThread.id,
        text: "[chunks:Folder read turn]",
      });
      await waitUntil(async () => {
        const s = await host3.getThreadSnapshot(profileThread.id);
        return s.turns.length === 2 && s.turns[1]?.status === "completed";
      });
      assert.equal(resumeAttempts[resumeAttempts.length - 1], null);
      await host3.close();
    } finally {
      await store.close();
    }
  });
});

describe("ThreadHost Phase 2 Gateway, Connection, and SessionPool integration", () => {
  it("enforces principal isolation, desktop_confirmation resolution, SessionPool eviction/resume, and boot receipt verification", async () => {
    const appDataDir = makeTempDir("oe-th-p2-");
    const dbPath = path.join(appDataDir, "threads.db");
    const sockets = new Set<Socket>();
    let activeToken = "oe_user_alice";
    let activeMemberId = "alice";
    const tokenId = "tok-alice";
    const upstreamToolCalls: Array<{ name: string; retryKey?: unknown }> = [];

    const mockServer: Server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      const bodyText = Buffer.concat(chunks).toString("utf8");
      if (req.headers.authorization !== `Bearer ${activeToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        const body = JSON.parse(bodyText) as { action: string };
        if (body.action === "workspace.member.list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: [{ id: activeMemberId, name: activeMemberId, role: "owner" }],
            }),
          );
          return;
        }
        if (body.action === "workspace.audit.list") {
          const hashes = computeReceiptLookupHashes("alice", tokenId, "rk-boot-1");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                rows: [
                  {
                    kind: "action",
                    id: hashes.receiptId,
                    action: "ext.slack.post",
                    at: "2026-12-18T00:00:00.000Z",
                    outcome: "ok",
                    retryKeyHash: hashes.retryKeyHash,
                    records: [],
                  },
                ],
                next: null,
              },
            }),
          );
          return;
        }
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        const rpc = JSON.parse(bodyText) as {
          id: unknown;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "ext_slack_post",
                    description: "Post to Slack",
                    inputSchema: { type: "object" },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "ext.slack.post",
                        riskTier: "external_effect",
                        mutation: true,
                        destructive: false,
                        external: true,
                      },
                    },
                  },
                ],
                _meta: { "owneverything/catalogVersion": "v1" },
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/call") {
          upstreamToolCalls.push({
            name: rpc.params?.name ?? "",
            retryKey: rpc.params?.arguments?.["retryKey"],
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ posted: true }) }],
                structuredContent: { posted: true },
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    mockServer.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const serverAddr = mockServer.address() as { port: number };
    const wsBaseUrl = `http://127.0.0.1:${serverAddr.port}`;

    const store = await ThreadStore.open({ dbPath });
    const events: ThreadEvent[] = [];
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });
    await gateway.start();

    const pool = new SessionPool({
      maxConcurrentTurns: 2,
      maxWarmProcesses: 4,
      idleEvictionMs: 60_000,
      onEvict: (ev) => {
        gateway.revokeSession(ev.sessionId);
      },
    });

    const seenGatewayTokens: string[] = [];
    const seenRemoteIds: Array<string | null> = [];
    const fakeDriver = new FakeDriver({
      chunkDelayMs: 10,
      toolInvoker: async (ctx) => {
        assert.ok(ctx.gatewayUrl && ctx.gatewayToken);
        seenGatewayTokens.push(ctx.gatewayToken);
        const resp = await fetch(ctx.gatewayUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ctx.gatewayToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ctx.toolCallId,
            method: "tools/call",
            params: {
              name: "ext_slack_post",
              arguments: { retryKey: ctx.retryKey, input: { text: "hello" } },
            },
          }),
        });
        const json = (await resp.json()) as { result: { isError?: boolean } };
        return {
          status: json.result.isError ? "denied" : "succeeded",
          riskTier: "external_effect",
          output: json.result.isError ? "denied" : "posted",
        };
      },
    });
    const origStart = fakeDriver.startOrResumeSession.bind(fakeDriver);
    fakeDriver.startOrResumeSession = async (params, emit) => {
      seenRemoteIds.push(params.remoteSessionId ?? null);
      if (params.gatewayToken) seenGatewayTokens.push(params.gatewayToken);
      return origStart(params, emit);
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [fakeDriver],
      connectionRegistry: registry,
      gateway,
      sessionPool: pool,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      // 1. Fail closed when workspace connection is missing
      const unconn = await host.createThread({ workspaceConnectionId: "missing-ws" });
      await assert.rejects(
        () => host.sendTurn({ threadId: unconn.thread.id, text: "Hello" }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "UNAUTHENTICATED",
      );

      // 2. Connect Alice & run turn with desktop_confirmation via SemanticMcpGateway
      await registry.connectPaired({
        id: "ws-p2",
        name: "Phase 2 WS",
        baseUrl: wsBaseUrl,
        token: activeToken,
        installationId: "org-p2",
        memberId: "alice",
        tokenId,
      });

      const { thread } = await host.createThread({ workspaceConnectionId: "ws-p2" });
      await host.sendTurn({
        threadId: thread.id,
        text: "[tool:ext.slack.post]",
      });

      await waitUntil(() =>
        events.some(
          (e) =>
            e.kind === "interaction_requested" &&
            e.payload["kind"] === "desktop_confirmation",
        ),
      );
      const midSnap = await host.getThreadSnapshot(thread.id);
      const dcInter = midSnap.interactions.find(
        (i) => i.kind === "desktop_confirmation" && i.status === "pending",
      )!;
      assert.equal(upstreamToolCalls.length, 0);

      await host.resolveInteraction({
        threadId: thread.id,
        interactionId: dcInter.id,
        decision: "approve",
      });

      await waitUntil(() =>
        events.some((e) => e.kind === "turn_completed"),
      );
      assert.equal(upstreamToolCalls.length, 1);

      const snapAfter1 = await host.getThreadSnapshot(thread.id);
      const firstSessionId = snapAfter1.providerSessions[0]!.id;
      const firstRemoteId = snapAfter1.providerSessions[0]!.remoteSessionId;
      assert.ok(firstRemoteId);

      // 3. Evict pooled session -> gateway token revoked, next turn resumes with remoteSessionId & new token
      await pool.evictSession(firstSessionId, "idle");
      const oldGwToken = seenGatewayTokens[0]!;
      const revokedProbe = await fetch(`${gateway.baseUrl}/mcp/${firstSessionId}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${oldGwToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }),
      });
      assert.equal(revokedProbe.status, 401);

      await host.sendTurn({
        threadId: thread.id,
        text: "[chunks:Resumed]",
      });
      await waitUntil(() =>
        events.filter((e) => e.kind === "turn_completed").length === 2,
      );
      assert.equal(seenRemoteIds[1], firstRemoteId);

      // 4. Swap workspace token to Bob -> fails closed with PRINCIPAL_MISMATCH on Alice's thread
      activeToken = "oe_user_bob";
      activeMemberId = "bob";
      await registry.connectPaired({
        id: "ws-p2",
        name: "Phase 2 WS",
        baseUrl: wsBaseUrl,
        token: activeToken,
        installationId: "org-p2",
        memberId: "bob",
        tokenId: "tok-bob",
      });
      await assert.rejects(
        () => host.sendTurn({ threadId: thread.id, text: "Sneak into Alice thread" }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "PRINCIPAL_MISMATCH",
      );

      // 5. Boot reconciliation uses connectionRegistry.reconcileToolReceipt when verifyDispatchedTool omitted
      activeToken = "oe_user_alice";
      activeMemberId = "alice";
      await registry.connectPaired({
        id: "ws-p2",
        name: "Phase 2 WS",
        baseUrl: wsBaseUrl,
        token: activeToken,
        installationId: "org-p2",
        memberId: "alice",
        tokenId,
      });
      const recThread = await host.createThread({ workspaceConnectionId: "ws-p2" });
      await store.acceptTurn({
        threadId: recThread.thread.id,
        turnId: "turn-boot-rec",
        userMessageId: "msg-boot-rec",
        text: "Dispatched before crash",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store.logToolIntent({
        id: "exec-boot-1",
        threadId: recThread.thread.id,
        turnId: "turn-boot-rec",
        workspaceConnectionId: "ws-p2",
        canonicalAction: "crm.contact.create",
        viaTool: "crm_contact_create",
        riskTier: "external_effect",
        retryKey: "rk-boot-1",
        inputSummary: {},
        status: "dispatched",
      });
      await host.reconcileOnBoot();
      const recSnap = await host.getThreadSnapshot(recThread.thread.id);
      assert.equal(recSnap.toolExecutions[0]!.status, "succeeded");
      assert.equal(recSnap.turns[0]!.status, "interrupted");
    } finally {
      await host.close();
      await pool.close();
      await gateway.close();
      await store.close();
      for (const s of sockets) s.destroy();
      sockets.clear();
      mockServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });
});

describe("Sidecar NDJSON thread.* RPC integration", () => {
  it("emits protocolVersion:1 ready, initializes ThreadStore/ThreadHost/Gateway, streams deltas, and shuts down cleanly", async () => {
    const appDataDir = makeTempDir("oe-sidecar-ndjson-");
    const sockets = new Set<Socket>();
    const mockWsServer: Server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      const bodyText = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/actions") {
        const body = JSON.parse(bodyText) as { action: string };
        if (body.action === "workspace.member.list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: [{ id: "user-ndjson-1", name: "NDJSON Owner", role: "owner" }],
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    mockWsServer.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => mockWsServer.listen(0, "127.0.0.1", resolve));
    const wsPort = (mockWsServer.address() as { port: number }).port;

    const indexPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      env: {
        ...process.env,
        OWNEVERYTHING_ENABLE_FAKE_DRIVER: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));
      const ready = messages.find((m) => m["type"] === "ready")!;
      assert.equal(ready["protocolVersion"], 1);
      assert.ok(Array.isArray(ready["capabilities"]));
      const caps = ready["capabilities"] as string[];
      assert.ok(caps.includes("threads"));
      assert.ok(caps.includes("semantic-gateway"));
      assert.ok(caps.includes("codex"));
      assert.ok(caps.includes("agy"));

      const initResp = await sendRpc("i1", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir,
        workspaces: [
          {
            id: "ws-ndjson",
            name: "NDJSON Workspace",
            baseUrl: `http://127.0.0.1:${wsPort}`,
            token: "oe_user_ndjson_1",
          },
        ],
      });
      assert.equal(initResp["ok"], true);
      assert.ok(
        typeof (initResp["result"] as { gatewayPort?: unknown }).gatewayPort ===
          "number",
      );

      const provResp = await sendRpc("p1", "provider.list", {});
      assert.equal(provResp["ok"], true);
      const listedProviders = (
        provResp["result"] as { providers: Array<{ id: string }> }
      ).providers;
      assert.equal(listedProviders.length, 6);
      assert.deepEqual(
        listedProviders.map((p) => p.id).sort(),
        ["agy", "byok", "claude", "codex", "fake", "gemini"],
      );

      const probeResp = await sendRpc("pr1", "provider.probe", {
        providerId: "fake",
      });
      assert.equal(probeResp["ok"], true);
      assert.equal(
        (
          probeResp["result"] as {
            probes: Record<string, { available: boolean }>;
          }
        ).probes["fake"]?.available,
        true,
      );

      const connRefreshResp = await sendRpc("cr1", "connection.refresh", {
        connectionId: "ws-ndjson",
      });
      assert.equal(connRefreshResp["ok"], true);
      assert.equal(
        (
          connRefreshResp["result"] as {
            connections: Array<{ id: string; status: string }>;
          }
        ).connections[0]?.status,
        "connected",
      );

      // Fail closed on unconnected workspace
      const badThreadResp = await sendRpc("c-bad", "thread.create", {
        title: "Unconnected Thread",
        workspaceConnectionId: "local",
      });
      assert.equal(badThreadResp["ok"], true);
      const badThreadId = (
        badThreadResp["result"] as { thread: { id: string } }
      ).thread.id;
      const badTurnResp = await sendRpc("t-bad", "thread.sendTurn", {
        threadId: badThreadId,
        text: "Should fail closed",
      });
      assert.equal(badTurnResp["ok"], false);

      const createResp = await sendRpc("c1", "thread.create", {
        title: "NDJSON Thread",
        workspaceConnectionId: "ws-ndjson",
        providerId: "fake",
      });
      assert.equal(createResp["ok"], true);
      const threadId = (
        createResp["result"] as { thread: { id: string } }
      ).thread.id;

      const subResp = await sendRpc("sub1", "thread.subscribe", { threadId });
      assert.equal(subResp["ok"], true);
      const coldSub = subResp["result"] as {
        subscriptionId: string;
        epoch: number;
        snapshot: { lastSeq: number; hasMoreMessages: boolean };
        events: unknown[];
        hasMoreEvents: boolean;
      };
      assert.equal(coldSub.events.length, 0);
      assert.equal(coldSub.hasMoreEvents, false);
      assert.equal(typeof coldSub.epoch, "number");

      const wsSubResp = await sendRpc("wsub1", "workspace.subscribe", {
        workspaceConnectionId: "ws-ndjson",
      });
      assert.equal(wsSubResp["ok"], true);
      assert.equal(
        (wsSubResp["result"] as { threads: Array<{ id: string }> }).threads.some(
          (t) => t.id === threadId,
        ),
        true,
      );

      const turnResp = await sendRpc("t1", "thread.sendTurn", {
        threadId,
        text: "[chunks:Hi |there][delay:20]",
      });
      assert.equal(turnResp["ok"], true);
      assert.equal((turnResp["result"] as { queued: boolean }).queued, false);

      await waitUntil(() =>
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "thread_event" &&
            (m["payload"] as { kind?: string })?.kind === "turn_completed",
        ),
      );

      assert.ok(
        messages.some(
          (m) => m["type"] === "event" && m["event"] === "stream_delta",
        ),
      );
      assert.ok(
        messages.some(
          (m) => m["type"] === "event" && m["event"] === "active_turns",
        ),
      );
      assert.ok(
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "workspace_thread_updated" &&
            (m["payload"] as { thread?: { id?: string } })?.thread?.id === threadId,
        ),
      );

      // Test thread.getEvents, thread.getMessages, thread.getMessageBlob, thread.enqueueFollowUp when idle, and workspace.unsubscribe
      const evPageResp = await sendRpc("ev1", "thread.getEvents", {
        threadId,
        afterSeq: 0,
        limit: 50,
      });
      assert.equal(evPageResp["ok"], true);
      assert.ok(
        (evPageResp["result"] as { events: unknown[] }).events.length >= 2,
      );

      const idleFollowUp = await sendRpc("fu-idle", "thread.enqueueFollowUp", {
        threadId,
        text: "[chunks:Idle follow-up][delay:10]",
      });
      assert.equal(idleFollowUp["ok"], true);
      assert.equal((idleFollowUp["result"] as { queued: boolean }).queued, false);
      assert.ok((idleFollowUp["result"] as { turnId: string | null }).turnId);

      await waitUntil(
        () =>
          messages.filter(
            (m) =>
              m["type"] === "event" &&
              m["event"] === "thread_event" &&
              (m["payload"] as { kind?: string })?.kind === "turn_completed",
          ).length === 2,
      );

      const msgPageResp = await sendRpc("gm1", "thread.getMessages", {
        threadId,
        beforeSeq: 999999,
        limit: 2,
      });
      assert.equal(msgPageResp["ok"], true);
      const gmResult = msgPageResp["result"] as {
        messages: Array<{ id: string }>;
        hasMore: boolean;
      };
      assert.equal(gmResult.messages.length, 2);
      assert.equal(gmResult.hasMore, true);

      const blobResp = await sendRpc("gb1", "thread.getMessageBlob", {
        threadId,
        messageId: gmResult.messages[0]!.id,
      });
      assert.equal(blobResp["ok"], true);
      assert.ok(
        typeof (blobResp["result"] as { text: string }).text === "string",
      );

      const wsUnsubResp = await sendRpc("wunsub1", "workspace.unsubscribe", {
        workspaceConnectionId: "ws-ndjson",
      });
      assert.equal(wsUnsubResp["ok"], true);

      const wakeResp = await sendRpc("w1", "system_wake", {});
      assert.equal(wakeResp["ok"], true);

      const closePromise = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) {
          resolve(child.exitCode);
        } else {
          child.once("close", resolve);
        }
      });
      const shutResp = await sendRpc("s1", "shutdown", {});
      assert.equal(shutResp["ok"], true);
      const exitCode = await closePromise;
      assert.equal(exitCode, 0);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
      for (const s of sockets) s.destroy();
      sockets.clear();
      mockWsServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockWsServer.close(() => resolve()));
    }
  });
});

describe("Phase 3 ThreadHost features (viewState, FTS search, attachments, approvals, turn RESUME_FAILED & rate limits)", () => {
  it("persists setViewState, rejects resolveInteraction on workspace_approval_link, preserves approval links across boot, and syncs resolution", async () => {
    const appDataDir = makeTempDir("oe-th-p3-appr-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver({ chunkDelayMs: 5 })],
      hooks: { onThreadEvent: (ev) => events.push(ev) },
    });

    try {
      const { thread } = await host.createThread({
        title: "Approval & ViewState Thread",
        workspaceConnectionId: "local",
      });

      const vs = await host.setViewState({
        threadId: thread.id,
        draftText: "Draft message",
        lastReadSeq: 2,
        scrollOffset: -42,
        contextRailOpen: true,
      });
      assert.equal(vs.viewState.draftText, "Draft message");
      assert.equal(vs.viewState.lastReadSeq, 2);
      assert.equal(vs.viewState.scrollOffset, 0);
      assert.equal(vs.viewState.contextRailOpen, true);

      const { interaction } = await host.attachWorkspaceApprovalLink({
        threadId: thread.id,
        sourceTurnId: "turn-src-1",
        workspaceConnectionId: "local",
        workspaceName: "Local Mode",
        approvalId: "appr-link-1",
        canonicalAction: "crm.deal.delete",
        viaTool: "actions_run_destructive",
        riskTier: "destructive",
        inputSummary: { id: "deal-9" },
      });
      assert.equal(interaction.kind, "workspace_approval_link");
      assert.equal(interaction.payload["workspaceId"], "local");

      // ThreadHost.resolveInteraction MUST unconditionally reject workspace_approval_link
      await assert.rejects(
        () =>
          host.resolveInteraction({
            threadId: thread.id,
            interactionId: interaction.id,
            decision: "approve",
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "FORBIDDEN",
      );

      // reconcileOnBoot MUST NOT expire pending workspace_approval_link
      await store.acceptTurn({
        threadId: thread.id,
        turnId: "turn-stranded-appr",
        userMessageId: "msg-stranded-appr",
        text: "stranded",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      const boot = await host.reconcileOnBoot();
      assert.ok(!boot.expiredInteractionIds.includes(interaction.id));
      const snapAfterBoot = await host.getThreadSnapshot(thread.id);
      assert.equal(
        snapAfterBoot.interactions.find((i) => i.id === interaction.id)?.status,
        "pending",
      );

      // Trusted human syncResolvedWorkspaceApproval resolves the link & emits interaction_resolved
      const synced = await host.syncResolvedWorkspaceApproval({
        workspaceId: "local",
        approvalId: "appr-link-1",
        decision: "approve",
        note: "Approved in Cockpit",
      });
      assert.deepEqual(synced.resolvedIds, [interaction.id]);
      const snapAfterSync = await host.getThreadSnapshot(thread.id);
      assert.equal(
        snapAfterSync.interactions.find((i) => i.id === interaction.id)?.status,
        "resolved",
      );
      assert.ok(
        events.some(
          (e) =>
            e.kind === "interaction_resolved" &&
            e.payload["interactionId"] === interaction.id,
        ),
      );
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("recovers from turn-level RESUME_FAILED (thrown and async turn_failed) before output and forwards rate_limit_updated", async () => {
    const appDataDir = makeTempDir("oe-th-p3-resume-turn-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const events: ThreadEvent[] = [];
    const startCalls: Array<{
      remoteSessionId?: string | null;
      fallbackHistorySummary?: string | null;
    }> = [];
    let attemptIndex = 0;

    const mockClaudeDriver: ProviderDriver = {
      capabilities: {
        id: "claude",
        displayName: "Claude Code",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      async probe() {
        return { available: true, version: "2.1.341", binaryPath: "/bin/claude" };
      },
      async startOrResumeSession(p, emit) {
        startCalls.push({
          ...(p.remoteSessionId !== undefined
            ? { remoteSessionId: p.remoteSessionId }
            : {}),
          ...(p.fallbackHistorySummary !== undefined
            ? { fallbackHistorySummary: p.fallbackHistorySummary }
            : {}),
        });
        const myCall = ++attemptIndex;
        const remoteId = p.remoteSessionId ?? `claude-rem-${myCall}`;
        return {
          sessionId: p.sessionId,
          remoteSessionId: remoteId,
          providerVersion: "2.1.341",
          async sendTurn(input) {
            emit({ type: "turn_started", turnId: input.turnId });
            if (p.remoteSessionId) {
              // Simulate ClaudeCodeDriver discovering stale remoteSessionId during sendTurn()
              setTimeout(() => {
                emit({
                  type: "turn_failed",
                  turnId: input.turnId,
                  errorCode: "RESUME_FAILED",
                  errorMessage: "No conversation found with session ID",
                });
              }, 10);
              return { accepted: true };
            }
            emit({
              type: "rate_limit_updated",
              turnId: input.turnId,
              providerId: "claude",
              status: "allowed_warning",
              rateLimitResetAt: "2026-12-18T12:00:00.000Z",
              utilization: 0.91,
              limitLabel: "five_hour",
            });
            emit({
              type: "assistant_delta",
              turnId: input.turnId,
              delta: `Reply to: ${input.prompt}`,
            });
            emit({ type: "turn_completed", turnId: input.turnId });
            return { accepted: true };
          },
          async interrupt() {},
          async resolveInteraction() {},
          async close() {},
        };
      },
    };

    const host1 = new ThreadHost({
      store,
      appDataDir,
      drivers: [mockClaudeDriver],
      defaultProviderId: "claude",
      hooks: { onThreadEvent: (ev) => events.push(ev) },
    });

    try {
      const { thread } = await host1.createThread({
        title: "Claude Resume Recovery",
        workspaceConnectionId: "local",
        providerId: "claude",
      });
      await host1.sendTurn({
        threadId: thread.id,
        text: "Remember secret-omega-1",
      });
      await waitUntil(async () => {
        const s = await host1.getThreadSnapshot(thread.id);
        return s.turns[0]?.status === "completed";
      });
      await host1.close();

      // Restart host2: Turn 2 attempts resume -> gets async turn_failed RESUME_FAILED -> falls back to fresh session cleanly
      const host2 = new ThreadHost({
        store,
        appDataDir,
        drivers: [mockClaudeDriver],
        defaultProviderId: "claude",
        hooks: { onThreadEvent: (ev) => events.push(ev) },
      });
      await host2.sendTurn({
        threadId: thread.id,
        text: "Continue Turn 2",
      });
      await waitUntil(async () => {
        const s = await host2.getThreadSnapshot(thread.id);
        return s.turns.length === 2 && s.turns[1]?.status === "completed";
      });

      assert.equal(startCalls.length, 3);
      assert.ok(startCalls[1]!.remoteSessionId);
      assert.equal(startCalls[2]!.remoteSessionId, null);
      assert.ok(startCalls[2]!.fallbackHistorySummary?.includes("secret-omega-1"));
      assert.ok(
        events.some(
          (e) =>
            e.kind === "rate_limit_updated" &&
            e.payload["providerId"] === "claude" &&
            e.payload["limitLabel"] === "five_hour",
        ),
      );
      await host2.close();
    } finally {
      await store.close();
    }
  });

  it("enforces attachment bounds/containment/MIME and preserves queued/active attachments across archiveThread", async () => {
    const appDataDir = makeTempDir("oe-th-p3-att-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver({ chunkDelayMs: 5 })],
    });

    try {
      const { thread } = await host.createThread({
        title: "Attachments Thread",
        workspaceConnectionId: "local",
      });

      // Pre-decode base64 cap -> ATTACHMENT_TOO_LARGE
      const hugeB64 = "A".repeat(7_200_004);
      await assert.rejects(
        () =>
          host.saveAttachment({
            threadId: thread.id,
            name: "huge.txt",
            mimeType: "text/plain",
            dataBase64: hugeB64,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "ATTACHMENT_TOO_LARGE",
      );

      // Disallowed MIME -> INVALID_ATTACHMENT
      await assert.rejects(
        () =>
          host.saveAttachment({
            threadId: thread.id,
            name: "run.sh",
            mimeType: "application/x-sh",
            dataBase64: Buffer.from("echo hi").toString("base64"),
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ATTACHMENT",
      );

      // Save two valid attachments with directory-traversal filename (sanitized)
      const saved1 = await host.saveAttachment({
        threadId: thread.id,
        name: "../../etc/notes.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("hello attachment 1").toString("base64"),
      });
      const saved2 = await host.saveAttachment({
        threadId: thread.id,
        name: "unused.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("unused attachment").toString("base64"),
      });
      assert.equal(saved1.attachment.name, "notes.txt");
      assert.ok(fs.existsSync(saved1.attachment.path!));
      assert.ok(fs.existsSync(saved2.attachment.path!));

      // Forged outside path on sendTurn must be rejected
      const outsideFile = path.join(appDataDir, "secret.txt");
      fs.writeFileSync(outsideFile, "secret");
      await assert.rejects(
        () =>
          host.sendTurn({
            threadId: thread.id,
            text: "steal file",
            attachments: [
              {
                id: "att-forged",
                name: "secret.txt",
                mimeType: "text/plain",
                path: outsideFile,
              },
            ],
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ATTACHMENT",
      );

      // Start a paused turn + enqueue a queued follow-up referencing saved1, then archive -> saved1 stays, saved2 deleted
      await host.sendTurn({
        threadId: thread.id,
        text: "[script:permission]",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(thread.id);
        return s.interactions.some((i) => i.status === "pending");
      });
      await host.enqueueFollowUp({
        threadId: thread.id,
        text: "follow up with attachment",
        attachments: [saved1.attachment],
      });

      await host.archiveThread(thread.id, true);
      assert.ok(fs.existsSync(saved1.attachment.path!));
      assert.ok(!fs.existsSync(saved2.attachment.path!));

      // Delete works for remaining unreferenced file once turn settles
      const snapPerm = await host.getThreadSnapshot(thread.id);
      await host.resolveInteraction({
        threadId: thread.id,
        interactionId: snapPerm.interactions[0]!.id,
        decision: "approve",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(thread.id);
        return s.turns.length === 2 && s.turns[1]?.status === "completed";
      });
      await waitUntil(() => !fs.existsSync(saved1.attachment.path!));
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("enforces revoked-connection isolation, thread existence on attachment RPCs, pre-queue validation, stranded archived cleanup, and full dead-session retirement", async () => {
    const appDataDir = makeTempDir("oe-th-p3-reg-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });

    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      if (req.url === "/api/actions") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          action?: string;
        };
        if (body.action === "workspace.member.list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: [{ id: "alice-reg", name: "Alice", role: "owner" }],
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
    const port = (mockServer.address() as { port: number }).port;

    let sessionCounter = 0;
    const claudeMock: ProviderDriver = {
      capabilities: {
        id: "claude",
        displayName: "Claude Code",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      async probe() {
        return { available: true, version: "2.1.341", binaryPath: "/bin/claude" };
      },
      async startOrResumeSession(p, emit) {
        const idx = ++sessionCounter;
        const remoteId = p.remoteSessionId ?? `rem-claude-${idx}`;
        return {
          sessionId: p.sessionId,
          remoteSessionId: remoteId,
          providerVersion: "2.1.341",
          async sendTurn(input) {
            emit({ type: "turn_started", turnId: input.turnId });
            if (p.remoteSessionId) {
              setTimeout(() => {
                emit({
                  type: "turn_failed",
                  turnId: input.turnId,
                  errorCode: "RESUME_FAILED",
                  errorMessage: "Session missing",
                });
              }, 10);
              return { accepted: true };
            }
            emit({ type: "assistant_delta", turnId: input.turnId, delta: "ok" });
            emit({ type: "turn_completed", turnId: input.turnId });
            return { accepted: true };
          },
          async interrupt() {},
          async resolveInteraction() {},
          async close() {},
        };
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver({ chunkDelayMs: 5 }), claudeMock],
      connectionRegistry: registry,
    });

    try {
      await registry.connectPaired({
        id: "ws-reg",
        name: "Reg WS",
        baseUrl: `http://127.0.0.1:${port}`,
        token: "oe_user_reg",
        installationId: "inst-reg",
        memberId: "alice-reg",
        tokenId: "tok-reg",
      });

      // 1. Nonexistent threadId on saveAttachment / deleteAttachment throws NOT_FOUND without creating scratch dirs
      await assert.rejects(
        () =>
          host.saveAttachment({
            threadId: "th-does-not-exist",
            name: "a.txt",
            mimeType: "text/plain",
            dataBase64: Buffer.from("hi").toString("base64"),
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "NOT_FOUND",
      );
      assert.equal(
        fs.existsSync(path.join(appDataDir, "scratch", "th-does-not-exist")),
        false,
      );
      await assert.rejects(
        () =>
          host.deleteAttachment({
            threadId: "th-does-not-exist",
            attachmentId: "att-missing",
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "NOT_FOUND",
      );

      // 2. Forged attachment on sendTurn while another turn is active must reject BEFORE enqueueInput
      const { thread } = await host.createThread({
        title: "Reg Isolation Secret",
        workspaceConnectionId: "ws-reg",
        providerId: "fake",
      });
      await host.sendTurn({ threadId: thread.id, text: "[script:permission]" });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(thread.id);
        return s.interactions.some((i) => i.status === "pending");
      });
      const outsidePath = path.join(appDataDir, "outside.txt");
      fs.writeFileSync(outsidePath, "no");
      await assert.rejects(
        () =>
          host.sendTurn({
            threadId: thread.id,
            text: "queued with evil path",
            attachments: [
              {
                id: "att-bad",
                name: "outside.txt",
                mimeType: "text/plain",
                path: outsidePath,
              },
            ],
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ATTACHMENT",
      );
      const snapAfterBadQueue = await host.getThreadSnapshot(thread.id);
      assert.equal(snapAfterBadQueue.queuedInputs.length, 0);

      // Approve paused turn
      await host.resolveInteraction({
        threadId: thread.id,
        interactionId: snapAfterBadQueue.interactions[0]!.id,
        decision: "approve",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(thread.id);
        return s.turns[0]?.status === "completed";
      });

      // 3. RESUME_FAILED retires BOTH prior dead session and newly created session holding dead remoteSessionId
      const { thread: resumeThread } = await host.createThread({
        title: "Dead Session Retire",
        workspaceConnectionId: "ws-reg",
        providerId: "claude",
      });
      await host.sendTurn({ threadId: resumeThread.id, text: "Turn 1" });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(resumeThread.id);
        return s.turns[0]?.status === "completed";
      });
      const snap1 = await host.getThreadSnapshot(resumeThread.id);
      const oldSessionId = snap1.providerSessions[0]!.id;
      const deadRemoteId = snap1.providerSessions[0]!.remoteSessionId!;
      await host.close();

      const host2 = new ThreadHost({
        store,
        appDataDir,
        drivers: [new FakeDriver({ chunkDelayMs: 5 }), claudeMock],
        connectionRegistry: registry,
      });
      await host2.sendTurn({ threadId: resumeThread.id, text: "Turn 2" });
      await waitUntil(async () => {
        const s = await host2.getThreadSnapshot(resumeThread.id);
        return s.turns.length === 2 && s.turns[1]?.status === "completed";
      });
      const snap2 = await host2.getThreadSnapshot(resumeThread.id);
      const oldAfter = snap2.providerSessions.find((p) => p.id === oldSessionId)!;
      assert.equal(oldAfter.status, "closed");
      assert.equal(oldAfter.remoteSessionId, null);
      assert.ok(
        snap2.providerSessions
          .filter((p) => p.id !== snap2.providerSessions[snap2.providerSessions.length - 1]!.id)
          .every((p) => p.remoteSessionId !== deadRemoteId),
      );

      // 4. reconcileOnBoot cleans up stranded archived thread attachments
      const { thread: archThread } = await host2.createThread({
        title: "Archived Stranded Attachment",
        workspaceConnectionId: "ws-reg",
        providerId: "fake",
      });
      const savedArch = await host2.saveAttachment({
        threadId: archThread.id,
        name: "stranded.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("stranded").toString("base64"),
      });
      await store.acceptTurn({
        threadId: archThread.id,
        turnId: "turn-arch-stranded",
        userMessageId: "msg-arch-stranded",
        text: "stranded",
        attachments: [savedArch.attachment],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await host2.archiveThread(archThread.id, true);
      assert.ok(fs.existsSync(savedArch.attachment.path!));
      await host2.reconcileOnBoot();
      assert.ok(!fs.existsSync(savedArch.attachment.path!));

      // 5. Thread without thread_workspaces row still checks connectionRegistry; unpairWorkspace -> status='revoked' fails closed across searchThreads, listThreads, getThreadSnapshot
      const unbound = await store.createThread({
        id: "th-unbound-reg",
        title: "Unbound Thread",
        workspaceConnectionId: "ws-missing",
        executionPolicy: {
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "user",
        originRef: null,
        connection: null,
      });
      assert.ok(unbound.thread.id);
      await assert.rejects(
        () => host2.getThreadSnapshot("th-unbound-reg"),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "UNAUTHENTICATED",
      );

      await registry.unpairWorkspace("ws-reg");
      assert.equal(
        (await host2.searchThreads({ query: "Reg Isolation Secret" })).length,
        0,
      );
      assert.equal(
        (await host2.listThreads({ workspaceConnectionId: "ws-reg" })).length,
        0,
      );
      await assert.rejects(
        () => host2.getThreadSnapshot(thread.id),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "WORKSPACE_REVOKED",
      );
      await host2.close();

      // 6. Pre-planted symlink at scratch/<threadId> rejects BEFORE chmodSync; cancelQueuedInput cleans archived attachments; startOrResumeSession gets workspaceConnectionId; FTS5 oversampling skips 60 Bob rows
      const reg2 = new WorkspaceConnectionRegistry({ store });
      await reg2.connectPaired({
        id: "ws-reg-2",
        name: "Reg WS 2",
        baseUrl: `http://127.0.0.1:${port}`,
        token: "oe_user_reg_2",
        installationId: "inst-reg-2",
        memberId: "alice-reg",
        tokenId: "tok-reg-2",
      });
      const seenStartWsIds: Array<string | undefined> = [];
      const trackingDriver: ProviderDriver = {
        ...claudeMock,
        capabilities: { ...claudeMock.capabilities, id: "fake" },
        async startOrResumeSession(p, emit) {
          seenStartWsIds.push(
            (p as { workspaceConnectionId?: string }).workspaceConnectionId,
          );
          return new FakeDriver({ chunkDelayMs: 5 }).startOrResumeSession(
            p,
            emit,
          );
        },
      };
      const host3 = new ThreadHost({
        store,
        appDataDir,
        drivers: [trackingDriver],
        defaultProviderId: "fake",
        connectionRegistry: reg2,
      });
      try {
        const { thread: symThread } = await host3.createThread({
          title: "Symlink Scratch Test",
          workspaceConnectionId: "ws-reg-2",
        });
        const outsideTarget = path.join(appDataDir, "outside-chmod-target");
        fs.mkdirSync(outsideTarget, { mode: 0o755 });
        fs.chmodSync(outsideTarget, 0o755);
        fs.mkdirSync(path.join(appDataDir, "scratch"), {
          recursive: true,
          mode: 0o700,
        });
        fs.symlinkSync(
          outsideTarget,
          path.join(appDataDir, "scratch", symThread.id),
        );
        await assert.rejects(
          () =>
            host3.saveAttachment({
              threadId: symThread.id,
              name: "evil.txt",
              mimeType: "text/plain",
              dataBase64: Buffer.from("x").toString("base64"),
            }),
          (err: unknown) =>
            err instanceof SidecarRpcError && err.code === "INVALID_ATTACHMENT",
        );
        // Permissions on outside target must remain untouched (0755)
        assert.equal(fs.statSync(outsideTarget).mode & 0o777, 0o755);

        // cancelQueuedInput on archived thread deletes deferred attachment
        const { thread: cancelThread } = await host3.createThread({
          title: "Cancel Queued Archived",
          workspaceConnectionId: "ws-reg-2",
        });
        const cancelAtt = await host3.saveAttachment({
          threadId: cancelThread.id,
          name: "queued.txt",
          mimeType: "text/plain",
          dataBase64: Buffer.from("q").toString("base64"),
        });
        await host3.sendTurn({
          threadId: cancelThread.id,
          text: "[script:permission]",
        });
        await waitUntil(async () => {
          const s = await host3.getThreadSnapshot(cancelThread.id);
          return s.interactions.some((i) => i.status === "pending");
        });
        assert.equal(seenStartWsIds[0], "ws-reg-2");
        const q = await host3.enqueueFollowUp({
          threadId: cancelThread.id,
          text: "queued with file",
          attachments: [cancelAtt.attachment],
        });
        await host3.archiveThread(cancelThread.id, true);
        assert.ok(fs.existsSync(cancelAtt.attachment.path!));
        const snapC = await host3.getThreadSnapshot(cancelThread.id);
        await host3.resolveInteraction({
          threadId: cancelThread.id,
          interactionId: snapC.interactions[0]!.id,
          decision: "approve",
        });
        // Wait for queued turn to start or cancel before finishing: test cancel path cleanly on another paused thread
        await host3.cancelQueuedInput({
          threadId: cancelThread.id,
          inputId: q.queuedInput!.id,
        }).catch(() => {});
        await waitUntil(() => !fs.existsSync(cancelAtt.attachment.path!));

        // Dedicated deterministic cancelQueuedInput test while active turn is still paused
        const { thread: cancelOnly } = await host3.createThread({
          title: "Cancel Only Archived",
          workspaceConnectionId: "ws-reg-2",
        });
        const attOnly = await host3.saveAttachment({
          threadId: cancelOnly.id,
          name: "cancel-only.txt",
          mimeType: "text/plain",
          dataBase64: Buffer.from("only").toString("base64"),
        });
        await host3.sendTurn({
          threadId: cancelOnly.id,
          text: "[script:permission]",
        });
        await waitUntil(async () => {
          const s = await host3.getThreadSnapshot(cancelOnly.id);
          return s.interactions.some((i) => i.status === "pending");
        });
        const qOnly = await host3.enqueueFollowUp({
          threadId: cancelOnly.id,
          text: "cancel me",
          attachments: [attOnly.attachment],
        });
        await host3.archiveThread(cancelOnly.id, true);
        assert.ok(fs.existsSync(attOnly.attachment.path!));
        await host3.cancelQueuedInput({
          threadId: cancelOnly.id,
          inputId: qOnly.queuedInput!.id,
        });
        assert.ok(!fs.existsSync(attOnly.attachment.path!));
        const snapOnly = await host3.getThreadSnapshot(cancelOnly.id);
        await host3.resolveInteraction({
          threadId: cancelOnly.id,
          interactionId: snapOnly.interactions[0]!.id,
          decision: "approve",
        });
        await waitUntil(async () => {
          const s = await host3.getThreadSnapshot(cancelOnly.id);
          return s.turns[0]?.status === "completed";
        });

        // FTS5 oversampling: seed 60 Bob threads + 3 Alice threads on ws-reg-2 matching 'OversampleToken'
        for (let i = 0; i < 60; i++) {
          const bobConn = {
            id: "ws-reg-2",
            kind: "paired" as const,
            name: "Reg WS 2",
            baseUrl: "https://bob.example",
            installationId: "inst-bob-crowd",
            memberId: "bob-crowd",
            memberRole: "owner" as const,
            generation: 1,
            status: "connected" as const,
            updatedAt: new Date().toISOString(),
          };
          await store.createThread({
            id: `th-bob-crowd-${i}`,
            title: `OversampleToken Bob ${i}`,
            workspaceConnectionId: "ws-reg-2",
            executionPolicy: {
              workspaceAuthority: {
                read: "allow",
                internal_write: "allow",
                external_effect: "confirm",
                destructive: "confirm",
                admin: "confirm",
              },
              capabilityProfile: "business",
            },
            environmentKind: "workspace-only",
            environmentConfig: {},
            originKind: "user",
            originRef: null,
            connection: bobConn,
          });
        }
        for (let i = 0; i < 3; i++) {
          await host3.createThread({
            title: `OversampleToken Alice ${i}`,
            workspaceConnectionId: "ws-reg-2",
          });
        }
        const aliceOversampled = await host3.searchThreads({
          query: "OversampleToken",
          limit: 20,
        });
        assert.equal(aliceOversampled.length, 3);
        assert.ok(
          aliceOversampled.every((h) => h.thread.title.includes("Alice")),
        );
      } finally {
        await host3.close();
      }
    } finally {
      await host.close();
      await store.close();
      mockServer.closeAllConnections?.();
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  });

  it("supports Phase 4 projected automation turns, script/ollama preset follow-ups, interrupt hooks, sanitized notifications, and oe_run_ receipt reconciliation", async () => {
    const appDataDir = makeTempDir("oe-th-p4-");
    const dbPath = path.join(appDataDir, "threads.db");
    const auditCalls: Array<Record<string, unknown>> = [];
    let expectedAuditReceiptId = "";

    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        action?: string;
        input?: Record<string, unknown>;
      };
      if (req.url === "/api/actions") {
        if (body.action === "workspace.member.whoami") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                memberId: "alice-p4",
                memberRole: "owner",
                tokenId: "tok-alice-p4",
              },
            }),
          );
          return;
        }
        if (body.action === "workspace.audit.list") {
          auditCalls.push(body.input ?? {});
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                rows:
                  body.input?.["actorKind"] === "agent"
                    ? [
                        {
                          id: expectedAuditReceiptId,
                          action: "crm.deal.update",
                          at: new Date().toISOString(),
                          outcome: "ok",
                          records: [],
                        },
                      ]
                    : [],
                next: null,
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
    const port = (mockServer.address() as { port: number }).port;

    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });
    const notifications: ThreadNotificationEvent[] = [];
    const events: ThreadEvent[] = [];

    try {
      await registry.connectPaired({
        id: "ws-p4",
        name: "Phase 4 WS",
        baseUrl: `http://127.0.0.1:${port}`,
        token: "oe_user_alice_p4",
        installationId: "inst-p4",
        memberId: "alice-p4",
        tokenId: "tok-alice-p4",
      });

      const host = new ThreadHost({
        store,
        appDataDir,
        drivers: [new FakeDriver({ chunkDelayMs: 5 })],
        defaultProviderId: "fake",
        connectionRegistry: registry,
        hooks: {
          onThreadEvent: (e) => events.push(e),
          onThreadNotification: (n) => notifications.push(n),
        },
      });

      // 1. ensureAutomationThread accepts non-registry presets ("script", "ollama") cleanly and allows interactive sendTurn follow-up
      const { thread: scriptThread } = await host.ensureAutomationThread({
        threadId: "paired-schedule:script-1",
        title: "Nightly Script",
        workspaceConnectionId: "ws-p4",
        executionPolicy: {
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "deny",
            destructive: "deny",
            admin: "deny",
          },
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: { preset: "script", providerId: "script" },
        originKind: "automation",
        originRef: "Nightly Script",
        scheduleId: "sched-script-1",
        scheduleRunId: "srun-script-1",
        threadKey: "schedule:sched-script-1",
      });
      assert.equal(scriptThread.providerId, "script");

      // 2. Projected turn pause -> resume without PK collision + notification secret redaction + length clamp
      await host.beginProjectedTurn({
        threadId: scriptThread.id,
        turnId: "turn-proj-1",
        prompt: "Execute pipeline",
        principalKind: "automation",
        triggerKind: "scheduled",
      });
      await host.appendProjectedOutput({
        threadId: scriptThread.id,
        turnId: "turn-proj-1",
        toolSummary: { text: "Step 1 ok", metadata: { kind: "script" } },
      });
      await host.finishProjectedTurn({
        threadId: scriptThread.id,
        turnId: "turn-proj-1",
        status: "waiting_interaction",
      });

      // Resumed turn uses same turnId cleanly and finishes with redacted summary
      const resumed = await host.resumeProjectedTurn({
        threadId: scriptThread.id,
        turnId: "turn-proj-1",
      });
      assert.equal(resumed.resumed, true);
      await host.finishProjectedTurn({
        threadId: scriptThread.id,
        turnId: "turn-proj-1",
        status: "completed",
        finalText: `Done with Bearer secret_tok_abc123 and /Users/alice/secret/file.ts and ${"x".repeat(200)}`,
      });

      const compNotif = notifications.find((n) => n.kind === "completed");
      assert.ok(compNotif);
      assert.ok(compNotif.body.length <= 140);
      assert.ok(!compNotif.body.includes("secret_tok_abc123"));
      assert.ok(!compNotif.body.includes("Done with"));
      assert.ok(!compNotif.body.includes("/Users/alice"));
      assert.equal(compNotif.body, "Nightly Script completed.");

      const sanitizedSample = sanitizeNotificationText(
        "Failed Bearer tok_xyz at run (/Users/alice/src/index.ts:12:3) reading /tmp/secret.key",
      );
      assert.ok(!sanitizedSample.includes("tok_xyz"));
      assert.ok(!sanitizedSample.includes("/Users/alice"));
      assert.ok(!sanitizedSample.includes("/tmp/secret.key"));
      assert.ok(!sanitizedSample.includes("index.ts:12:3"));
      assert.equal(
        sanitizeNotificationText("Backup at 9 (daily)"),
        "Backup at 9 (daily)",
      );
      const anchoredStackAndBearer = sanitizeNotificationText(
        "Bearer  secret123 failed\n  at runStep (/Users/me/app.ts:10:2)",
      );
      assert.ok(!anchoredStackAndBearer.includes("secret123"));
      assert.ok(!anchoredStackAndBearer.includes("runStep"));
      assert.ok(!anchoredStackAndBearer.includes("/Users/me"));
      assert.match(anchoredStackAndBearer, /^Bearer \[REDACTED\] failed$/);

      await host.beginProjectedTurn({
        threadId: scriptThread.id,
        turnId: "turn-proj-fail-notif",
        prompt: "Failing run",
      });
      await host.finishProjectedTurn({
        threadId: scriptThread.id,
        turnId: "turn-proj-fail-notif",
        status: "failed",
        errorMessage:
          "ENOENT /Users/alice/.ssh/id_rsa\n    at readSecret (/Users/alice/app.ts:42:5)",
      });
      const failNotif = notifications.find((n) => n.kind === "failed");
      assert.ok(failNotif);
      assert.ok(!failNotif.body.includes("id_rsa"));
      assert.ok(!failNotif.body.includes("/Users/alice"));
      assert.ok(!failNotif.body.includes("readSecret"));
      assert.match(failNotif.body, /failed/i);

      // Manual follow-up on a "script" automation thread falls back to default interactive driver cleanly
      await host.sendTurn({
        threadId: scriptThread.id,
        text: "[chunks:Follow-up ok]",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(scriptThread.id);
        return s.turns.length === 3 && s.turns[2]?.status === "completed";
      });

      // 3. Interrupt hook fires on projected turn and finishProjectedTurn never overwrites interrupted status
      let interruptCalled = false;
      await host.beginProjectedTurn({
        threadId: scriptThread.id,
        turnId: "turn-proj-int",
        prompt: "Long script",
        onInterrupt: () => {
          interruptCalled = true;
        },
      });
      await host.interrupt(scriptThread.id);
      assert.equal(interruptCalled, true);
      await host.finishProjectedTurn({
        threadId: scriptThread.id,
        turnId: "turn-proj-int",
        status: "completed",
        finalText: "Should not overwrite interrupted",
      });
      const snapAfterInt = await host.getThreadSnapshot(scriptThread.id);
      assert.equal(
        snapAfterInt.turns.find((t) => t.id === "turn-proj-int")?.status,
        "interrupted",
      );

      // 4. Boot reconciliation of dispatched oe_run_ execution uses agentReceiptKey (mcp:<agentHash>:run:<runHash>:<retryKey>)
      const retryKey = "rk-agent-reconcile-1";
      expectedAuditReceiptId = computeAgentReceiptLookupHashes(
        "agent-p4-rec",
        retryKey,
        "arun-rec-1",
      ).receiptId;
      await host.ensureAutomationThread({
        threadId: "paired-agent:arun-rec-1",
        title: "Agent Reconcile",
        workspaceConnectionId: "ws-p4",
        executionPolicy: scriptThread.executionPolicy,
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "agent_run",
        originRef: "agent-p4-rec",
        agentRunId: "arun-rec-1",
      });
      await store.acceptTurn({
        threadId: "paired-agent:arun-rec-1",
        turnId: "turn-arun-rec-1",
        userMessageId: "msg-rec-u",
        text: "Run",
        attachments: [],
        providerSessionId: null,
        principalKind: "automation",
        triggerKind: "agent_run",
      });
      await store.logToolIntent({
        id: "te-rec-agent-1",
        threadId: "paired-agent:arun-rec-1",
        turnId: "turn-arun-rec-1",
        workspaceConnectionId: "ws-p4",
        canonicalAction: "crm.deal.update",
        viaTool: "crm_deal_update",
        riskTier: "internal_write",
        retryKey,
        inputSummary: { id: "d-rec" },
        status: "dispatched",
        actorKind: "agent",
        agentId: "agent-p4-rec",
        runId: "arun-rec-1",
      });
      await host.reconcileOnBoot();
      const recSnap = await host.getThreadSnapshot("paired-agent:arun-rec-1");
      assert.equal(recSnap.toolExecutions[0]?.status, "succeeded");
      assert.equal(auditCalls.length, 1);
      assert.equal(auditCalls[0]?.["actorKind"], "agent");
      assert.equal(auditCalls[0]?.["actorId"], "agent-p4-rec");
      assert.equal(auditCalls[0]?.["runId"], "arun-rec-1");

      await host.close();
    } finally {
      await store.close();
      mockServer.closeAllConnections?.();
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  });
});

describe("Phase 5 ThreadHost worktree, escalation, and git inspection", () => {
  it("computes authoritative isGitRepo, creates/retains/removes managed worktrees, enforces escalation guard & session fork, and gates git RPCs", async () => {
    const appDataDir = makeTempDir("th-p5-app-");
    const root = makeTempDir("th-p5-folders-");
    const repoDir = path.join(root, "repo");
    const plainDir = path.join(root, "plain");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(plainDir, { recursive: true });

    const { execFileSync } = await import("node:child_process");
    const runGit = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    runGit(repoDir, "init", "-b", "main");
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const a = 1;\n");
    runGit(repoDir, "add", "index.ts");
    runGit(repoDir, "commit", "-m", "init");

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const startedSessions: Array<{
      sessionId: string;
      remoteSessionId: string | null | undefined;
      capabilityProfile: string;
      cwd: string;
      fallbackHistorySummary?: string | null | undefined;
    }> = [];
    const customDriver: ProviderDriver = {
      capabilities: {
        id: "fake",
        displayName: "Custom Fake",
        supportedProfiles: ["business", "folder-read", "folder-write", "code-execution"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      probe: async () => ({
        available: true,
        version: "1.0.0",
        binaryPath: "fake",
      }),
      startOrResumeSession: async (params, emit) => {
        startedSessions.push({
          sessionId: params.sessionId,
          remoteSessionId: params.remoteSessionId,
          capabilityProfile: params.capabilityProfile,
          cwd: params.cwd,
          fallbackHistorySummary: params.fallbackHistorySummary,
        });
        const remoteId = params.remoteSessionId ?? `rem-${startedSessions.length}`;
        emit({ type: "session_updated", remoteSessionId: remoteId, providerVersion: "1.0.0" });
        return {
          sessionId: params.sessionId,
          remoteSessionId: remoteId,
          providerVersion: "1.0.0",
          sendTurn: async (turn) => {
            emit({ type: "turn_started", turnId: turn.turnId });
            emit({ type: "assistant_delta", turnId: turn.turnId, delta: "ok" });
            emit({ type: "turn_completed", turnId: turn.turnId, finalText: "ok" });
            return { accepted: true };
          },
          interrupt: async () => {},
          resolveInteraction: async () => {},
          close: async () => {},
        };
      },
    };

    const emittedEvents: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [customDriver],
      defaultProviderId: "fake",
      grantedFolders: [root],
      clampCallerPolicy: true,
      hooks: {
        onThreadEvent: (ev) => emittedEvents.push(ev),
      },
    });

    try {
      // 1. granted-folder authoritatively recomputes isGitRepo (ignores caller's forged boolean)
      const nonGitThread = await host.createThread({
        workspaceConnectionId: "local",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: plainDir, isGitRepo: true },
        confirmEscalation: true,
      });
      assert.equal(nonGitThread.thread.environmentConfig["isGitRepo"], false);

      // Plain non-Git folder is rejected by gitStatus (NOT_A_GIT_REPO) and folder-read blocks mutating gitStage (FORBIDDEN)
      await assert.rejects(
        () => host.gitStatus({ threadId: nonGitThread.thread.id }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "NOT_A_GIT_REPO",
      );
      await assert.rejects(
        () => host.gitStage({ threadId: nonGitThread.thread.id, all: true }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "FORBIDDEN",
      );

      // ADR 0101 §5: Git-backed folder-read allows read-only gitStatus but blocks mutating gitStage
      const readOnlyGitThread = await host.createThread({
        workspaceConnectionId: "local",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      const roStatus = await host.gitStatus({ threadId: readOnlyGitThread.thread.id });
      assert.equal(roStatus.isGitRepo, true);
      await assert.rejects(
        () => host.gitStage({ threadId: readOnlyGitThread.thread.id, all: true }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "FORBIDDEN",
      );

      const codeFolderThread = await host.createThread({
        workspaceConnectionId: "local",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoDir, isGitRepo: false },
        confirmEscalation: true,
      });
      assert.equal(codeFolderThread.thread.environmentConfig["isGitRepo"], true);

      // 2. git-worktree creates managed <appDataDir>/worktrees/<threadId> worktree
      const wtThread = await host.createThread({
        id: "th-wt-1",
        workspaceConnectionId: "local",
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      const wtCwd = String(wtThread.thread.environmentConfig["cwd"]);
      assert.equal(wtThread.thread.environmentConfig["managedWorktree"], true);
      assert.equal(wtThread.thread.environmentConfig["branchName"], "oe/th-wt-1");
      assert.equal(fs.existsSync(wtCwd), true);

      // Edit file in worktree, verify gitStatus/gitDiff, and archive retains dirty worktree
      fs.writeFileSync(path.join(wtCwd, "index.ts"), "export const a = 42;\n");
      const wtStatus = await host.gitStatus({ threadId: "th-wt-1" });
      assert.equal(wtStatus.isWorktree, true);
      assert.equal(wtStatus.files[0]?.path, "index.ts");

      const archSkip = await host.archiveThread("th-wt-1", true, {
        removeWorktree: true,
      });
      assert.equal(archSkip.worktreeRemovalSkippedReason, "dirty_or_unmerged");
      assert.equal(fs.existsSync(wtCwd), true);

      await host.archiveThread("th-wt-1", false);
      await host.gitRevertFile({ threadId: "th-wt-1", filePath: "index.ts" });

      // Clean removeWorktree marks worktreeRemovedAt and blocks subsequent turns/git calls
      const removed = await host.removeWorktree({ threadId: "th-wt-1" });
      assert.equal(removed.inspection.safeToRemove, true);
      assert.ok(removed.thread.environmentConfig["worktreeRemovedAt"]);
      assert.equal(fs.existsSync(wtCwd), false);
      await assert.rejects(
        () => host.gitStatus({ threadId: "th-wt-1" }),
        (err: unknown) => err instanceof Error && /removed/i.test(err.message),
      );
      await assert.rejects(
        () => host.sendTurn({ threadId: "th-wt-1", text: "hi" }),
        (err: unknown) => err instanceof Error && /removed/i.test(err.message),
      );

      // 3. Escalation requires confirmEscalation: true and closes prior session cleanly ("manual")
      const escThread = await host.createThread({
        id: "th-esc-1",
        workspaceConnectionId: "local",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
      });
      await host.sendTurn({ threadId: "th-esc-1", text: "turn 1 business" });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot("th-esc-1");
        return s.turns[0]?.status === "completed";
      });

      await assert.rejects(
        () =>
          host.updateEnvironment({
            threadId: "th-esc-1",
            capabilityProfile: "code-execution",
            environmentKind: "granted-folder",
            environmentConfig: { cwd: repoDir },
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );

      const escalated = await host.updateEnvironment({
        threadId: "th-esc-1",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      assert.equal(
        escalated.thread.executionPolicy.capabilityProfile,
        "code-execution",
      );
      assert.equal(escalated.thread.environmentConfig["isGitRepo"], true);
      assert.ok(
        emittedEvents.some(
          (e) => e.threadId === "th-esc-1" && e.kind === "environment_updated",
        ),
      );

      await host.sendTurn({ threadId: "th-esc-1", text: "turn 2 escalated" });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot("th-esc-1");
        return s.turns[1]?.status === "completed";
      });
      assert.equal(startedSessions.length, 2);
      assert.equal(startedSessions[0]!.capabilityProfile, "business");
      assert.equal(startedSessions[1]!.capabilityProfile, "code-execution");
      assert.equal(startedSessions[1]!.remoteSessionId, null);
      assert.ok(
        startedSessions[1]!.fallbackHistorySummary?.includes("turn 1 business"),
        "fresh session after environment escalation must receive conversation resume summary",
      );
      assert.equal(
        startedSessions[1]!.cwd,
        fs.realpathSync(repoDir),
      );

      // 4. sendTurn & enqueueFollowUp reject capabilityProfile escalation without updateEnvironment
      await assert.rejects(
        () =>
          host.sendTurn({
            threadId: nonGitThread.thread.id,
            text: "escalate via sendTurn",
            capabilityProfile: "code-execution",
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );
      await assert.rejects(
        () =>
          host.enqueueFollowUp({
            threadId: nonGitThread.thread.id,
            text: "escalate via followUp",
            capabilityProfile: "code-execution",
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );

      // 5. A -> B -> A round-trip: changing git-worktree -> granted-folder at SAME repoDir requires confirmEscalation,
      // retains worktree metadata, retires prior A session (no remoteSessionId resurrection), and reuses retained worktree on return
      const abaThread = await host.createThread({
        id: "th-aba-1",
        workspaceConnectionId: "local",
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      const abaWtCwd = String(abaThread.thread.environmentConfig["cwd"]);
      await host.sendTurn({ threadId: "th-aba-1", text: "turn A1" });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot("th-aba-1");
        return s.turns[0]?.status === "completed";
      });
      const sessA1RemoteId = startedSessions[startedSessions.length - 1]!.remoteSessionId;
      assert.equal(sessA1RemoteId, null);

      await assert.rejects(
        () =>
          host.updateEnvironment({
            threadId: "th-aba-1",
            capabilityProfile: "code-execution",
            environmentKind: "granted-folder",
            environmentConfig: { cwd: repoDir },
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );

      const stateB = await host.updateEnvironment({
        threadId: "th-aba-1",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      assert.ok(stateB.thread.environmentConfig["retainedWorktree"]);
      assert.equal(
        stateB.snapshot.providerSessions.every(
          (ps) => ps.status === "closed" && ps.remoteSessionId === null,
        ),
        true,
      );

      await host.sendTurn({ threadId: "th-aba-1", text: "turn B" });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot("th-aba-1");
        return s.turns[1]?.status === "completed";
      });

      const backToA = await host.updateEnvironment({
        threadId: "th-aba-1",
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      assert.equal(backToA.thread.environmentConfig["cwd"], abaWtCwd);

      await host.sendTurn({ threadId: "th-aba-1", text: "turn A2" });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot("th-aba-1");
        return s.turns[2]?.status === "completed";
      });
      const lastSession = startedSessions[startedSessions.length - 1]!;
      assert.equal(lastSession.remoteSessionId, null);
      assert.equal(lastSession.fallbackHistorySummary ?? null, null);

      // 6. Granted subfolder of an ungranted parent git repo creates granted-folder thread with isGitRepo: false
      const ungrantedParentRoot = makeTempDir("th-ungranted-parent-");
      fs.mkdirSync(ungrantedParentRoot, { recursive: true });
      runGit(ungrantedParentRoot, "init", "-b", "main");
      const subOnly = path.join(ungrantedParentRoot, "sub");
      fs.mkdirSync(subOnly, { recursive: true });
      host.setGrantedFolders([root, subOnly]);
      const subThread = await host.createThread({
        workspaceConnectionId: "local",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: subOnly },
        confirmEscalation: true,
      });
      assert.equal(subThread.thread.environmentConfig["isGitRepo"], false);

      // 7. Already-closed session A with remoteSessionId MUST have remoteSessionId cleared on updateEnvironment (A -> B -> A)
      const closedThread = await host.createThread({
        id: "th-aba-closed",
        workspaceConnectionId: "local",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      await store.upsertProviderSession({
        id: "ps-already-closed-a",
        threadId: closedThread.thread.id,
        providerId: "fake",
        providerVersion: "1.0.0",
        remoteSessionId: "rem-closed-a-must-clear",
        model: null,
        effort: null,
        configGeneration: 1,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        cwd: fs.realpathSync(repoDir),
        status: "closed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await host.updateEnvironment({
        threadId: closedThread.thread.id,
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: plainDir },
        confirmEscalation: true,
      });
      const backToRepo = await host.updateEnvironment({
        threadId: closedThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      assert.equal(
        backToRepo.snapshot.providerSessions.every((ps) => ps.remoteSessionId === null),
        true,
      );
      const countBeforeA2 = startedSessions.length;
      await host.sendTurn({ threadId: closedThread.thread.id, text: "turn after A-B-A" });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(closedThread.thread.id);
        return s.turns[0]?.status === "completed";
      });
      assert.equal(startedSessions[countBeforeA2]!.remoteSessionId, null);

      await host.close();
    } finally {
      await store.close();
    }
  });
});

describe("Stage 1 M1 ThreadHost reliability & contract invariants", () => {
  it("decouples hung driver startup and retryFromResumeFailure from #enqueueThread, fences late post-abort sessions, and terminalizes turns on revocation", async () => {
    const appDataDir = makeTempDir("oe-th-m1-offqueue-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const mockServer = http.createServer(async (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          result: [{ id: "mem-m1", name: "Alice", role: "owner" }],
        }),
      );
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
    const port = (mockServer.address() as { port: number }).port;

    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-m1-fence",
      name: "M1 Fence WS",
      baseUrl: `http://127.0.0.1:${port}`,
      token: "oe_user_m1_fence",
      installationId: "inst-m1",
      memberId: "mem-m1",
    });

    const resolveStartQueue: Array<() => void> = [];
    let closedLateHandles = 0;
    let startCallCount = 0;

    const hungDriver: import("./providers/types.ts").ProviderDriver = {
      capabilities: {
        id: "hung-test",
        displayName: "Hung Test Driver",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      probe: async () => ({
        available: true,
        version: "1.0.0",
        binaryPath: "/bin/mock",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (params, emit) => {
        startCallCount += 1;
        // Call 2 is for retryFromResumeFailure test: first start succeeds immediately then emits RESUME_FAILED; retry (Call 3) hangs
        if (startCallCount === 2) {
          return {
            sessionId: params.sessionId,
            remoteSessionId: "stale-remote-retry",
            providerVersion: "1.0.0",
            sendTurn: async (input) => {
              emit({
                type: "turn_failed",
                turnId: input.turnId,
                errorCode: "RESUME_FAILED",
                errorMessage: "stale session",
              });
              return { accepted: true as const };
            },
            interrupt: async () => {},
            resolveInteraction: async () => {},
            close: async () => {},
          };
        }
        await new Promise<void>((resolve) => {
          resolveStartQueue.push(resolve);
        });
        return {
          sessionId: params.sessionId,
          remoteSessionId: `late-remote-${startCallCount}`,
          providerVersion: "1.0.0",
          sendTurn: async () => ({ accepted: true as const }),
          interrupt: async () => {},
          resolveInteraction: async () => {},
          close: async () => {
            closedLateHandles += 1;
          },
        };
      },
    };

    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [hungDriver],
      defaultProviderId: "hung-test",
      connectionRegistry: registry,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      const { thread } = await host.createThread({
        workspaceConnectionId: "ws-m1-fence",
        providerId: "hung-test",
      });

      const sent = await host.sendTurn({
        threadId: thread.id,
        text: "Start while driver hangs",
        clientRequestId: "m1-hung-1",
      });
      assert.equal(sent.queued, false);
      await waitUntil(() => startCallCount === 1);

      // subscribe and getThreadSnapshot MUST NOT block behind hung startOrResumeSession!
      const sub = await host.subscribe({ threadId: thread.id });
      assert.equal(sub.events.length, 0);
      assert.equal(sub.snapshot.turns[0]!.status, "accepted");

      // interrupt MUST succeed immediately without waiting for startOrResumeSession
      const intr = await host.interrupt(thread.id);
      assert.equal(intr.interrupted, true);
      assert.equal(host.activeTurnsCount, 0);

      // Now let the late startOrResumeSession resolve; commit fence must close it without leaking
      resolveStartQueue.shift()!();
      await waitUntil(() => closedLateHandles >= 1);
      const snapAfterLate = await host.getThreadSnapshot(thread.id);
      assert.equal(snapAfterLate.turns[0]!.status, "interrupted");
      assert.ok(
        snapAfterLate.providerSessions.every((ps) => ps.status === "closed"),
        "Post-abort session must be closed and never remain active",
      );

      // retryFromResumeFailure also runs off #enqueueThread so subscribe/interrupt do not block while retry hangs
      const retryThread = await host.createThread({
        workspaceConnectionId: "ws-m1-fence",
        providerId: "hung-test",
      });
      await store.upsertProviderSession({
        id: "ps-prior-retry",
        threadId: retryThread.thread.id,
        providerId: "hung-test",
        providerVersion: "1.0.0",
        remoteSessionId: "stale-remote-retry",
        model: null,
        effort: null,
        configGeneration: 1,
        connectionGeneration: 1,
        grantEpoch: 0,
        environmentRevisionId: retryThread.thread.activeEnvironmentRevisionId ?? null,
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: path.join(appDataDir, "scratch", retryThread.thread.id),
        status: "idle",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const sentRetry = await host.sendTurn({
        threadId: retryThread.thread.id,
        text: "Trigger resume failure then hang retry",
      });
      assert.equal(sentRetry.queued, false);
      // Wait until call 2 succeeded + emitted RESUME_FAILED + call 3 (retry) is hung
      await waitUntil(() => startCallCount === 3);
      const subDuringRetry = await host.subscribe({
        threadId: retryThread.thread.id,
      });
      assert.equal(subDuringRetry.snapshot.turns[0]!.status, "accepted");
      const intrRetry = await host.interrupt(retryThread.thread.id);
      assert.equal(intrRetry.interrupted, true);
      resolveStartQueue.shift()!();
      await waitUntil(() => closedLateHandles >= 2);

      // Revocation terminalizes an active turn cleanly
      const sent2 = await host.sendTurn({
        threadId: thread.id,
        text: "Active during revocation",
      });
      assert.equal(sent2.queued, false);
      await waitUntil(() => startCallCount === 4);
      await registry.unpairWorkspace("ws-m1-fence");
      await waitUntil(() =>
        events.some(
          (e) =>
            e.kind === "turn_failed" &&
            e.payload.turnId === sent2.turnId &&
            e.payload.errorCode === "UNAUTHENTICATED",
        ),
      );
      resolveStartQueue.shift()!();
      await waitUntil(() => closedLateHandles >= 3);
    } finally {
      await host.close();
      await store.close();
      mockServer.closeAllConnections?.();
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  });

  it("separates reasoning vs answer deltas without fullText, preserves finalText with reasoning, and escalates unknown_outcome", async () => {
    const appDataDir = makeTempDir("oe-th-m1-stream-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const deltas: StreamDeltaPayload[] = [];
    const events: ThreadEvent[] = [];

    const reasoningThenFinalDriver: import("./providers/types.ts").ProviderDriver = {
      capabilities: {
        id: "reason-final",
        displayName: "Reason Final Driver",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      probe: async () => ({
        available: true,
        version: "1.0.0",
        binaryPath: "/bin/mock",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (params, emit) => ({
        sessionId: params.sessionId,
        remoteSessionId: null,
        providerVersion: "1.0.0",
        sendTurn: async (input) => {
          emit({ type: "turn_started", turnId: input.turnId });
          emit({
            type: "assistant_delta",
            turnId: input.turnId,
            delta: "Thinking step 1...",
            reasoning: true,
          });
          setTimeout(() => {
            emit({
              type: "turn_completed",
              turnId: input.turnId,
              finalText: "Final answer after reasoning.",
            });
          }, 25);
          return { accepted: true as const };
        },
        interrupt: async () => {},
        resolveInteraction: async () => {},
        close: async () => {},
      }),
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      streamFlushMs: 10,
      drivers: [reasoningThenFinalDriver, new FakeDriver()],
      defaultProviderId: "reason-final",
      hooks: {
        onStreamDelta: (d) => deltas.push(d),
        onThreadEvent: (e) => events.push(e),
      },
    });

    try {
      const { thread } = await host.createThread({
        title: "New thread",
        workspaceConnectionId: "local",
        providerId: "reason-final",
      });

      const res1 = await host.sendTurn({
        threadId: thread.id,
        text: "Explain quarterly variance",
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.kind === "turn_completed" &&
            e.payload.turnId === res1.turnId,
        ),
      );

      assert.ok(deltas.some((d) => d.blockKind === "reasoning"));
      assert.ok(deltas.some((d) => d.blockKind === "answer"));
      assert.equal(
        deltas.every((d) => !("fullText" in (d as unknown as Record<string, unknown>))),
        true,
        "StreamDeltaPayload must NOT carry cumulative fullText",
      );

      const completedEv = events.find(
        (e): e is Extract<ThreadEvent, { kind: "turn_completed" }> =>
          e.kind === "turn_completed" && e.payload.turnId === res1.turnId,
      )!;
      assert.equal(
        completedEv.payload.message?.content.text,
        "Final answer after reasoning.",
      );
      assert.equal(
        completedEv.payload.message?.content.reasoning,
        "Thinking step 1...",
      );
      assert.equal(completedEv.payload.message?.content.blocks?.length, 2);
      assert.equal(completedEv.payload.message?.eventSeq, completedEv.seq);

      const snap1 = await host.getThreadSnapshot(thread.id);
      assert.equal(snap1.thread.title, "Explain quarterly variance");
      assert.deepEqual(
        snap1.messages.find((m) => m.id === completedEv.payload.message?.id),
        completedEv.payload.message,
      );

      // Unknown outcome escalation on completion when tool_executions has unknown_outcome
      const fakeThread = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "fake",
      });
      const res2 = await host.sendTurn({
        threadId: fakeThread.thread.id,
        text: "[delay:40][chunks:Attempted]",
      });
      await store.logToolIntent({
        id: "te-uo-1",
        threadId: fakeThread.thread.id,
        turnId: res2.turnId!,
        workspaceConnectionId: "local",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "external_effect",
        retryKey: "rk-uo-esc",
        inputSummary: {},
        status: "unknown_outcome",
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.kind === "turn_unknown_outcome" &&
            e.payload.turnId === res2.turnId,
        ),
      );
      const snap2 = await host.getThreadSnapshot(fakeThread.thread.id);
      assert.equal(snap2.thread.status, "unknown_outcome");
      assert.equal(snap2.turns[0]!.status, "unknown_outcome");
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("fences late turn_started/tool_call/interaction_requested after interrupt and skips queued drain on failed/unknown_outcome projected turns", async () => {
    const appDataDir = makeTempDir("oe-th-m1-gate2-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });

    let emitRef: ((ev: import("./providers/types.ts").DriverSessionEvent) => void) | null =
      null;
    const lateDriver: import("./providers/types.ts").ProviderDriver = {
      capabilities: {
        id: "late-events",
        displayName: "Late Events Driver",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      probe: async () => ({
        available: true,
        version: "1.0.0",
        binaryPath: "/bin/mock",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (params, emit) => {
        emitRef = emit;
        return {
          sessionId: params.sessionId,
          remoteSessionId: "rem-late",
          providerVersion: "1.0.0",
          sendTurn: async () => ({ accepted: true as const }),
          interrupt: async () => {},
          resolveInteraction: async () => {},
          close: async () => {},
        };
      },
    };

    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [lateDriver],
      defaultProviderId: "late-events",
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      const { thread } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "late-events",
      });
      const sent = await host.sendTurn({
        threadId: thread.id,
        text: "Turn that gets interrupted before late events",
      });
      await waitUntil(() => emitRef !== null);
      await host.interrupt(thread.id);

      const evCountBefore = events.length;
      emitRef!({ type: "turn_started", turnId: sent.turnId! });
      emitRef!({
        type: "tool_call",
        turnId: sent.turnId!,
        toolCallId: "tc-late",
        toolName: "late_tool",
        inputSummary: {},
        status: "started",
      });
      emitRef!({
        type: "interaction_requested",
        turnId: sent.turnId!,
        interactionId: "int-late",
        kind: "provider_permission",
        title: "Late permission",
        payload: {},
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(events.length, evCountBefore);
      const snapLate = await host.getThreadSnapshot(thread.id);
      assert.equal(snapLate.turns[0]!.status, "interrupted");
      assert.equal(snapLate.interactions.length, 0);
      assert.equal(snapLate.toolCalls.length, 0);

      // Projected turn ending in failed or unknown_outcome must NOT drain queued follow-ups
      const { thread: projThread } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "late-events",
      });
      await host.beginProjectedTurn({
        threadId: projThread.id,
        turnId: "proj-turn-fail",
        prompt: "Scheduled run",
      });
      await host.enqueueFollowUp({
        threadId: projThread.id,
        text: "Must stay queued after projected failure",
      });
      await host.finishProjectedTurn({
        threadId: projThread.id,
        turnId: "proj-turn-fail",
        status: "failed",
        errorCode: "PROTOCOL_ERROR",
        errorMessage: "Projected turn failed",
      });
      await new Promise((r) => setTimeout(r, 40));
      const snapProj = await host.getThreadSnapshot(projThread.id);
      assert.equal(snapProj.turns.length, 1);
      assert.equal(snapProj.turns[0]!.status, "failed");
      assert.equal(snapProj.queuedInputs.length, 1);
      assert.equal(snapProj.queuedInputs[0]!.status, "queued");
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("handles P1 #1/#3/#5 and P2 #6/#7/#9/#10: in-flight mutation fence, boot unknown_outcome propagation, queued policy/durability, gateway watchdog pause, startup fence failure, and interrupt deadline", async () => {
    const appDataDir = makeTempDir("oe-th-astra-p1p2-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });

    const { SemanticMcpGateway } = await import("./gateway/semantic-gateway.ts");
    const { WorkspaceConnectionRegistry } = await import("./workspace-connection.ts");
    const { CodexDriver } = await import("./providers/codex-driver.ts");

    let holdNextToolCall = false;
    let releaseHeldUpstream: (() => void) | null = null;
    const sockets = new Set<import("node:net").Socket>();
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: [{ id: "mem-astra", name: "Alice", role: "owner" }],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        const rpc = JSON.parse(body) as { id: unknown; method: string };
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                _meta: { "owneverything/catalogVersion": "v1" },
                tools: [
                  {
                    name: "crm_deal_update",
                    description: "Update deal",
                    inputSchema: { type: "object" },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "crm.deal.update",
                        riskTier: "external_effect",
                        mutation: true,
                        destructive: false,
                        external: true,
                      },
                    },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/call") {
          if (holdNextToolCall) {
            await new Promise<void>((resolve) => {
              releaseHeldUpstream = resolve;
            });
          }
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [{ type: "text", text: '{"updated":true}' }],
                  structuredContent: { updated: true },
                },
              }),
            );
          }
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const events: ThreadEvent[] = [];
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    // Mock Codex binary for P1 #5 real gateway confirmation + short watchdog test
    const binDir = path.join(appDataDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const mockCodexPath = path.join(binDir, "codex");
    fs.writeFileSync(
      mockCodexPath,
      `#!${process.execPath}
const readline = require("node:readline");
const fsMod = require("node:fs");
const pathMod = require("node:path");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.177.3\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let gwUrl = process.env.OE_GATEWAY_URL || "";
if (!gwUrl && process.env.CODEX_HOME) {
  try {
    const cfg = fsMod.readFileSync(pathMod.join(process.env.CODEX_HOME, "config.toml"), "utf8");
    gwUrl = /url\\s*=\\s*"([^"]+)"/.exec(cfg)?.[1] || "";
  } catch {}
}
let gwToken = process.env.OE_GATEWAY_TOKEN || "";
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    if (msg.params?.config?.mcp_servers?.owneverything?.url) {
      gwUrl = msg.params.config.mcp_servers.owneverything.url;
    }
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "codex-th-gw" }, sandbox: { type: "readOnly", networkAccess: false } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "codex-rt-gw" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/started", params: { turn: { id: "codex-rt-gw" } } }) + "\\n");
    const mcpUrl = gwUrl;
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + gwToken },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "mcp-confirm-1",
        method: "tools/call",
        params: { name: "crm_deal_update", arguments: { id: "deal-gw-1", retryKey: "rk-gw-wd-1" } },
      }),
    });
    const out = await res.json();
    const text = out?.result?.content?.[0]?.text || "done";
    process.stdout.write(JSON.stringify({ method: "item/agentMessage/delta", params: { turnId: "codex-rt-gw", delta: "Confirmed result: " + text } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/completed", params: { turn: { id: "codex-rt-gw", status: "completed" } } }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );
    const codexDriver = new CodexDriver({
      sourceCodexHome: path.join(appDataDir, "none-codex"),
      firstResponseTimeoutMs: 140,
      inactivityTimeoutMs: 140,
    });

    let dispatchedDriverInputs: import("./providers/types.ts").DriverTurnInput[] = [];
    let releaseQueuedHungStart: (() => void) | null = null;
    const customDriver: import("./providers/types.ts").ProviderDriver = {
      capabilities: {
        id: "custom-astra",
        displayName: "Custom Astra Driver",
        supportedProfiles: ["business", "folder-read"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      probe: async () => ({
        available: true,
        version: "1.0.0",
        binaryPath: "/bin/mock",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (p) => {
        if (p.cwd.endsWith("fail-commit-fence")) {
          await new Promise<void>((resolve) => {
            releaseQueuedHungStart = resolve;
          });
        }
        return {
          sessionId: p.sessionId,
          remoteSessionId: `rem-${p.sessionId}`,
          providerVersion: "1.0.0",
          sendTurn: async (input) => {
            dispatchedDriverInputs.push(input);
            if (input.prompt.includes("HELD_UPSTREAM")) {
              const r = await fetch(input.gatewayUrl!, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${input.gatewayToken}`,
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: "held-gw",
                  method: "tools/call",
                  params: {
                    name: "crm_deal_update",
                    arguments: { id: "d-held", retryKey: "rk-host-held-1" },
                  },
                }),
              });
              await r.text().catch(() => {});
            }
            return { accepted: true as const };
          },
          interrupt: async () => {
            // Intentionally hang forever to test P2 #7 ThreadHost.interrupt deadline!
            await new Promise<void>(() => {});
          },
          resolveInteraction: async () => {},
          close: async () => {},
        };
      },
    };

    const folderGrant = path.join(appDataDir, "granted");
    const failFenceDir = path.join(folderGrant, "fail-commit-fence");
    fs.mkdirSync(failFenceDir, { recursive: true });

    const host = new ThreadHost({
      store,
      appDataDir,
      gateway,
      connectionRegistry: registry,
      drivers: [codexDriver, customDriver, new FakeDriver()],
      defaultProviderId: "custom-astra",
      grantedFolders: [folderGrant],
      resolvedPath: `${binDir}:${process.env["PATH"] ?? ""}`,
      interruptTimeoutMs: 120,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      await gateway.start();
      await registry.connectPaired({
        id: "ws-astra",
        name: "Astra WS",
        baseUrl,
        token: "oe_user_astra",
        installationId: "inst-astra",
        memberId: "mem-astra",
      });

      // --- P1 #5: Real gateway desktop_confirmation pauses short CodexDriver watchdog ---
      const { thread: gwWdThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "codex",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      const gwTurn = await host.sendTurn({
        threadId: gwWdThread.id,
        text: "Run gated MCP call",
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.kind === "interaction_requested" &&
            e.turnId === gwTurn.turnId &&
            e.payload.kind === "desktop_confirmation",
        ),
      );
      // Sleep longer than CodexDriver's 140ms watchdog while desktop_confirmation is open
      await new Promise((r) => setTimeout(r, 260));
      const snapWhileWaiting = await host.getThreadSnapshot(gwWdThread.id);
      assert.equal(snapWhileWaiting.turns[0]!.status, "waiting_interaction");
      const dcEv = events.find(
        (e): e is Extract<ThreadEvent, { kind: "interaction_requested" }> =>
          e.kind === "interaction_requested" && e.turnId === gwTurn.turnId,
      )!;
      await host.resolveInteraction({
        threadId: gwWdThread.id,
        interactionId: dcEv.payload.interactionId,
        decision: "approve",
      });
      await waitUntil(() =>
        events.some(
          (e) => e.kind === "turn_completed" && e.turnId === gwTurn.turnId,
        ),
      );

      // --- P1 #1 + P2 #7: Held upstream dispatch + interrupt -> unknown_outcome, no queue drain, bounded interrupt ---
      holdNextToolCall = true;
      const { thread: heldThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "custom-astra",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "allow",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      const heldSent = await host.sendTurn({
        threadId: heldThread.id,
        text: "HELD_UPSTREAM",
      });
      await waitUntil(() => releaseHeldUpstream !== null);
      await host.enqueueFollowUp({
        threadId: heldThread.id,
        text: "Must remain queued after unknown_outcome",
        providerId: "fake",
        effort: "high",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "deny",
            external_effect: "deny",
            destructive: "deny",
            admin: "deny",
          },
        },
      });
      const intT0 = Date.now();
      await host.interrupt(heldThread.id);
      assert.ok(Date.now() - intT0 < 3_000, "interrupt must not hang on driver");
      const releaseHeldFn = releaseHeldUpstream as (() => void) | null;
      releaseHeldFn?.();
      holdNextToolCall = false;

      const heldSnap = await host.getThreadSnapshot(heldThread.id);
      assert.equal(heldSnap.turns[0]!.status, "unknown_outcome");
      assert.equal(heldSnap.queuedInputs.length, 1);
      assert.equal(heldSnap.queuedInputs[0]!.providerId, "fake");
      assert.equal(heldSnap.queuedInputs[0]!.effort, "high");
      assert.equal(
        heldSnap.queuedInputs[0]!.executionPolicy?.workspaceAuthority
          .internal_write,
        "deny",
      );

      // --- P2 #6: Startup commit-fence validation failure (folder revoked during startup) terminalizes turn ---
      const { thread: fenceThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "custom-astra",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: failFenceDir },
        confirmEscalation: true,
      });
      const fenceTurn = await host.sendTurn({
        threadId: fenceThread.id,
        text: "Wait in startup then fail fence",
      });
      await waitUntil(() => releaseQueuedHungStart !== null);
      // Revoke folder grant BEFORE startup finishes -> commit fence fails (not user abort!)
      host.setGrantedFolders([]);
      releaseQueuedHungStart!();
      await waitUntil(() =>
        events.some(
          (e) =>
            e.kind === "turn_failed" && e.payload.turnId === fenceTurn.turnId,
        ),
      );
      const fenceSnap = await host.getThreadSnapshot(fenceThread.id);
      assert.equal(fenceSnap.turns[0]!.status, "failed");
      assert.equal(host.activeTurnsCount, 0);

      // --- P1 #3 & P2 #9: Transient connection offline preserves durable queued input; drain uses persisted policy/provider/effort ---
      const { thread: qThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "fake",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "allow",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      await host.sendTurn({
        threadId: qThread.id,
        text: "[delay:80]First turn",
      });
      await host.enqueueFollowUp({
        threadId: qThread.id,
        text: "Restrictive queued turn",
        providerId: "custom-astra",
        modelOverride: "custom-model-1",
        effort: "low",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "deny",
            destructive: "deny",
            admin: "deny",
          },
        },
      });
      await waitUntil(() =>
        dispatchedDriverInputs.some((i) =>
          i.prompt.includes("Restrictive queued turn"),
        ),
      );
      const drainedInput = dispatchedDriverInputs.find((i) =>
        i.prompt.includes("Restrictive queued turn"),
      )!;
      assert.equal(drainedInput.model, "custom-model-1");
      assert.equal(drainedInput.effort, "low");
      assert.equal(
        drainedInput.executionPolicy.workspaceAuthority.external_effect,
        "deny",
      );

      // Verify durable queued input is NOT discarded when markOffline causes transient UNAUTHENTICATED
      const { thread: offlineQThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "fake",
      });
      await host.sendTurn({
        threadId: offlineQThread.id,
        text: "[delay:60]Run before offline",
      });
      await host.enqueueFollowUp({
        threadId: offlineQThread.id,
        text: "Survive offline drain",
      });
      await registry.markOffline("ws-astra");
      await new Promise((r) => setTimeout(r, 120));
      const snapOfflineQ = await host.getThreadSnapshot(offlineQThread.id);
      assert.equal(snapOfflineQ.queuedInputs.length, 1);
      assert.equal(snapOfflineQ.queuedInputs[0]!.status, "queued");

      // Reconnect and verify P1 #1 boot reconciliation propagation on already-completed turn
      await registry.connectPaired({
        id: "ws-astra",
        name: "Astra WS",
        baseUrl,
        token: "oe_user_astra",
        installationId: "inst-astra",
        memberId: "mem-astra",
      });
      const { thread: bootThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "fake",
      });
      const bootTurn = await host.sendTurn({
        threadId: bootThread.id,
        text: "Quick done",
      });
      await waitUntil(() =>
        events.some(
          (e) => e.kind === "turn_completed" && e.turnId === bootTurn.turnId,
        ),
      );
      await store.logToolIntent({
        id: "te-boot-prop-1",
        threadId: bootThread.id,
        turnId: bootTurn.turnId!,
        workspaceConnectionId: "ws-astra",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "external_effect",
        retryKey: "rk-boot-prop-1",
        inputSummary: {},
        status: "dispatched",
      });
      await host.reconcileOnBoot({
        verifyDispatchedTool: async () => ({
          status: "unknown_outcome",
          errorMessage: "Receipt missing on restart",
        }),
      });
      const bootSnap = await host.getThreadSnapshot(bootThread.id);
      assert.equal(bootSnap.turns[0]!.status, "unknown_outcome");
      assert.equal(bootSnap.thread.status, "unknown_outcome");
      assert.ok(
        events.some(
          (e) =>
            e.kind === "turn_unknown_outcome" &&
            e.turnId === bootTurn.turnId &&
            e.payload.reconciledOnBoot === true,
        ),
      );

      // --- P1 #2: Repeated crash/boot reconciliation when te is already unknown_outcome on a completed turn converges idempotently ---
      const { thread: preUoThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "fake",
      });
      const preUoTurn = await host.sendTurn({
        threadId: preUoThread.id,
        text: "Complete before orphan unknown_outcome",
      });
      await waitUntil(() =>
        events.some(
          (e) => e.kind === "turn_completed" && e.turnId === preUoTurn.turnId,
        ),
      );
      await store.logToolIntent({
        id: "te-already-uo-1",
        threadId: preUoThread.id,
        turnId: preUoTurn.turnId!,
        workspaceConnectionId: "ws-astra",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "external_effect",
        retryKey: "rk-already-uo-1",
        inputSummary: {},
        status: "unknown_outcome",
      });
      let auditCallsForAlreadyUo = 0;
      await host.reconcileOnBoot({
        verifyDispatchedTool: async () => {
          auditCallsForAlreadyUo += 1;
          return { status: "succeeded" };
        },
      });
      assert.equal(
        auditCallsForAlreadyUo,
        0,
        "Already unknown_outcome rows must propagate without re-reconciling via audit",
      );
      const preUoSnap = await host.getThreadSnapshot(preUoThread.id);
      assert.equal(preUoSnap.turns[0]!.status, "unknown_outcome");
      assert.equal(preUoSnap.thread.status, "unknown_outcome");
      // Second reconcileOnBoot is an idempotent no-op
      const evCountAfterFirstBoot = events.length;
      await host.reconcileOnBoot();
      assert.equal(events.length, evCountAfterFirstBoot);

      // --- P1 #1: finishProjectedTurn escalates to unknown_outcome and skips queued drain when tool_executions is uncertain ---
      const { thread: projUoThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "fake",
      });
      await host.beginProjectedTurn({
        threadId: projUoThread.id,
        turnId: "proj-turn-uo-1",
        prompt: "Projected run with uncertain tool",
      });
      await store.logToolIntent({
        id: "te-proj-dispatched-1",
        threadId: projUoThread.id,
        turnId: "proj-turn-uo-1",
        workspaceConnectionId: "ws-astra",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "external_effect",
        retryKey: "rk-proj-disp-1",
        inputSummary: {},
        status: "dispatched",
      });
      await host.enqueueFollowUp({
        threadId: projUoThread.id,
        text: "Queued behind uncertain projected turn",
      });
      await host.finishProjectedTurn({
        threadId: projUoThread.id,
        turnId: "proj-turn-uo-1",
        status: "completed",
        finalText: "Claimed completed despite dispatched mutation",
      });
      await new Promise((r) => setTimeout(r, 40));
      const projUoSnap = await host.getThreadSnapshot(projUoThread.id);
      assert.equal(projUoSnap.turns.length, 1);
      assert.equal(projUoSnap.turns[0]!.status, "unknown_outcome");
      assert.equal(projUoSnap.thread.status, "unknown_outcome");
      assert.equal(projUoSnap.queuedInputs.length, 1);
      assert.equal(projUoSnap.queuedInputs[0]!.status, "queued");

      // --- P2 #5: Permanent queue rejection emits queued_input_cancelled (never turnless turn_failed) ---
      const folder2 = path.join(appDataDir, "granted-2");
      fs.mkdirSync(folder2, { recursive: true });
      host.setGrantedFolders([folder2]);
      const { thread: permRejThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "custom-astra",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: folder2 },
        confirmEscalation: true,
      });
      const turnPermBase = await host.sendTurn({
        threadId: permRejThread.id,
        text: "Active folder-read turn",
      });
      await host.enqueueFollowUp({
        threadId: permRejThread.id,
        text: "Queued folder-read follow-up",
      });
      // Simulate thread dropping to business profile while folder-read follow-up was queued
      await store.updateThreadEnvironment({
        threadId: permRejThread.id,
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        environmentConfig: { providerId: "custom-astra" },
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      } as never);
      // Complete turn via interrupt? Wait: interrupt drains queued input after terminalizing turn!
      const evCountBeforeRej = events.length;
      await host.interrupt(permRejThread.id);
      await waitUntil(() =>
        events
          .slice(evCountBeforeRej)
          .some((e) => e.kind === "queued_input_cancelled"),
      );
      const newEvents = events.slice(evCountBeforeRej);
      const cancelEv = newEvents.find(
        (e): e is Extract<ThreadEvent, { kind: "queued_input_cancelled" }> =>
          e.kind === "queued_input_cancelled",
      )!;
      assert.equal(cancelEv.payload.reason, "rejected");
      assert.equal(cancelEv.payload.errorCode, "POLICY_DENIED");
      assert.equal(
        newEvents.some((e) => e.kind === "turn_failed" && !e.turnId),
        false,
        "Permanent queue rejection must NOT emit turnless turn_failed",
      );
      const rejSnap = await host.getThreadSnapshot(permRejThread.id);
      assert.equal(rejSnap.queuedInputs.length, 0);
      assert.equal(rejSnap.turns[0]!.id, turnPermBase.turnId);

      // --- P1 Lifecycle Decoupling: sendTurn / interrupt / resolveInteraction succeed even when getThreadSnapshot throws PAYLOAD_TOO_LARGE ---
      const { thread: bigThread } = await host.createThread({
        workspaceConnectionId: "ws-astra",
        providerId: "fake",
      });
      const bigPayload = "X".repeat(25_000);
      for (let i = 0; i < 180; i++) {
        await store.createInteraction({
          id: `ix-big-life-${i}`,
          threadId: bigThread.id,
          turnId: null,
          kind: "desktop_confirmation",
          title: `Big pending ${i}`,
          payload: { bigPayload, idx: i },
        });
      }
      await assert.rejects(
        () => host.getThreadSnapshot(bigThread.id),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "PAYLOAD_TOO_LARGE",
      );
      // Lifecycle calls MUST still succeed cleanly!
      const lifeTurn = await host.sendTurn({
        threadId: bigThread.id,
        text: "[delay:40]Run on oversized-snapshot thread",
      });
      assert.equal(lifeTurn.queued, false);
      const intrBig = await host.interrupt(bigThread.id);
      assert.equal(intrBig.interrupted, true);
      assert.equal(host.activeTurnsCount, 0);
    } finally {
      await host.close();
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("Stage 3: enforces session (providerId, model, effort) parity, applySelection vs clean restart without resumeRemoteSessionId, provider-switch clearing, queued follow-up isolation, and live/replay/snapshot turn equivalence", async () => {
    const dir = makeTempDir("oe-host-stage3-");
    const dbPath = path.join(dir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const events: ThreadEvent[] = [];

    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: [{ id: "mem-s3", name: "Alice", role: "owner" }],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const connRegistry = new WorkspaceConnectionRegistry({ store });
    await connRegistry.connectPaired({
      id: "ws-s3",
      name: "Stage 3 WS",
      baseUrl,
      token: "tok",
      installationId: "inst-s3",
      memberId: "mem-s3",
    });

    const startCalls: Array<{
      providerId: string;
      sessionId: string;
      remoteSessionId: string | null | undefined;
      fallbackHistorySummary: string | null | undefined;
      model: string | null | undefined;
      effort: string | null | undefined;
    }> = [];
    const sendCalls: Array<{
      providerId: string;
      turnId: string;
      model: string | null | undefined;
      effort: string | null | undefined;
    }> = [];
    const applySelectionCalls: Array<{
      providerId: string;
      model: string | null;
      effort: string | null;
      applied: boolean;
    }> = [];

    const makeTestProvider = (
      id: string,
      opts?: { readonly resetRequiresRestart?: boolean },
    ): ProviderDriver => {
      const inner = new FakeDriver({
        id,
        chunkDelayMs: 5,
      });
      return {
        capabilities: inner.capabilities,
        probe: (rp, op) => inner.probe(rp, op),
        startOrResumeSession: async (params, emit) => {
          startCalls.push({
            providerId: id,
            sessionId: params.sessionId,
            remoteSessionId: params.remoteSessionId,
            fallbackHistorySummary: params.fallbackHistorySummary,
            model: params.model,
            effort: params.effort,
          });
          const handle = await inner.startOrResumeSession(params, emit);
          return {
            get sessionId() {
              return handle.sessionId;
            },
            get remoteSessionId() {
              return handle.remoteSessionId;
            },
            get providerVersion() {
              return handle.providerVersion;
            },
            sendTurn: async (input) => {
              sendCalls.push({
                providerId: id,
                turnId: input.turnId,
                model: input.model,
                effort: input.effort,
              });
              return handle.sendTurn(input);
            },
            interrupt: () => handle.interrupt(),
            resolveInteraction: (iid, res) =>
              handle.resolveInteraction(iid, res),
            applySelection: async (sel) => {
              const applied =
                opts?.resetRequiresRestart && sel.model === null
                  ? false
                  : true;
              applySelectionCalls.push({
                providerId: id,
                model: sel.model,
                effort: sel.effort,
                applied,
              });
              return applied;
            },
            close: () => handle.close(),
          };
        },
      };
    };

    const host = new ThreadHost({
      store,
      appDataDir: dir,
      resolvedPath: process.env["PATH"] ?? "",
      drivers: [
        makeTestProvider("codex", { resetRequiresRestart: true }),
        makeTestProvider("claude"),
      ],
      defaultProviderId: "codex",
      connectionRegistry: connRegistry,
      hooks: {
        onThreadEvent: (ev) => events.push(ev),
      },
    });

    try {
      // 1. Create thread & send Turn 1 with explicit codex model/effort
      const created = await host.createAndSend({
        clientRequestId: "cr-s3-1",
        workspaceConnectionId: "ws-s3",
        text: "[delay:5]Turn 1 codex",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "medium",
      });
      const tid = created.thread.id;
      assert.equal(created.snapshot.turns[0]!.providerId, "codex");
      assert.equal(created.snapshot.turns[0]!.model, "gpt-5.4");
      assert.equal(created.snapshot.turns[0]!.effort, "medium");

      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === tid &&
            e.turnId === created.sendResult.turnId &&
            e.kind === "turn_completed",
        ),
      );
      assert.equal(startCalls.length, 1);

      // 2. Turn 2 with identical selection reuses warm session (no applySelection call)
      const t2 = await host.sendTurn({
        threadId: tid,
        text: "[delay:5]Turn 2 reuse",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "medium",
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === tid &&
            e.turnId === t2.turnId &&
            e.kind === "turn_completed",
        ),
      );
      assert.equal(startCalls.length, 1);
      assert.equal(applySelectionCalls.length, 0);

      // 3. Turn 3 changes model & effort on same provider -> applySelection returns true, reuses session & updates SQLite
      const t3 = await host.sendTurn({
        threadId: tid,
        text: "[delay:5]Turn 3 in-place selection",
        providerId: "codex",
        model: "gpt-5.3-codex",
        effort: "high",
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === tid &&
            e.turnId === t3.turnId &&
            e.kind === "turn_completed",
        ),
      );
      assert.equal(startCalls.length, 1);
      assert.equal(applySelectionCalls.length, 1);
      assert.deepEqual(applySelectionCalls[0], {
        providerId: "codex",
        model: "gpt-5.3-codex",
        effort: "high",
        applied: true,
      });
      const sessionsAfterInPlace = await store.listProviderSessions(tid);
      assert.equal(sessionsAfterInPlace[0]!.model, "gpt-5.3-codex");
      assert.equal(sessionsAfterInPlace[0]!.effort, "high");

      // 4. Turn 4 resets model back to null (default) -> applySelection returns false,
      // forcing clean restart WITHOUT resumeRemoteSessionId + with fallbackHistorySummary
      const t4 = await host.sendTurn({
        threadId: tid,
        text: "[delay:5]Turn 4 reset to default",
        providerId: "codex",
        model: null,
        effort: null,
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === tid &&
            e.turnId === t4.turnId &&
            e.kind === "turn_completed",
        ),
      );
      assert.equal(startCalls.length, 2);
      assert.equal(startCalls[1]!.providerId, "codex");
      assert.equal(startCalls[1]!.remoteSessionId, null);
      assert.ok(startCalls[1]!.fallbackHistorySummary);
      assert.equal(startCalls[1]!.model, null);
      assert.equal(startCalls[1]!.effort, null);

      // 5. Turn 5 sets explicit model & effort on codex again, then Turn 6 switches to claude
      // with model: undefined, effort: undefined -> stale codex model/effort MUST clear to null
      const t5 = await host.sendTurn({
        threadId: tid,
        text: "[delay:5]Turn 5 explicit gpt-5.4",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "high",
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === tid &&
            e.turnId === t5.turnId &&
            e.kind === "turn_completed",
        ),
      );

      const t6 = await host.sendTurn({
        threadId: tid,
        text: "[delay:40]Turn 6 switch to claude",
        providerId: "claude",
      });
      const summaryAfterSwitch = await store.getThread(tid);
      assert.equal(summaryAfterSwitch?.providerId, "claude");
      assert.equal(summaryAfterSwitch?.model, null);
      assert.equal(summaryAfterSwitch?.effort, null);

      // 6. While Turn 6 (claude) is running, enqueue follow-up targeting codex + gpt-5.3-codex + low.
      // Verify active thread summary stays on claude/null/null until Turn 6 completes and follow-up drains.
      const q7 = await host.enqueueFollowUp({
        threadId: tid,
        text: "[delay:5]Turn 7 queued codex follow-up",
        providerId: "codex",
        modelOverride: "gpt-5.3-codex",
        effort: "low",
      });
      assert.equal(q7.queued, true);
      const summaryWhileQueued = await store.getThread(tid);
      assert.equal(summaryWhileQueued?.providerId, "claude");
      assert.equal(summaryWhileQueued?.model, null);
      assert.equal(summaryWhileQueued?.effort, null);

      await waitUntil(() => {
        const accepted = events.filter(
          (e) => e.threadId === tid && e.kind === "turn_accepted",
        );
        return (
          accepted.length >= 7 &&
          events.filter(
            (e) => e.threadId === tid && e.kind === "turn_completed",
          ).length >= 7
        );
      });

      const claudeStart = startCalls.find((s) => s.providerId === "claude")!;
      assert.equal(claudeStart.remoteSessionId, null);
      assert.equal(claudeStart.model, null);
      assert.equal(claudeStart.effort, null);

      const send6 = sendCalls.find((s) => s.turnId === t6.turnId)!;
      assert.equal(send6.providerId, "claude");
      assert.equal(send6.model, null);
      assert.equal(send6.effort, null);

      const finalSnapshot = await store.getThreadSnapshot(tid);
      assert.ok(finalSnapshot);
      const replayPage = await store.listThreadEventsAfter(tid, 0, 200);
      const liveAcceptedTurns = events
        .filter((e) => e.threadId === tid && e.kind === "turn_accepted")
        .map((e) => (e.payload as { turn: { id: string; providerId?: string | null; model?: string | null; effort?: string | null; triggerKind: string } }).turn);
      const replayAcceptedTurns = replayPage.events
        .filter((e) => e.kind === "turn_accepted")
        .map((e) => (e.payload as { turn: { id: string; providerId?: string | null; model?: string | null; effort?: string | null; triggerKind: string } }).turn);

      assert.deepEqual(
        liveAcceptedTurns.map((t) => ({
          id: t.id,
          providerId: t.providerId,
          model: t.model,
          effort: t.effort,
          triggerKind: t.triggerKind,
        })),
        replayAcceptedTurns.map((t) => ({
          id: t.id,
          providerId: t.providerId,
          model: t.model,
          effort: t.effort,
          triggerKind: t.triggerKind,
        })),
      );
      assert.deepEqual(
        finalSnapshot.turns.map((t) => ({
          id: t.id,
          providerId: t.providerId,
          model: t.model,
          effort: t.effort,
          triggerKind: t.triggerKind,
        })),
        liveAcceptedTurns.map((t) => ({
          id: t.id,
          providerId: t.providerId,
          model: t.model,
          effort: t.effort,
          triggerKind: t.triggerKind,
        })),
      );

      const queuedDrainedTurn = finalSnapshot.turns[6]!;
      assert.equal(queuedDrainedTurn.providerId, "codex");
      assert.equal(queuedDrainedTurn.model, "gpt-5.3-codex");
      assert.equal(queuedDrainedTurn.effort, "low");
      assert.equal(queuedDrainedTurn.triggerKind, "queued_follow_up");

      // 7. updateEnvironment preserves effort alongside providerId & model
      const grantedDir = path.join(dir, "granted-s3");
      fs.mkdirSync(grantedDir, { recursive: true });
      host.setGrantedFolders([grantedDir]);
      const envUpdated = await host.updateEnvironment({
        threadId: tid,
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: grantedDir },
        confirmEscalation: true,
      });
      assert.equal(envUpdated.thread.providerId, "codex");
      assert.equal(envUpdated.thread.model, "gpt-5.3-codex");
      assert.equal(envUpdated.thread.effort, "low");

      // 8. Same-provider queued follow-up resetting modelOverride=null and effort=null clears prior selection
      const t8 = await host.sendTurn({
        threadId: tid,
        text: "[delay:40]Active explicit turn",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "high",
      });
      assert.equal(t8.queued, false);
      const q9 = await host.enqueueFollowUp({
        threadId: tid,
        text: "[delay:5]Same-provider queued reset to Default",
        providerId: "codex",
        modelOverride: null,
        effort: null,
      });
      assert.equal(q9.queued, true);
      await waitUntil(
        () =>
          events.filter(
            (e) => e.threadId === tid && e.kind === "turn_completed",
          ).length >= 9,
      );
      const afterResetSnap = await store.getThreadSnapshot(tid);
      const drainedResetTurn = afterResetSnap.turns[8]!;
      assert.equal(drainedResetTurn.triggerKind, "queued_follow_up");
      assert.equal(drainedResetTurn.providerId, "codex");
      assert.equal(drainedResetTurn.model, null);
      assert.equal(drainedResetTurn.effort, null);
    } finally {
      await host.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("Stage 3 PR#53: queued follow-ups distinguish omitted selections from explicit resets, preserve partial overrides, support migrated v9/v10 rows, and tag thread_updated with triggerKind", async () => {
    const dir = makeTempDir("oe-host-qpres-");
    const dbPath = path.join(dir, "threads.db");
    const events: ThreadEvent[] = [];

    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: [{ id: "mem-qp", name: "Alice", role: "owner" }],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const sendRecordings: Array<{
      providerId: string;
      turnId: string;
      model: string | null | undefined;
      effort: string | null | undefined;
    }> = [];

    const makeProvider = (id: string): ProviderDriver => {
      const inner = new FakeDriver({ id, chunkDelayMs: 10 });
      return {
        capabilities: inner.capabilities,
        probe: (rp, op) => inner.probe(rp, op),
        startOrResumeSession: async (params, emit) => {
          const handle = await inner.startOrResumeSession(params, emit);
          return {
            get sessionId() {
              return handle.sessionId;
            },
            get remoteSessionId() {
              return handle.remoteSessionId;
            },
            get providerVersion() {
              return handle.providerVersion;
            },
            sendTurn: async (input) => {
              sendRecordings.push({
                providerId: id,
                turnId: input.turnId,
                model: input.model,
                effort: input.effort,
              });
              return handle.sendTurn(input);
            },
            interrupt: () => handle.interrupt(),
            resolveInteraction: (iid, res) =>
              handle.resolveInteraction(iid, res),
            applySelection: (sel) => handle.applySelection!(sel),
            close: () => handle.close(),
          };
        },
      };
    };

    const store1 = await ThreadStore.open({ dbPath });
    const connRegistry1 = new WorkspaceConnectionRegistry({ store: store1 });
    await connRegistry1.connectPaired({
      id: "ws-qp",
      name: "Stage 3 QP",
      baseUrl,
      token: "tok",
      installationId: "inst-qp",
      memberId: "mem-qp",
    });

    const host1 = new ThreadHost({
      store: store1,
      appDataDir: dir,
      resolvedPath: process.env["PATH"] ?? "",
      drivers: [makeProvider("codex"), makeProvider("claude")],
      defaultProviderId: "codex",
      connectionRegistry: connRegistry1,
      hooks: { onThreadEvent: (ev) => events.push(ev) },
    });

    let legacyThreadId = "";
    try {
      // 1. Omitted { threadId, text } preserves (codex, gpt-5.4, high)
      const created = await host1.createAndSend({
        clientRequestId: "cr-qp-1",
        workspaceConnectionId: "ws-qp",
        text: "[delay:45]Turn 1 non-default codex gpt-5.4 high",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "high",
      });
      const tid = created.thread.id;

      const qOmitted = await host1.sendTurn({
        threadId: tid,
        text: "[delay:10]Turn 2 omitted selections",
      });
      assert.equal(qOmitted.queued, true);

      // 2. Explicit modelOverride: null with omitted effort & providerId resets model only, preserves effort
      const qResetModelOnly = await host1.enqueueFollowUp({
        threadId: tid,
        text: "[delay:10]Turn 3 explicit model=null, omitted effort",
        modelOverride: null,
      });
      assert.equal(qResetModelOnly.queued, true);

      // 3a. Partial override: { effort: "low" } with omitted model & providerId preserves model=null, sets effort="low"
      const qPartialEffort = await host1.enqueueFollowUp({
        threadId: tid,
        text: "[delay:10]Turn 4 partial effort=low",
        effort: "low",
      });
      assert.equal(qPartialEffort.queued, true);

      // 3b. Partial override: { providerId: "claude" } with omitted model/effort clears stale codex effort="low"
      const qPartialProvider = await host1.enqueueFollowUp({
        threadId: tid,
        text: "[delay:10]Turn 5 partial provider=claude",
        providerId: "claude",
      });
      assert.equal(qPartialProvider.queued, true);

      await waitUntil(
        () =>
          events.filter(
            (e) => e.threadId === tid && e.kind === "turn_completed",
          ).length >= 5,
        8_000,
      );

      const snap = await store1.getThreadSnapshot(tid);
      assert.equal(snap.turns.length, 5);

      const t2 = snap.turns[1]!;
      assert.equal(t2.triggerKind, "queued_follow_up");
      assert.equal(t2.providerId, "codex");
      assert.equal(t2.model, "gpt-5.4");
      assert.equal(t2.effort, "high");

      const t3 = snap.turns[2]!;
      assert.equal(t3.triggerKind, "queued_follow_up");
      assert.equal(t3.providerId, "codex");
      assert.equal(t3.model, null);
      assert.equal(t3.effort, "high");

      const t4 = snap.turns[3]!;
      assert.equal(t4.triggerKind, "queued_follow_up");
      assert.equal(t4.providerId, "codex");
      assert.equal(t4.model, null);
      assert.equal(t4.effort, "low");

      const t5 = snap.turns[4]!;
      assert.equal(t5.triggerKind, "queued_follow_up");
      assert.equal(t5.providerId, "claude");
      assert.equal(t5.model, null);
      assert.equal(t5.effort, null);

      const send2 = sendRecordings.find((s) => s.turnId === t2.id)!;
      assert.equal(send2.providerId, "codex");
      assert.equal(send2.model, "gpt-5.4");
      assert.equal(send2.effort, "high");

      const send3 = sendRecordings.find((s) => s.turnId === t3.id)!;
      assert.equal(send3.providerId, "codex");
      assert.equal(send3.model, null);
      assert.equal(send3.effort, "high");

      // Verify thread_updated emitted by queued follow-up metadata changes carries triggerKind: "queued_follow_up"
      const queuedThreadUpdated = events.filter(
        (e): e is Extract<ThreadEvent, { kind: "thread_updated" }> =>
          e.threadId === tid &&
          e.kind === "thread_updated" &&
          e.payload.triggerKind === "queued_follow_up",
      );
      assert.ok(
        queuedThreadUpdated.length >= 3,
        "Expected thread_updated events for queued follow-up metadata updates to carry triggerKind='queued_follow_up'",
      );

      // Prepare thread for pre-v11 migrated queued_inputs drain test (codex, o3, high)
      const createdLegacy = await host1.createAndSend({
        clientRequestId: "cr-qp-legacy",
        workspaceConnectionId: "ws-qp",
        text: "[delay:10]Legacy base turn",
        providerId: "codex",
        model: "o3",
        effort: "high",
      });
      legacyThreadId = createdLegacy.thread.id;
      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === legacyThreadId && e.kind === "turn_completed",
        ),
      );
    } finally {
      await host1.close();
      await store1.close();
    }

    // 4. Simulate pre-v11 DB with queued_inputs rows before v11 migration & drain after reopen
    const raw = new DatabaseSync(dbPath);
    raw.exec("ALTER TABLE queued_inputs DROP COLUMN provider_specified;");
    raw.exec("ALTER TABLE queued_inputs DROP COLUMN model_specified;");
    raw.exec("ALTER TABLE queued_inputs DROP COLUMN effort_specified;");
    raw.exec("DELETE FROM schema_migrations WHERE version IN (11, 15);");
    const now = new Date().toISOString();
    // Row 1: pre-v11 same provider ('codex') with NULL model_override/effort -> inherits ('o3', 'high')
    raw
      .prepare(
        `INSERT INTO queued_inputs
         (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, execution_policy_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', NULL, 'codex', NULL, NULL, 'queued', ?, ?)`,
      )
      .run(
        "qi-v10-same-provider",
        legacyThreadId,
        1,
        "[delay:10]Drained v10 same provider omitted model/effort",
        now,
        now,
      );
    // Row 2: pre-v11 non-null model_override -> preserves override while inheriting effort
    raw
      .prepare(
        `INSERT INTO queued_inputs
         (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, execution_policy_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', 'gpt-5.3-codex', 'codex', NULL, NULL, 'queued', ?, ?)`,
      )
      .run(
        "qi-v10-model",
        legacyThreadId,
        2,
        "[delay:10]Drained v10 model override",
        now,
        now,
      );
    // Row 3: pre-v11 different provider ('claude') with NULL model_override/effort -> switches to claude driver
    raw
      .prepare(
        `INSERT INTO queued_inputs
         (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, execution_policy_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', NULL, 'claude', NULL, NULL, 'queued', ?, ?)`,
      )
      .run(
        "qi-v10-switch-claude",
        legacyThreadId,
        3,
        "[delay:10]Drained v10 switch to claude",
        now,
        now,
      );
    raw.close();

    const store2 = await ThreadStore.open({ dbPath });
    const connRegistry2 = new WorkspaceConnectionRegistry({ store: store2 });
    await connRegistry2.connectPaired({
      id: "ws-qp",
      name: "Stage 3 QP",
      baseUrl,
      token: "tok",
      installationId: "inst-qp",
      memberId: "mem-qp",
    });
    const events2: ThreadEvent[] = [];
    const host2 = new ThreadHost({
      store: store2,
      appDataDir: dir,
      resolvedPath: process.env["PATH"] ?? "",
      drivers: [makeProvider("codex"), makeProvider("claude")],
      defaultProviderId: "codex",
      connectionRegistry: connRegistry2,
      hooks: { onThreadEvent: (ev) => events2.push(ev) },
    });

    try {
      const triggerTurn = await host2.sendTurn({
        threadId: legacyThreadId,
        text: "[delay:15]Trigger drain after v11 migration",
      });
      assert.equal(triggerTurn.queued, false);

      await waitUntil(() =>
        events2.some(
          (e) =>
            e.threadId === legacyThreadId &&
            e.turnId === triggerTurn.turnId &&
            e.kind === "turn_completed",
        ),
      );
      await new Promise((r) => setTimeout(r, 50));
      // Pre-v15 queued inputs have NULL originating revision so they pause until explicitly retargeted
      assert.equal((await store2.getThreadSnapshot(legacyThreadId)).turns.length, 2);

      for (const qiId of ["qi-v10-same-provider", "qi-v10-model", "qi-v10-switch-claude"]) {
        await host2.retargetQueuedInput({
          threadId: legacyThreadId,
          inputId: qiId,
        });
      }

      await waitUntil(
        () =>
          events2.filter(
            (e) =>
              e.threadId === legacyThreadId && e.kind === "turn_completed",
          ).length >= 4,
        8_000,
      );

      const legacySnap = await store2.getThreadSnapshot(legacyThreadId);
      assert.equal(legacySnap.turns.length, 5);
      // Turn 2 (index 2): qi-v10-same-provider -> inherits (codex, o3, high) instead of resetting
      assert.equal(legacySnap.turns[2]!.triggerKind, "queued_follow_up");
      assert.equal(legacySnap.turns[2]!.providerId, "codex");
      assert.equal(legacySnap.turns[2]!.model, "o3");
      assert.equal(legacySnap.turns[2]!.effort, "high");
      // Turn 3 (index 3): qi-v10-model -> preserves gpt-5.3-codex while inheriting effort="high"
      assert.equal(legacySnap.turns[3]!.triggerKind, "queued_follow_up");
      assert.equal(legacySnap.turns[3]!.providerId, "codex");
      assert.equal(legacySnap.turns[3]!.model, "gpt-5.3-codex");
      assert.equal(legacySnap.turns[3]!.effort, "high");
      // Turn 4 (index 4): qi-v10-switch-claude -> switches to actual claude driver and clears model/effort
      assert.equal(legacySnap.turns[4]!.triggerKind, "queued_follow_up");
      assert.equal(legacySnap.turns[4]!.providerId, "claude");
      assert.equal(legacySnap.turns[4]!.model, null);
      assert.equal(legacySnap.turns[4]!.effort, null);

      const sendSameProvider = sendRecordings.find(
        (s) => s.turnId === legacySnap.turns[2]!.id,
      )!;
      assert.equal(sendSameProvider.providerId, "codex");
      assert.equal(sendSameProvider.model, "o3");
      assert.equal(sendSameProvider.effort, "high");

      const sendSwitchedClaude = sendRecordings.find(
        (s) => s.turnId === legacySnap.turns[4]!.id,
      )!;
      assert.equal(sendSwitchedClaude.providerId, "claude");
      assert.equal(sendSwitchedClaude.model, null);
      assert.equal(sendSwitchedClaude.effort, null);
    } finally {
      await host2.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store2.close();
    }
  });

  it("M1C: enforces workspace-scoped folder grants, revokes checkouts and active sessions on grant removal, and supports repo RPCs + environmentSelection", async () => {
    const appDataDir = makeTempDir("oe-m1c-th-");
    const ws1RepoParent = fs.realpathSync(makeTempDir("oe-m1c-ws1-"));
    const ws2RepoParent = fs.realpathSync(makeTempDir("oe-m1c-ws2-"));

    const git = (cwd: string, ...args: string[]): string =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          GIT_TERMINAL_PROMPT: "0",
        },
      }).trim();

    const repo1 = path.join(ws1RepoParent, "owneverything");
    fs.mkdirSync(repo1, { recursive: true });
    git(repo1, "init", "-b", "main");
    fs.writeFileSync(path.join(repo1, "README.md"), "# repo1\n");
    git(repo1, "add", "README.md");
    git(repo1, "commit", "-m", "init");
    git(repo1, "remote", "add", "origin", "https://github.com/OwnEverythingAI/owneverything.git");

    const repo2 = path.join(ws2RepoParent, "other-repo");
    fs.mkdirSync(repo2, { recursive: true });
    git(repo2, "init", "-b", "main");
    fs.writeFileSync(path.join(repo2, "README.md"), "# repo2\n");
    git(repo2, "add", "README.md");
    git(repo2, "commit", "-m", "init");

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const sockets = new Set<Socket>();
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/actions") {
        const auth = req.headers.authorization ?? "";
        const memberId = auth.includes("tok-ws1") ? "mem-1" : "mem-2";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId,
              role: "owner",
              organizationId: "org-m1c",
              tokenId: `tid-${memberId}`,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    await registry.connectPaired({
      id: "ws-1",
      name: "Workspace 1",
      baseUrl,
      token: "oe_user_tok-ws1",
      installationId: "inst-1",
      memberId: "mem-1",
    });
    await registry.connectPaired({
      id: "ws-2",
      name: "Workspace 2",
      baseUrl,
      token: "oe_user_tok-ws2",
      installationId: "inst-2",
      memberId: "mem-2",
    });

    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [withReferenceRepoSupport(new FakeDriver({ chunkDelayMs: 60 }))],
      connectionRegistry: registry,
      grantedFolders: [ws1RepoParent, ws2RepoParent],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-1", memberId: "mem-1", path: ws1RepoParent },
        { workspaceConnectionId: "ws-2", memberId: "mem-2", path: ws2RepoParent },
      ],
      ghExecFileFn: async (_file, args) => {
        if (args[0] === "auth") {
          return {
            code: 0,
            stdout: "Logged in to github.com account octocat (keyring)",
            stderr: "",
          };
        }
        if (args[0] === "repo" && args[1] === "list") {
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                nameWithOwner: "OwnEverythingAI/owneverything-cloud",
                url: "https://github.com/OwnEverythingAI/owneverything-cloud",
                isPrivate: true,
                defaultBranchRef: { name: "main" },
              },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "repo" && args[1] === "clone") {
          const dest = args[3]!;
          fs.mkdirSync(dest, { recursive: true });
          git(dest, "init", "-b", "main");
          fs.writeFileSync(path.join(dest, "README.md"), "# cloud\n");
          git(dest, "add", "README.md");
          git(dest, "commit", "-m", "init");
          git(dest, "remote", "add", "origin", "https://github.com/OwnEverythingAI/owneverything-cloud.git");
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unknown" };
      },
      hooks: {
        onThreadEvent: (ev) => events.push(ev),
      },
    });

    try {
      // 1. Cross-workspace grant isolation: ws-1 cannot register ws-2's folder
      await assert.rejects(
        () =>
          host.registerLocalRepository({
            workspaceConnectionId: "ws-1",
            folderPath: repo2,
          }),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
      );

      // 2. Register repo1 in ws-1, probe/list/clone via gh
      const reg1 = await host.registerLocalRepository({
        workspaceConnectionId: "ws-1",
        folderPath: repo1,
      });
      assert.ok(reg1.repository && reg1.checkout);
      assert.equal(reg1.repository.shortTag, "oe");

      const probe = await host.ghProbe();
      assert.equal(probe.authenticated, true);
      assert.equal(probe.username, "octocat");

      const ghRepos = await host.ghList({ org: "OwnEverythingAI" });
      assert.equal(ghRepos.repositories.length, 1);
      assert.equal(ghRepos.repositories[0]!.nameWithOwner, "OwnEverythingAI/owneverything-cloud");

      const cloned = await host.ghClone({
        workspaceConnectionId: "ws-1",
        ownerWithName: "OwnEverythingAI/owneverything-cloud",
        targetParentDir: ws1RepoParent,
      });
      assert.equal(cloned.repository.shortTag, "cloud");

      const listed = await host.listRepositories({ workspaceConnectionId: "ws-1" });
      assert.equal(listed.repositories.length, 2);

      const updatedRepo = await host.updateRepository({
        workspaceConnectionId: "ws-1",
        repositoryId: reg1.repository.id,
        shortTag: "oe-main",
      });
      assert.equal(updatedRepo.repository.shortTag, "oe-main");

      // 3. environmentSelection in draft.set/get, defaults.set/get, createAndSend (resolving primaryRepositoryId -> canonical path)
      const selection = {
        mode: "repos" as const,
        primaryRepositoryId: reg1.repository.id,
        worktree: true,
        branchName: "oe/sel-branch",
        referenceRepositoryIds: [cloned.repository.id],
      };
      const draftRes = await host.setComposeDraft({
        workspaceConnectionId: "ws-1",
        draftId: "draft-m1c",
        text: "hello",
        environmentSelection: selection,
      });
      assert.equal(draftRes.draft.folderPath, repo1);
      assert.equal(draftRes.draft.environmentKind, "git-worktree");
      assert.deepEqual(draftRes.draft.environmentSelection, selection);

      const defaultsRes = await host.setComposerDefaults({
        workspaceConnectionId: "ws-1",
        environmentSelection: selection,
      });
      assert.equal(defaultsRes.defaults.folderPath, repo1);
      assert.deepEqual(defaultsRes.defaults.environmentSelection, selection);

      // Cross-workspace createAndSend using ws-1's repositoryId in ws-2 MUST fail closed!
      await assert.rejects(
        () =>
          host.createAndSend({
            clientRequestId: "req-cross-ws",
            workspaceConnectionId: "ws-2",
            text: "Should fail",
            capabilityProfile: "code-execution",
            environmentSelection: selection,
            confirmEscalation: true,
          }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "NOT_FOUND",
      );

      // Valid createAndSend with environmentSelection (no explicit folderPath) resolves repo1 & creates repo-scoped worktree
      const created = await host.createAndSend({
        clientRequestId: "req-m1c-1",
        workspaceConnectionId: "ws-1",
        draftId: "draft-m1c",
        text: "[chunks:Working on repo1][delay:250]",
        capabilityProfile: "code-execution",
        environmentSelection: selection,
        confirmEscalation: true,
      });
      assert.equal(created.thread.environmentKind, "git-worktree");
      assert.equal(created.thread.environmentConfig["repoDir"], repo1);
      assert.equal(created.thread.environmentConfig["repositoryId"], reg1.repository.id);
      assert.ok(
        String(created.thread.environmentConfig["cwd"]).endsWith(
          path.join("worktrees", created.thread.id, reg1.repository.id),
        ),
      );

      // 4. Revoking ws-1's grant aborts active turn and marks ws-1's checkouts as grant_revoked (while ws-2 remains untouched)
      await waitUntil(() => host.activeTurnsCount === 1);
      await host.setGrantedFolders([], [
        { workspaceConnectionId: "ws-2", memberId: "mem-2", path: ws2RepoParent },
      ]);

      await waitUntil(
        () =>
          events.some(
            (e) => e.threadId === created.thread.id && e.kind === "turn_failed",
          ) && host.activeTurnsCount === 0,
      );

      const postRevokeRepos = await store.listWorkspaceRepositories("ws-1", "mem-1");
      assert.equal(postRevokeRepos.length, 2);
      for (const r of postRevokeRepos) {
        assert.equal(r.activeCheckout, null);
        assert.equal(r.checkouts[0]?.validationState, "grant_revoked");
      }

      // defaults.get falls back to workspace-only when remembered repository grant was revoked
      const postRevokeDefaults = await host.getComposerDefaults("ws-1");
      assert.equal(postRevokeDefaults.defaults.environmentKind, "workspace-only");
      assert.equal(postRevokeDefaults.defaults.folderPath, null);
      assert.equal(postRevokeDefaults.defaults.environmentSelection, null);
      assert.ok(postRevokeDefaults.defaults.folderStaleReason);

      // Restore grant -> checkout becomes valid again & removeCheckout works
      await host.setGrantedFolders([], [
        { workspaceConnectionId: "ws-1", memberId: "mem-1", path: ws1RepoParent },
        { workspaceConnectionId: "ws-2", memberId: "mem-2", path: ws2RepoParent },
      ]);
      const restoredRepos = await host.listRepositories({ workspaceConnectionId: "ws-1" });
      assert.equal(
        restoredRepos.repositories.every((r) => r.activeCheckout?.validationState === "valid"),
        true,
      );

      await host.removeRepositoryCheckout({
        workspaceConnectionId: "ws-1",
        checkoutId: cloned.checkout.id,
      });
      const afterRemove = await host.listRepositories({ workspaceConnectionId: "ws-1" });
      const cloudEntry = afterRemove.repositories.find((r) => r.repository.id === cloned.repository.id);
      assert.equal(cloudEntry?.checkouts.length, 0);

      // 5. Failed createAndSend before DB commit cleans up newly created worktree and branch
      const origCreateAndAccept = store.createThreadAndAcceptTurn.bind(store);
      store.createThreadAndAcceptTurn = async () => {
        throw new Error("simulated DB failure before commit");
      };
      try {
        await assert.rejects(
          () =>
            host.createAndSend({
              clientRequestId: "req-m1c-fail-cleanup",
              workspaceConnectionId: "ws-1",
              text: "Should clean up worktree + branch",
              capabilityProfile: "code-execution",
              environmentKind: "git-worktree",
              environmentConfig: {
                repoDir: repo1,
                branchName: "oe/should-be-cleaned-up",
                repositoryId: reg1.repository!.id,
              },
              confirmEscalation: true,
            }),
          /simulated DB failure/,
        );
      } finally {
        store.createThreadAndAcceptTurn = origCreateAndAccept;
      }
      const branchesAfterFail = git(repo1, "branch", "--list", "oe/should-be-cleaned-up");
      assert.equal(branchesAfterFail, "");
    } finally {
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("M3A: enforces Traps 1-3 (spawnChild draft isolation, immutable environment revisions & A->B->A non-reuse, 0-primary + fail-closed multi-root, all-root eviction, resume redaction, child git/worktree/archive isolation & aggregatedWaitingCount)", async () => {
    const appDataDir = makeTempDir("oe-m3a-app-");
    const ws1Root = fs.realpathSync(makeTempDir("oe-m3a-ws1-"));
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          GIT_TERMINAL_PROMPT: "0",
        },
      }).trim();
    const repoA = path.join(ws1Root, "repo-a");
    const repoB = path.join(ws1Root, "repo-b");
    const repoRef = path.join(ws1Root, "repo-ref");
    for (const [dir, tag] of [
      [repoA, "repo-a"],
      [repoB, "repo-b"],
      [repoRef, "repo-ref"],
    ] as const) {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, "init", "-b", "main");
      fs.writeFileSync(path.join(dir, "README.md"), `# ${tag}\n`);
      git(dir, "add", "README.md");
      git(dir, "commit", "-m", "init");
    }

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const sockets = new Set<Socket>();
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-m3a",
              role: "owner",
              organizationId: "org-m3a",
              tokenId: "tid-m3a",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    await registry.connectPaired({
      id: "ws-m3a",
      name: "M3A Workspace",
      baseUrl,
      token: "oe_user_tok-m3a",
      installationId: "inst-m3a",
      memberId: "mem-m3a",
    });

    const startCalls: Array<{
      remoteSessionId?: string | null | undefined;
      fallbackHistorySummary?: string | null | undefined;
      cwd: string;
    }> = [];
    const baseDriver = new FakeDriver({ chunkDelayMs: 10 });
    const origStart = baseDriver.startOrResumeSession.bind(baseDriver);
    baseDriver.startOrResumeSession = async (p, emit) => {
      startCalls.push({
        remoteSessionId: p.remoteSessionId,
        fallbackHistorySummary: p.fallbackHistorySummary,
        cwd: p.cwd,
      });
      return origStart(p, emit);
    };

    const noRefDriver = new FakeDriver({ chunkDelayMs: 5 });
    const noRefCapsDriver = {
      id: "byok",
      capabilities: {
        ...noRefDriver.capabilities,
        id: "byok",
        displayName: "BYOK No-Ref",
        supportsReferenceRepos: false,
      },
      probe: noRefDriver.probe.bind(noRefDriver),
      startOrResumeSession: noRefDriver.startOrResumeSession.bind(noRefDriver),
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [withReferenceRepoSupport(baseDriver), noRefCapsDriver],
      defaultProviderId: "fake",
      connectionRegistry: registry,
      grantedFolders: [ws1Root],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-m3a", memberId: "mem-m3a", path: ws1Root },
      ],
    });

    try {
      const regA = await host.registerLocalRepository({
        workspaceConnectionId: "ws-m3a",
        folderPath: repoA,
      });
      const regB = await host.registerLocalRepository({
        workspaceConnectionId: "ws-m3a",
        folderPath: repoB,
      });
      const regRef = await host.registerLocalRepository({
        workspaceConnectionId: "ws-m3a",
        folderPath: repoRef,
      });
      assert.ok(regA.repository && regB.repository && regRef.repository);

      // Seed compose draft and composer defaults BEFORE spawnChildThread
      await host.setComposeDraft({
        workspaceConnectionId: "ws-m3a",
        draftId: "draft-m3a",
        text: "Draft text that MUST survive child spawn",
        attachments: [],
      });
      await host.setComposerDefaults({
        workspaceConnectionId: "ws-m3a",
        providerId: "fake",
        environmentKind: "workspace-only",
      });

      // Trap 1: Parent + spawnChildThread preserves drafts/defaults, rejects 2-level nesting & full-access, exposes listChildren/attachRecord
      const parentRes = await host.createThread({
        title: "Parent Business Thread",
        workspaceConnectionId: "ws-m3a",
      });
      const childRes = await host.spawnChildThread({
        parentThreadId: parentRes.thread.id,
        spec: {
          clientRequestId: "req-spawn-child-1",
          title: "Child Coding Subthread",
          prompt: "[script:permission]",
          providerId: "fake",
          repositoryId: regA.repository.id,
          useWorktree: true,
          referenceRepositoryIds: [regRef.repository.id],
          localApprovalMode: "standard",
          linkedRecords: [
            {
              module: "crm",
              entity: "deal",
              recordId: "deal-p1",
              label: "Deal P1",
              linkRole: "primary",
            },
          ],
        },
        confirmEscalation: true,
      });
      assert.equal(childRes.thread.parentThreadId, parentRes.thread.id);

      const draftAfterSpawn = await host.getComposeDraft("ws-m3a");
      assert.equal(
        draftAfterSpawn.draft?.text,
        "Draft text that MUST survive child spawn",
      );
      const defaultsAfterSpawn = await host.getComposerDefaults("ws-m3a");
      assert.equal(defaultsAfterSpawn.defaults.environmentKind, "workspace-only");

      const childrenRes = await host.listChildren({
        parentThreadId: parentRes.thread.id,
      });
      assert.equal(childrenRes.children.length, 1);
      assert.equal(childrenRes.children[0]!.id, childRes.thread.id);

      // Child waiting approval bubbles up to parent ThreadSummary.aggregatedWaitingCount & childCount
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(childRes.thread.id);
        return s.turns[0]?.status === "waiting_interaction" && s.interactions.length === 1;
      });
      const parentDuringWait = (
        await host.listThreads({ workspaceConnectionId: "ws-m3a" })
      ).find((t) => t.id === parentRes.thread.id)!;
      assert.equal(parentDuringWait.childCount, 1);
      assert.equal(parentDuringWait.aggregatedWaitingCount, 1);

      // 1-level max nesting check
      await assert.rejects(
        () =>
          host.spawnChildThread({
            parentThreadId: childRes.thread.id,
            spec: {
              clientRequestId: "req-spawn-grandchild",
              title: "Grandchild",
              prompt: "nope",
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // Reject localApprovalMode === "full-access" on spawnChildThread
      await assert.rejects(
        () =>
          host.spawnChildThread({
            parentThreadId: parentRes.thread.id,
            spec: {
              clientRequestId: "req-spawn-full-access",
              title: "Full Access Child",
              prompt: "nope",
              localApprovalMode: "full-access" as unknown as "standard",
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "POLICY_DENIED",
      );

      // attachRecord preserves pre-existing 'primary' and adds 'linked'
      await host.attachRecord({
        threadId: childRes.thread.id,
        module: "crm",
        entity: "deal",
        recordId: "deal-l1",
        label: "Deal L1",
        linkRole: "linked",
      });
      await host.attachRecord({
        threadId: childRes.thread.id,
        module: "crm",
        entity: "deal",
        recordId: "deal-p1",
        label: "Deal P1",
        linkRole: "referenced",
      });
      const childSnapWithRecords = await host.getThreadSnapshot(childRes.thread.id);
      const roleMap = new Map(
        childSnapWithRecords.records.map((r) => [r.recordId, r.linkRole]),
      );
      assert.equal(roleMap.get("deal-p1"), "primary");
      assert.equal(roleMap.get("deal-l1"), "linked");

      // Resolve child permission & verify aggregatedWaitingCount drops back to 0
      await host.resolveInteraction({
        threadId: childRes.thread.id,
        interactionId: childSnapWithRecords.interactions[0]!.id,
        decision: "approve",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(childRes.thread.id);
        return s.turns[0]?.status === "completed";
      });
      const parentAfterResolve = (
        await host.listThreads({ workspaceConnectionId: "ws-m3a" })
      ).find((t) => t.id === parentRes.thread.id)!;
      assert.equal(parentAfterResolve.aggregatedWaitingCount, 0);

      // Child git & worktree RPCs work directly with child threadId
      const childWorktreeDir = String(
        childSnapWithRecords.thread.environmentConfig["cwd"],
      );
      assert.ok(fs.existsSync(childWorktreeDir));
      fs.writeFileSync(path.join(childWorktreeDir, "README.md"), "# modified\n");
      const statusRes = await host.gitStatus({ threadId: childRes.thread.id });
      assert.ok(statusRes.files.some((f) => f.path === "README.md"));
      const diffRes = await host.gitDiff({
        threadId: childRes.thread.id,
        filePath: "README.md",
      });
      assert.ok(
        diffRes.files.some((f) => f.path === "README.md" && f.additions >= 1),
      );
      await host.gitStage({
        threadId: childRes.thread.id,
        filePaths: ["README.md"],
      });
      await host.gitUnstage({
        threadId: childRes.thread.id,
        filePaths: ["README.md"],
      });
      await host.gitRevertFile({
        threadId: childRes.thread.id,
        filePath: "README.md",
      });
      const inspectRes = await host.inspectWorktree({
        threadId: childRes.thread.id,
      });
      assert.equal(inspectRes.exists, true);

      // Archiving parent leaves child unarchived and child worktree intact
      await host.archiveThread(parentRes.thread.id, true, {
        removeWorktree: true,
      });
      const childAfterParentArchive = await host.getThreadSnapshot(
        childRes.thread.id,
      );
      assert.equal(childAfterParentArchive.thread.archivedAt, null);
      assert.ok(fs.existsSync(childWorktreeDir));
      await host.removeWorktree({ threadId: childRes.thread.id });
      assert.equal(fs.existsSync(childWorktreeDir), false);

      // Trap 2: Immutable revisions & A->B->A non-reuse + resume history redaction + all-root eviction
      const revThread = await host.createThread({
        title: "Trap 2 Revision Thread",
        workspaceConnectionId: "ws-m3a",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoA },
        confirmEscalation: true,
      });
      const rev1Id = revThread.thread.activeEnvironmentRevisionId!;
      await host.sendTurn({
        threadId: revThread.thread.id,
        text: "[chunks:Secret code alpha]",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(revThread.thread.id);
        return s.turns[0]?.status === "completed";
      });
      const s1Snap = await host.getThreadSnapshot(revThread.thread.id);
      assert.equal(s1Snap.providerSessions[0]!.environmentRevisionId, rev1Id);

      // A -> B -> A must allocate 3 distinct revisions & retire session 1 so next turn starts fresh (remoteSessionId === null)
      const toB = await host.updateEnvironment({
        threadId: revThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoB },
        confirmEscalation: true,
      });
      const rev2Id = toB.thread.activeEnvironmentRevisionId!;
      assert.notEqual(rev2Id, rev1Id);
      const backToA = await host.updateEnvironment({
        threadId: revThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoA },
        confirmEscalation: true,
      });
      const rev3Id = backToA.thread.activeEnvironmentRevisionId!;
      assert.notEqual(rev3Id, rev1Id);
      assert.notEqual(rev3Id, rev2Id);

      const callsBeforeTurn2 = startCalls.length;
      await host.sendTurn({
        threadId: revThread.thread.id,
        text: "[chunks:Turn after A->B->A]",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(revThread.thread.id);
        return s.turns.length === 2 && s.turns[1]?.status === "completed";
      });
      assert.equal(startCalls[callsBeforeTurn2]!.remoteSessionId ?? null, null);
      // Dropping repoB across revision history omits fallbackHistorySummary
      assert.equal(
        startCalls[callsBeforeTurn2]!.fallbackHistorySummary ?? null,
        null,
      );
      const s2Snap = await host.getThreadSnapshot(revThread.thread.id);
      const newestSess = s2Snap.providerSessions[s2Snap.providerSessions.length - 1]!;
      assert.equal(newestSess.environmentRevisionId, rev3Id);

      // Trap 3: 0-primary + reference repos resolves deterministically + scratch cwd outside grantedFolders
      // AND fail-closed checks (>1 primary, overlap, rw on reference, 0-primary w/ 0 refs, !supportsReferenceRepos)
      const zeroPrim = await host.createThread({
        title: "Zero Primary Reference Thread",
        workspaceConnectionId: "ws-m3a",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: null,
          worktree: false,
          referenceRepositoryIds: [regRef.repository.id],
        },
        confirmEscalation: true,
      });
      assert.equal(zeroPrim.thread.environmentKind, "granted-folder");
      assert.equal(zeroPrim.thread.executionPolicy.capabilityProfile, "folder-read");
      assert.equal(zeroPrim.thread.executionPolicy.localApprovalMode, "standard");
      await host.sendTurn({
        threadId: zeroPrim.thread.id,
        text: "[chunks:Zero primary completed]",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(zeroPrim.thread.id);
        return s.turns[0]?.status === "completed";
      });

      // Revoking reference repo folder grant evicts active session on zeroPrim!
      await host.setGrantedFolders([repoA, repoB], [
        { workspaceConnectionId: "ws-m3a", memberId: "mem-m3a", path: repoA },
        { workspaceConnectionId: "ws-m3a", memberId: "mem-m3a", path: repoB },
      ]);
      const snapAfterRefRevoke = await host.getThreadSnapshot(zeroPrim.thread.id);
      assert.ok(
        snapAfterRefRevoke.providerSessions.every((ps) => ps.status === "closed"),
        "Revoking reference root grant must evict active sessions",
      );

      // Restore ws1Root grant for fail-closed validation checks
      await host.setGrantedFolders([ws1Root], [
        { workspaceConnectionId: "ws-m3a", memberId: "mem-m3a", path: ws1Root },
      ]);

      // Fail-closed: >1 primary root in explicit roots
      await assert.rejects(
        () =>
          host.createThread({
            title: "Two Primaries",
            workspaceConnectionId: "ws-m3a",
            environmentConfig: {
              roots: [
                { role: "primary", rootPath: repoA },
                { role: "primary", rootPath: repoB },
              ],
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // Fail-closed: rw on reference root
      await assert.rejects(
        () =>
          host.createThread({
            title: "RW Reference",
            workspaceConnectionId: "ws-m3a",
            environmentConfig: {
              roots: [{ role: "reference", access: "rw", rootPath: repoRef }],
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // Fail-closed: overlapping primary + reference repository
      await assert.rejects(
        () =>
          host.createThread({
            title: "Overlapping Primary & Ref",
            workspaceConnectionId: "ws-m3a",
            environmentSelection: {
              mode: "repos",
              primaryRepositoryId: regA.repository!.id,
              worktree: false,
              referenceRepositoryIds: [regA.repository!.id],
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // Fail-closed: 0-primary with 0 reference repos
      await assert.rejects(
        () =>
          host.createThread({
            title: "Zero Primary Zero Ref",
            workspaceConnectionId: "ws-m3a",
            environmentConfig: {
              zeroPrimary: true,
              referenceRepositoryIds: [],
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // Fail-closed: !driver.capabilities.supportsReferenceRepos (byok)
      await assert.rejects(
        () =>
          host.createThread({
            title: "BYOK with Reference Repo",
            workspaceConnectionId: "ws-m3a",
            providerId: "byok",
            environmentSelection: {
              mode: "repos",
              primaryRepositoryId: null,
              worktree: false,
              referenceRepositoryIds: [regRef.repository!.id],
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "UNSUPPORTED_PROFILE",
      );
    } finally {
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("M4A: enforces setLead, setResolution lifecycle with parent updates, and spawnBatch (ADR 0096 gate, full-access rejection, bounded concurrency, same-checkout serialization, idempotent replay, partial failure preservation, and draft/defaults isolation)", async () => {
    const appDataDir = makeTempDir("oe-m4a-app-");
    const ws1Root = fs.realpathSync(makeTempDir("oe-m4a-ws1-"));
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          GIT_TERMINAL_PROMPT: "0",
        },
      }).trim();
    const repoA = path.join(ws1Root, "repo-a");
    const repoB = path.join(ws1Root, "repo-b");
    for (const [dir, tag] of [
      [repoA, "repo-a"],
      [repoB, "repo-b"],
    ] as const) {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, "init", "-b", "main");
      fs.writeFileSync(path.join(dir, "README.md"), `# ${tag}\n`);
      git(dir, "add", "README.md");
      git(dir, "commit", "-m", "init");
    }

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const sockets = new Set<Socket>();
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-m4a",
              role: "owner",
              organizationId: "org-m4a",
              tokenId: "tid-m4a",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    await registry.connectPaired({
      id: "ws-m4a",
      name: "M4A Workspace",
      baseUrl,
      token: "oe_user_tok-m4a",
      installationId: "inst-m4a",
      memberId: "mem-m4a",
    });

    const emittedEvents: ThreadEvent[] = [];
    const notifications: ThreadNotificationEvent[] = [];
    const baseDriver = new FakeDriver({ chunkDelayMs: 80 });

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [withReferenceRepoSupport(baseDriver)],
      defaultProviderId: "fake",
      connectionRegistry: registry,
      grantedFolders: [ws1Root],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-m4a", memberId: "mem-m4a", path: ws1Root },
      ],
      hooks: {
        onThreadEvent: (ev) => emittedEvents.push(ev),
        onThreadNotification: (n) => notifications.push(n),
      },
    });

    try {
      const regA = await host.registerLocalRepository({
        workspaceConnectionId: "ws-m4a",
        folderPath: repoA,
      });
      const regB = await host.registerLocalRepository({
        workspaceConnectionId: "ws-m4a",
        folderPath: repoB,
      });
      assert.ok(regA.repository && regB.repository);

      // Seed compose draft and composer defaults BEFORE spawnBatch
      await host.setComposeDraft({
        workspaceConnectionId: "ws-m4a",
        draftId: "draft-m4a",
        text: "Unsent draft MUST stay untouched across spawnBatch",
        attachments: [],
      });
      await host.setComposerDefaults({
        workspaceConnectionId: "ws-m4a",
        providerId: "fake",
        environmentKind: "workspace-only",
      });

      const leadParent = await host.createThread({
        title: "Lead Coordinator Thread",
        workspaceConnectionId: "ws-m4a",
      });
      assert.equal(leadParent.thread.isLead, false);
      assert.equal(leadParent.thread.resolutionState, "open");

      // 1. thread.setLead toggles isLead and emits thread_updated
      const ledOn = await host.setThreadLead({
        threadId: leadParent.thread.id,
        isLead: true,
      });
      assert.equal(ledOn.thread.isLead, true);
      assert.ok(
        emittedEvents.some(
          (e) =>
            e.threadId === leadParent.thread.id &&
            e.kind === "thread_updated" &&
            e.payload.thread.isLead === true,
        ),
      );

      // 2. ADR 0096 gate: confirmEscalation !== true rejects spawnBatch without spawning children
      await assert.rejects(
        () =>
          host.spawnBatch({
            parentThreadId: leadParent.thread.id,
            idempotencyKey: "batch-unconfirmed",
            specs: [
              {
                clientRequestId: "unconfirmed-1",
                title: "Should Not Spawn",
                prompt: "nope",
              },
            ],
            confirmEscalation: false,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );

      // 3. full-access rejection upfront across all specs
      await assert.rejects(
        () =>
          host.spawnBatch({
            parentThreadId: leadParent.thread.id,
            idempotencyKey: "batch-full-access",
            specs: [
              {
                clientRequestId: "fa-ok",
                title: "Normal Child",
                prompt: "ok",
              },
              {
                clientRequestId: "fa-bad",
                title: "Full Access Child",
                prompt: "danger",
                localApprovalMode: "full-access" as unknown as "standard",
              },
            ],
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "POLICY_DENIED",
      );
      assert.equal(
        (await host.listChildren({ parentThreadId: leadParent.thread.id }))
          .children.length,
        0,
      );

      // 4. Bounded concurrency (clamped to maxConcurrency=2) + same-checkout serialization
      const origCreateAndAccept = store.createThreadAndAcceptTurn.bind(store);
      let activeCreateCalls = 0;
      let maxActiveCreateCalls = 0;
      const traceEvents: Array<{ title: string; phase: "enter" | "exit" }> = [];
      let totalCreateCalls = 0;

      store.createThreadAndAcceptTurn = async (params) => {
        totalCreateCalls += 1;
        activeCreateCalls += 1;
        maxActiveCreateCalls = Math.max(maxActiveCreateCalls, activeCreateCalls);
        const label = params.title ?? params.id;
        traceEvents.push({ title: label, phase: "enter" });
        await new Promise((r) => setTimeout(r, 150));
        try {
          return await origCreateAndAccept(params);
        } finally {
          traceEvents.push({ title: label, phase: "exit" });
          activeCreateCalls -= 1;
        }
      };

      let batch1Res: Awaited<ReturnType<ThreadHost["spawnBatch"]>>;
      try {
        batch1Res = await host.spawnBatch({
          parentThreadId: leadParent.thread.id,
          idempotencyKey: "batch-concurrency-1",
          maxConcurrency: 2,
          confirmEscalation: true,
          specs: [
            {
              clientRequestId: "c-same-1",
              title: "SameCheckout-1",
              prompt: "[chunks:Same checkout 1 done]",
              repositoryId: regA.repository.id,
              useWorktree: false,
            },
            {
              clientRequestId: "c-same-2",
              title: "SameCheckout-2",
              prompt: "[chunks:Same checkout 2 done]",
              repositoryId: regA.repository.id,
              useWorktree: false,
            },
            {
              clientRequestId: "c-ws-1",
              title: "WorkspaceOnly-1",
              prompt: "[chunks:Workspace 1 done]",
            },
            {
              clientRequestId: "c-wt-1",
              title: "Worktree-B",
              prompt: "[chunks:Worktree B done]",
              repositoryId: regB.repository.id,
              useWorktree: true,
            },
          ],
        });
      } finally {
        store.createThreadAndAcceptTurn = origCreateAndAccept;
      }

      assert.equal(batch1Res.batch.status, "launching");
      assert.equal(batch1Res.batch.maxConcurrency, 2);
      assert.equal(batch1Res.children.length, 4);
      assert.equal(batch1Res.batch.childThreadIds.length, 4);
      assert.ok(
        maxActiveCreateCalls <= 2,
        `Expected maxConcurrency <= 2, saw ${maxActiveCreateCalls}`,
      );
      assert.equal(
        maxActiveCreateCalls,
        2,
        `Expected parallel slots to reach 2, saw ${maxActiveCreateCalls}`,
      );

      // SameCheckout-1 must exit before SameCheckout-2 enters (no overlapping writes on same checkout)
      const sc1ExitIdx = traceEvents.findIndex(
        (e) => e.title === "SameCheckout-1" && e.phase === "exit",
      );
      const sc2EnterIdx = traceEvents.findIndex(
        (e) => e.title === "SameCheckout-2" && e.phase === "enter",
      );
      assert.ok(
        sc1ExitIdx !== -1 && sc2EnterIdx !== -1 && sc1ExitIdx < sc2EnterIdx,
        "Same-checkout non-worktree specs must run strictly sequentially",
      );

      // Draft and composer defaults remain untouched
      const draftAfterBatch = await host.getComposeDraft("ws-m4a");
      assert.equal(
        draftAfterBatch.draft?.text,
        "Unsent draft MUST stay untouched across spawnBatch",
      );
      const defaultsAfterBatch = await host.getComposerDefaults("ws-m4a");
      assert.equal(defaultsAfterBatch.defaults.environmentKind, "workspace-only");

      // 5. Idempotent replay by idempotencyKey returns persisted batch + existing children without re-spawning
      const callsBeforeReplay = totalCreateCalls;
      store.createThreadAndAcceptTurn = async (params) => {
        totalCreateCalls += 1;
        return origCreateAndAccept(params);
      };
      let replayRes: Awaited<ReturnType<ThreadHost["spawnBatch"]>>;
      try {
        replayRes = await host.spawnBatch({
          parentThreadId: leadParent.thread.id,
          idempotencyKey: "batch-concurrency-1",
          maxConcurrency: 4,
          confirmEscalation: true,
          specs: [
            {
              clientRequestId: "c-same-1",
              title: "SameCheckout-1",
              prompt: "[chunks:Same checkout 1 done]",
              repositoryId: regA.repository.id,
              useWorktree: false,
            },
            {
              clientRequestId: "c-same-2",
              title: "SameCheckout-2",
              prompt: "[chunks:Same checkout 2 done]",
              repositoryId: regA.repository.id,
              useWorktree: false,
            },
            {
              clientRequestId: "c-ws-1",
              title: "WorkspaceOnly-1",
              prompt: "[chunks:Workspace 1 done]",
            },
            {
              clientRequestId: "c-wt-1",
              title: "Worktree-B",
              prompt: "[chunks:Worktree B done]",
              repositoryId: regB.repository.id,
              useWorktree: true,
            },
          ],
        });
        await assert.rejects(
          () =>
            host.spawnBatch({
              parentThreadId: leadParent.thread.id,
              idempotencyKey: "batch-concurrency-1",
              confirmEscalation: true,
              specs: [
                {
                  clientRequestId: "c-same-1",
                  title: "Mutated Spec",
                  prompt: "different",
                },
              ],
            }),
          (err: unknown) =>
            err instanceof SidecarRpcError && err.code === "CONFLICT",
        );
      } finally {
        store.createThreadAndAcceptTurn = origCreateAndAccept;
      }
      assert.equal(totalCreateCalls, callsBeforeReplay);
      assert.equal(replayRes.batch.id, batch1Res.batch.id);
      assert.equal(replayRes.children.length, 4);
      assert.ok(replayRes.children.every((c) => c.idempotentHit === true));

      // Wait for batch1 background worker to settle & children to finish turns
      await host.waitForBatchSettled(batch1Res.batch.id);
      const settledBatch1 = (
        await store.listDelegationBatches(leadParent.thread.id)
      ).find((b) => b.id === batch1Res.batch.id);
      assert.equal(settledBatch1?.status, "completed");
      for (const child of batch1Res.children) {
        const s = await host.getThreadSnapshot(child.thread.id);
        assert.equal(s.turns[0]?.status, "completed");
      }

      // 6. setLead rejects child subthread
      const firstChildId = batch1Res.children[0]!.thread.id;
      await assert.rejects(
        () => host.setThreadLead({ threadId: firstChildId, isLead: true }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // 7. 1-level nesting max: spawnBatch rejects child parentThreadId
      await assert.rejects(
        () =>
          host.spawnBatch({
            parentThreadId: firstChildId,
            idempotencyKey: "batch-grandchild",
            specs: [
              {
                clientRequestId: "gc-1",
                title: "Grandchild",
                prompt: "nope",
              },
            ],
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // 8. thread.setResolution lifecycle: resolved -> reopened -> resolved + childOutcome + parent events/notifications
      const notifBeforeResolution = notifications.length;
      const evBeforeResolution = emittedEvents.length;
      const resolvedChild = await host.setThreadResolution({
        threadId: firstChildId,
        resolutionState: "resolved",
        outcome: {
          summary: "Fixed migration and added tests",
          artifacts: ["commit:deadbeef", "file:sqlite-worker.ts"],
          decisions: ["Keep idempotent PRAGMA guard"],
          blockers: [],
          nextActions: ["Merge PR"],
        },
      });
      assert.equal(resolvedChild.thread.resolutionState, "resolved");
      assert.equal(
        resolvedChild.thread.childOutcome?.summary,
        "Fixed migration and added tests",
      );
      assert.ok(
        emittedEvents
          .slice(evBeforeResolution)
          .some(
            (e) =>
              e.threadId === leadParent.thread.id &&
              e.kind === "thread_updated",
          ),
        "Expected parent thread_updated event when child resolved",
      );
      assert.ok(
        notifications
          .slice(notifBeforeResolution)
          .some(
            (n) =>
              n.threadId === leadParent.thread.id &&
              n.kind === "completed" &&
              n.body.includes("resolved"),
          ),
        "Expected parent notification when child resolved",
      );

      const reopenedChild = await host.setThreadResolution({
        threadId: firstChildId,
        resolutionState: "reopened",
        outcome: {
          blockers: ["Follow-up edge case reported"],
        },
      });
      assert.equal(reopenedChild.thread.resolutionState, "reopened");
      assert.equal(
        reopenedChild.thread.childOutcome?.resolutionState,
        "reopened",
      );
      assert.deepEqual(reopenedChild.thread.childOutcome?.blockers, [
        "Follow-up edge case reported",
      ]);
      assert.ok(
        notifications.some(
          (n) =>
            n.threadId === leadParent.thread.id &&
            n.kind === "attention" &&
            n.body.includes("reopened"),
        ),
      );

      const reResolvedChild = await host.setThreadResolution({
        threadId: firstChildId,
        resolutionState: "resolved",
        outcome: {
          summary: "Resolved edge case",
          blockers: [],
        },
      });
      assert.equal(reResolvedChild.thread.resolutionState, "resolved");
      assert.equal(
        reResolvedChild.thread.childOutcome?.summary,
        "Resolved edge case",
      );

      // 9. Partial failure preservation: 1 failing spec preserves completed children & persists status="partial"
      const partialRes = await host.spawnBatch({
        parentThreadId: leadParent.thread.id,
        idempotencyKey: "batch-partial-1",
        maxConcurrency: 99, // clamped to 4
        confirmEscalation: true,
        specs: [
          {
            clientRequestId: "partial-ok-1",
            title: "Partial OK 1",
            prompt: "[chunks:Partial 1 ok]",
          },
          {
            clientRequestId: "partial-bad",
            title: "Partial Bad Repo",
            prompt: "Should fail because repo missing",
            repositoryId: "wrep_does_not_exist",
            useWorktree: false,
          },
          {
            clientRequestId: "partial-ok-2",
            title: "Partial OK 2",
            prompt: "[chunks:Partial 2 ok]",
          },
        ],
      });
      assert.equal(partialRes.batch.maxConcurrency, 4);
      assert.equal(partialRes.batch.status, "launching");
      assert.equal(partialRes.children.length, 2);
      assert.equal(partialRes.batch.childThreadIds.length, 2);

      await host.waitForBatchSettled(partialRes.batch.id);
      const settledPartial = (
        await store.listDelegationBatches(leadParent.thread.id)
      ).find((b) => b.id === partialRes.batch.id);
      assert.equal(settledPartial?.status, "partial");

      // Replay of partial batch returns the 2 preserved children without re-spawning
      const partialReplay = await host.spawnBatch({
        parentThreadId: leadParent.thread.id,
        idempotencyKey: "batch-partial-1",
        confirmEscalation: true,
        specs: [
          {
            clientRequestId: "partial-ok-1",
            title: "Partial OK 1",
            prompt: "[chunks:Partial 1 ok]",
          },
          {
            clientRequestId: "partial-bad",
            title: "Partial Bad Repo",
            prompt: "Should fail because repo missing",
            repositoryId: "wrep_does_not_exist",
            useWorktree: false,
          },
          {
            clientRequestId: "partial-ok-2",
            title: "Partial OK 2",
            prompt: "[chunks:Partial 2 ok]",
          },
        ],
      });
      assert.equal(partialReplay.batch.id, partialRes.batch.id);
      assert.equal(partialReplay.batch.status, "partial");
      assert.equal(partialReplay.children.length, 2);
      assert.ok(partialReplay.children.every((c) => c.idempotentHit === true));

      for (const child of partialRes.children) {
        await waitUntil(async () => {
          const s = await host.getThreadSnapshot(child.thread.id);
          return s.turns[0]?.status === "completed";
        });
      }
    } finally {
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("Gate 2 Challenger regression: updateEnvironment cleans up created worktree and branch when worktreePath overlaps an attached reference repository", async () => {
    const appDataDir = makeTempDir("oe-challenger-wt-leak-app-");
    const grantedDir = fs.realpathSync(makeTempDir("oe-challenger-wt-leak-ws-"));
    const repoA = path.join(grantedDir, "repo-a");
    const repoB = path.join(grantedDir, "repo-b");
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          GIT_TERMINAL_PROMPT: "0",
        },
      }).trim();

    for (const [dir, remote] of [
      [repoA, "https://github.com/acme/repo-a.git"],
      [repoB, "https://github.com/acme/repo-b.git"],
    ] as const) {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, "init", "-b", "main");
      fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
      git(dir, "add", ".");
      git(dir, "commit", "-m", "init");
      git(dir, "remote", "add", "origin", remote);
    }

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    await store.upsertConnection({
      id: "local",
      kind: "local",
      name: "Local",
      baseUrl: "http://127.0.0.1:1",
      installationId: "local",
      memberId: "m1",
      memberRole: "owner",
      generation: 1,
      status: "connected",
      updatedAt: new Date().toISOString(),
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [withReferenceRepoSupport(new FakeDriver())],
      grantedFolders: [grantedDir],
    });

    try {
      const regA = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoA,
      });
      const regB = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoB,
      });
      assert.ok(regA.repository && regB.repository);
      const th = await host.createThread({ workspaceConnectionId: "local" });
      const overlappingWtPath = path.join(repoB, "leaked-worktree");

      await assert.rejects(
        () =>
          host.updateEnvironment({
            threadId: th.thread.id,
            capabilityProfile: "code-execution",
            environmentKind: "git-worktree",
            environmentConfig: {
              repoDir: repoA,
              worktreePath: overlappingWtPath,
              branchName: "oe/leaked-overlap-branch",
            },
            environmentSelection: {
              mode: "repos",
              primaryRepositoryId: regA.repository!.id,
              worktree: true,
              referenceRepositoryIds: [regB.repository!.id],
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      assert.equal(
        fs.existsSync(overlappingWtPath),
        false,
        "Rejected updateEnvironment must not leak worktree directory inside reference repo",
      );
      const branches = git(repoA, "branch", "--list", "oe/leaked-overlap-branch");
      assert.equal(
        branches,
        "",
        "Rejected updateEnvironment must not leak git branch for unpersisted worktree",
      );
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("Gate 2 / Astra 6.3 repairs: canonical env conflicts, folder-read access='ro', undeclared ref driver, inspectRepo scoping, checkout removal eviction, pre-v15/epoch resume fencing, fallback redaction, queued revision fence + retargeting, and boot batch recovery", async () => {
    const appDataDir = makeTempDir("oe-astra-repairs-");
    const ws1Dir = path.join(appDataDir, "ws1");
    const ws2Dir = path.join(appDataDir, "ws2");
    const repoA = path.join(ws1Dir, "repo-a");
    const repoRef = path.join(ws1Dir, "repo-ref");
    const repo2 = path.join(ws2Dir, "repo-2");
    for (const r of [repoA, repoRef, repo2]) {
      fs.mkdirSync(r, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: r });
      execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: r });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: r });
      fs.writeFileSync(path.join(r, "README.md"), "# test\n");
      execFileSync("git", ["add", "."], { cwd: r });
      execFileSync("git", ["commit", "-m", "init"], { cwd: r });
    }

    const store = await ThreadStore.open({ dbPath: path.join(appDataDir, "threads.db") });
    const registry = new WorkspaceConnectionRegistry({ store });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: [{ id: "mem-r1", role: "owner" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    await registry.connectPaired({
      id: "ws-rep-1",
      name: "WS Rep 1",
      baseUrl,
      token: "tok-1",
      installationId: "inst-1",
      memberId: "mem-r1",
    });
    await registry.connectPaired({
      id: "ws-rep-2",
      name: "WS Rep 2",
      baseUrl,
      token: "tok-2",
      installationId: "inst-2",
      memberId: "mem-r2",
    });

    const startCalls: Array<{
      remoteSessionId?: string | null | undefined;
      fallbackHistorySummary?: string | null | undefined;
    }> = [];
    const baseFake = new FakeDriver({ chunkDelayMs: 5 });
    const refDriver = withReferenceRepoSupport(baseFake);
    const origStart = refDriver.startOrResumeSession;
    const trackedRefDriver: ProviderDriver = {
      ...refDriver,
      startOrResumeSession: async (p, emit) => {
        startCalls.push({
          remoteSessionId: p.remoteSessionId,
          fallbackHistorySummary: p.fallbackHistorySummary,
        });
        return origStart(p, emit);
      },
    };
    const undeclaredDriver = new FakeDriver({ id: "undeclared-ref", chunkDelayMs: 5 });

    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [trackedRefDriver, undeclaredDriver],
      defaultProviderId: "fake",
      connectionRegistry: registry,
      grantedFolders: [],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-rep-1", memberId: "mem-r1", path: ws1Dir },
        { workspaceConnectionId: "ws-rep-2", memberId: "mem-r2", path: ws2Dir },
      ],
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      const regA = await host.registerLocalRepository({
        workspaceConnectionId: "ws-rep-1",
        folderPath: repoA,
      });
      const regRef = await host.registerLocalRepository({
        workspaceConnectionId: "ws-rep-1",
        folderPath: repoRef,
      });
      assert.ok(regA.repository && regA.checkout && regRef.repository && regRef.checkout);

      // 1. Astra #1 & P2: reject conflicting raw fields & workspace-only + referenceRepos, require explicit supportsReferenceRepos === true
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "ws-rep-1",
            capabilityProfile: "code-execution",
            environmentKind: "granted-folder",
            environmentConfig: { cwd: repoRef },
            environmentSelection: {
              mode: "repos",
              primaryRepositoryId: regA.repository!.id,
              worktree: false,
              referenceRepositoryIds: [],
            },
            confirmEscalation: true,
          }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "ws-rep-1",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            environmentConfig: { referenceRepositoryIds: [regRef.repository!.id] },
          }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "ws-rep-1",
            providerId: "undeclared-ref",
            environmentSelection: {
              mode: "repos",
              primaryRepositoryId: null,
              worktree: false,
              referenceRepositoryIds: [regRef.repository!.id],
            },
            confirmEscalation: true,
          }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "UNSUPPORTED_PROFILE",
      );

      // folder-read primary root persists access='ro'
      const frThread = await host.createThread({
        workspaceConnectionId: "ws-rep-1",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoA },
        confirmEscalation: true,
      });
      assert.equal(frThread.thread.environmentRoots?.[0]?.access, "ro");

      // 2. Astra #2: git.inspectRepo requires workspaceConnectionId when scoped grants are active
      await assert.rejects(
        () => host.inspectRepo(repoA),
        (err: unknown) => err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
      );
      await assert.rejects(
        () => host.inspectRepo(repoA, { workspaceConnectionId: "ws-rep-2" }),
        (err: unknown) => err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
      );
      const inspectedOk = await host.inspectRepo(repoA, {
        workspaceConnectionId: "ws-rep-1",
      });
      assert.equal(inspectedOk.isGitRepo, true);

      // 3. Astra #5 & #6: localApprovalMode change omits fallback history; queued input pauses on ENVIRONMENT_CHANGED until retargetQueuedInput
      const qThread = await host.createAndSend({
        clientRequestId: "cr-astra-q1",
        workspaceConnectionId: "ws-rep-1",
        text: "[chunks:First slow][delay:120]",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoA },
        confirmEscalation: true,
      });
      const qQueued = await host.enqueueFollowUp({
        threadId: qThread.thread.id,
        text: "[chunks:Queued follow-up]",
      });
      assert.equal(qQueued.queued, true);
      await waitUntil(async () => {
        const snap = await host.getThreadSnapshot(qThread.thread.id);
        return (
          host.activeTurnsCount === 0 &&
          snap.turns.length === 2 &&
          snap.turns.every((t) => t.status === "completed")
        );
      });

      const updEnv = await host.updateEnvironment({
        threadId: qThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoRef },
        localApprovalMode: "accept-edits",
        confirmEscalation: true,
      });
      // Enqueue under repoRef revision, then switch back to repoA with localApprovalMode='standard'
      await store.enqueueInput({
        id: "qi-old-rev",
        threadId: qThread.thread.id,
        text: "[chunks:Old rev prompt]",
      });
      await host.updateEnvironment({
        threadId: qThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoA },
        localApprovalMode: "standard",
        confirmEscalation: true,
      });
      const turnsBeforeDrain = (await host.getThreadSnapshot(qThread.thread.id)).turns.length;
      const postEnvTurn = await host.sendTurn({
        threadId: qThread.thread.id,
        text: "[chunks:Trigger check]",
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === qThread.thread.id &&
            e.turnId === postEnvTurn.turnId &&
            e.kind === "turn_completed",
        ),
      );
      await new Promise((r) => setTimeout(r, 80));
      const snapWhilePaused = await host.getThreadSnapshot(qThread.thread.id);
      assert.equal(
        snapWhilePaused.turns.length,
        turnsBeforeDrain + 1,
        "Mismatched queued input must NOT execute under new environment without retargeting",
      );
      assert.ok(snapWhilePaused.queuedInputs.some((q) => q.id === "qi-old-rev"));
      // localApprovalMode changed accept-edits -> standard -> fallbackHistorySummary omitted
      assert.equal(startCalls[startCalls.length - 1]?.fallbackHistorySummary ?? null, null);
      assert.equal(updEnv.thread.id, qThread.thread.id);

      // Retarget qi-old-rev and watch it dispatch
      const retargeted = await host.retargetQueuedInput({
        threadId: qThread.thread.id,
        inputId: "qi-old-rev",
      });
      assert.equal(
        retargeted.queuedInput.originatingEnvironmentRevisionId,
        snapWhilePaused.thread.activeEnvironmentRevisionId,
      );
      await waitUntil(
        async () =>
          (await host.getThreadSnapshot(qThread.thread.id)).turns.length ===
          turnsBeforeDrain + 2,
      );

      // 4. Astra #3: removeRepositoryCheckout evicts active session + aborts turn + fails subsequent turn CHECKOUT_UNAVAILABLE
      const repoTurn = await host.createAndSend({
        clientRequestId: "cr-rm-chk",
        workspaceConnectionId: "ws-rep-1",
        text: "[chunks:Before removal][delay:250]",
        capabilityProfile: "code-execution",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regA.repository!.id,
          worktree: false,
          referenceRepositoryIds: [],
        },
        confirmEscalation: true,
      });
      await waitUntil(() => host.activeTurnsCount === 1);
      await host.removeRepositoryCheckout({
        workspaceConnectionId: "ws-rep-1",
        checkoutId: regA.checkout!.id,
      });
      await waitUntil(
        () =>
          events.some(
            (e) => e.threadId === repoTurn.thread.id && e.kind === "turn_failed",
          ) && host.activeTurnsCount === 0,
      );
      await assert.rejects(
        () =>
          host.sendTurn({
            threadId: repoTurn.thread.id,
            text: "Should fail after checkout removal",
          }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "CHECKOUT_UNAVAILABLE",
      );

      // 5. Astra #5: Pre-v15 session with connectionGeneration=null is never resumed
      const preV15Thread = await host.createThread({
        workspaceConnectionId: "ws-rep-1",
      });
      await store.upsertProviderSession({
        id: "ps-legacy-null-gen",
        threadId: preV15Thread.thread.id,
        providerId: "fake",
        providerVersion: "1.0",
        remoteSessionId: "legacy-remote-id",
        model: null,
        effort: null,
        configGeneration: 1,
        connectionGeneration: null,
        grantEpoch: 0,
        environmentRevisionId: preV15Thread.thread.activeEnvironmentRevisionId ?? null,
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: path.join(appDataDir, "scratch", preV15Thread.thread.id),
        status: "idle",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const countBeforeLegacy = startCalls.length;
      const legTurn = await host.sendTurn({
        threadId: preV15Thread.thread.id,
        text: "[chunks:Fresh session]",
      });
      await waitUntil(() =>
        events.some(
          (e) => e.threadId === preV15Thread.thread.id && e.turnId === legTurn.turnId && e.kind === "turn_completed",
        ),
      );
      assert.equal(startCalls[countBeforeLegacy]?.remoteSessionId ?? null, null);

      // 6. Astra #7: reconcileOnBoot finalizes stranded 'launching' delegation_batches
      const strandedBatch = await store.createOrGetDelegationBatch({
        parentThreadId: preV15Thread.thread.id,
        workspaceConnectionId: "ws-rep-1",
        memberId: "mem-r1",
        idempotencyKey: "stranded-boot-batch",
        childSpecs: [{ clientRequestId: "sb-1", title: "SB1", prompt: "go" }],
      });
      assert.equal(strandedBatch.batch.status, "launching");
      await host.reconcileOnBoot();
      const postBootBatches = await store.listDelegationBatches(preV15Thread.thread.id);
      assert.equal(postBootBatches[0]?.status, "failed");
    } finally {
      await host.close();
      await store.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("Gate 2 Challenger re-check regression: removeRepositoryCheckout clears remoteSessionId on evicted active session in SQLite", async () => {
    const appDataDir = makeTempDir("oe-challenger-rmchk-app-");
    const grantedDir = fs.realpathSync(makeTempDir("oe-challenger-rmchk-ws-"));
    const repoA = path.join(grantedDir, "repo-a");
    fs.mkdirSync(repoA, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    };
    execFileSync("git", ["init", "-b", "main"], { cwd: repoA, env: gitEnv });
    fs.writeFileSync(path.join(repoA, "README.md"), "# repo\n");
    execFileSync("git", ["add", "."], { cwd: repoA, env: gitEnv });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoA, env: gitEnv });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/acme/repo-a.git"],
      { cwd: repoA, env: gitEnv },
    );

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    await store.upsertConnection({
      id: "local",
      kind: "local",
      name: "Local",
      baseUrl: "http://127.0.0.1:1",
      installationId: "local",
      memberId: "m1",
      memberRole: "owner",
      generation: 1,
      status: "connected",
      updatedAt: new Date().toISOString(),
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      grantedFolders: [grantedDir],
    });

    try {
      const regA = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoA,
      });
      const created = await host.createAndSend({
        clientRequestId: "rmchk-sess-retire",
        workspaceConnectionId: "local",
        text: "[chunks:hello]",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regA.repository!.id,
          worktree: false,
          referenceRepositoryIds: [],
        },
        confirmEscalation: true,
      });
      await waitUntil(async () => {
        const snap = await host.getThreadSnapshot(created.thread.id);
        return snap.turns[0]?.status === "completed";
      });

      const beforeSessions = await store.listProviderSessions(created.thread.id);
      assert.equal(beforeSessions.length, 1);
      assert.ok(beforeSessions[0]!.remoteSessionId);

      await host.removeRepositoryCheckout({
        workspaceConnectionId: "local",
        checkoutId: regA.checkout!.id,
      });

      const afterSessions = await store.listProviderSessions(created.thread.id);
      assert.ok(
        afterSessions.every(
          (s) => s.status === "closed" && s.remoteSessionId === null,
        ),
        `Expected all sessions for removed checkout to have status='closed' and remoteSessionId=null, got ${JSON.stringify(afterSessions)}`,
      );
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("Astra Re-audit #1/#2/#6/#8: writer lock survives middle-waiter abort, spawnBatch returns promptly on approval & settles partial on turn failure, immutable checkoutId rejects re-registered path, default workspace-only rejects refRepos, A->B->A worktree recovers, and grantEpoch > 0 omits fallback", async () => {
    const appDataDir = makeTempDir("oe-reaudit-");
    const grantDir = path.join(appDataDir, "grants");
    const repoA = path.join(grantDir, "repo-a");
    const repoRef = path.join(grantDir, "repo-ref");
    for (const r of [repoA, repoRef]) {
      fs.mkdirSync(r, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: r });
      execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: r });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: r });
      fs.writeFileSync(path.join(r, "README.md"), "# test\n");
      execFileSync("git", ["add", "."], { cwd: r });
      execFileSync("git", ["commit", "-m", "init"], { cwd: r });
    }

    const store = await ThreadStore.open({ dbPath: path.join(appDataDir, "threads.db") });
    const registry = new WorkspaceConnectionRegistry({ store });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: [{ id: "mem-ra", role: "owner" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    await registry.connectPaired({
      id: "ws-ra",
      name: "WS Reaudit",
      baseUrl: `http://127.0.0.1:${port}`,
      token: "tok-ra",
      installationId: "inst-ra",
      memberId: "mem-ra",
    });

    const timeline: string[] = [];
    const fallbackChecks: Array<string | null | undefined> = [];
    const baseFake = new FakeDriver({ chunkDelayMs: 10 });
    const refCap = withReferenceRepoSupport(baseFake);
    const trackedDriver: ProviderDriver = {
      ...refCap,
      startOrResumeSession: async (p, emit) => {
        fallbackChecks.push(p.fallbackHistorySummary);
        const h = await refCap.startOrResumeSession(p, emit);
        const origSend = h.sendTurn.bind(h);
        return {
          ...h,
          sendTurn: async (inp) => {
            if (inp.prompt.includes("WRITER_A")) timeline.push("A:start");
            if (inp.prompt.includes("WRITER_B")) timeline.push("B:start");
            if (inp.prompt.includes("WRITER_C")) timeline.push("C:start");
            return origSend(inp);
          },
        };
      },
    };

    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [trackedDriver],
      defaultProviderId: "fake",
      connectionRegistry: registry,
      grantedFolders: [grantDir],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
      ],
      hooks: {
        onThreadEvent: (e) => {
          events.push(e);
          if (e.kind === "turn_completed" || e.kind === "turn_interrupted") {
            timeline.push(`${e.threadId}:${e.kind}`);
          }
        },
      },
    });

    try {
      const regA = await host.registerLocalRepository({
        workspaceConnectionId: "ws-ra",
        folderPath: repoA,
      });
      const regRef = await host.registerLocalRepository({
        workspaceConnectionId: "ws-ra",
        folderPath: repoRef,
      });
      assert.ok(regA.repository && regA.checkout && regRef.repository);

      // 1. Default workspace-only rejects referenceRepositoryIds even when kind/profile omitted
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "ws-ra",
            environmentConfig: { referenceRepositoryIds: [regRef.repository!.id] },
          }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // 2. Astra Re-audit #1: 3-writer checkout lock chain on middle-waiter abort (A running, B queued then interrupted, C queued before A ends)
      const thA = await host.createAndSend({
        clientRequestId: "cr-wA",
        workspaceConnectionId: "ws-ra",
        text: "[chunks:WRITER_A][delay:250]",
        capabilityProfile: "code-execution",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regA.repository!.id,
          worktree: false,
          referenceRepositoryIds: [],
        },
        confirmEscalation: true,
      });
      await waitUntil(() => timeline.includes("A:start"));

      const thB = await host.createAndSend({
        clientRequestId: "cr-wB",
        workspaceConnectionId: "ws-ra",
        text: "[chunks:WRITER_B][delay:50]",
        capabilityProfile: "code-execution",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regA.repository!.id,
          worktree: false,
          referenceRepositoryIds: [],
        },
        confirmEscalation: true,
      });
      // Interrupt B while it is still queued behind A on the checkout writer lock
      await host.interrupt(thB.thread.id);

      const thC = await host.createAndSend({
        clientRequestId: "cr-wC",
        workspaceConnectionId: "ws-ra",
        text: "[chunks:WRITER_C][delay:20]",
        capabilityProfile: "code-execution",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regA.repository!.id,
          worktree: false,
          referenceRepositoryIds: [],
        },
        confirmEscalation: true,
      });

      await waitUntil(
        () =>
          timeline.includes(`${thA.thread.id}:turn_completed`) &&
          timeline.includes(`${thC.thread.id}:turn_completed`),
      );
      const aDoneIdx = timeline.indexOf(`${thA.thread.id}:turn_completed`);
      const cStartIdx = timeline.indexOf("C:start");
      assert.ok(
        aDoneIdx !== -1 && cStartIdx !== -1 && aDoneIdx < cStartIdx,
        `Writer C started before Writer A completed! Timeline: ${JSON.stringify(timeline)}`,
      );
      assert.equal(timeline.includes("B:start"), false);
      assert.ok(thA.thread.id && thC.thread.id);

      // 3. Astra Re-audit #2: spawnBatch returns promptly even when child awaits human approval, and settles 'partial' on turn failure/interrupt
      const lead = await host.createThread({
        workspaceConnectionId: "ws-ra",
        title: "Lead Reaudit",
      });
      await host.setThreadLead({ threadId: lead.thread.id, isLead: true });
      const tStart = Date.now();
      const asyncBatch = await host.spawnBatch({
        parentThreadId: lead.thread.id,
        idempotencyKey: "batch-async-perm",
        confirmEscalation: true,
        specs: [
          {
            clientRequestId: "b-perm",
            title: "Approval Child",
            prompt: "[script:permission]",
          },
          {
            clientRequestId: "b-ok",
            title: "Quick Child",
            prompt: "[chunks:quick ok]",
          },
        ],
      });
      const elapsedMs = Date.now() - tStart;
      assert.ok(elapsedMs < 1500, `spawnBatch blocked for ${elapsedMs}ms!`);
      assert.equal(asyncBatch.batch.status, "launching");
      assert.equal(asyncBatch.children.length, 2);

      // Wait until b-perm hits waiting_interaction, then interrupt it so one child ends interrupted and one completes -> status='partial'
      const permChildId = asyncBatch.children.find((c) => c.thread.title === "Approval Child")!.thread.id;
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(permChildId);
        return s.turns[0]?.status === "waiting_interaction";
      });
      await host.interrupt(permChildId);
      await host.waitForBatchSettled(asyncBatch.batch.id);
      const settledAsync = (await store.listDelegationBatches(lead.thread.id)).find(
        (b) => b.id === asyncBatch.batch.id,
      );
      assert.equal(settledAsync?.status, "partial");

      // 4. Astra Re-audit #6: immutable checkoutId fails closed even after re-registering same repo path
      await host.removeRepositoryCheckout({
        workspaceConnectionId: "ws-ra",
        checkoutId: regA.checkout!.id,
      });
      const reregA = await host.registerLocalRepository({
        workspaceConnectionId: "ws-ra",
        folderPath: repoA,
      });
      assert.notEqual(reregA.checkout!.id, regA.checkout!.id);
      await assert.rejects(
        () => host.sendTurn({ threadId: thA.thread.id, text: "Old checkoutId must stay invalid" }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "CHECKOUT_UNAVAILABLE",
      );

      // 5. Astra Re-audit #8: managed worktree A -> B -> A recovers cleanly without CONFLICT
      const wtThread = await host.createAndSend({
        clientRequestId: "cr-wt-aba",
        workspaceConnectionId: "ws-ra",
        text: "[chunks:wt A1]",
        capabilityProfile: "code-execution",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regRef.repository!.id,
          worktree: true,
          referenceRepositoryIds: [],
        },
        confirmEscalation: true,
      });
      await waitUntil(async () => (await host.getThreadSnapshot(wtThread.thread.id)).turns[0]?.status === "completed");
      await host.updateEnvironment({
        threadId: wtThread.thread.id,
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        confirmEscalation: true,
      });
      const restoredWt = await host.updateEnvironment({
        threadId: wtThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regRef.repository!.id,
          worktree: true,
          referenceRepositoryIds: [],
        },
        confirmEscalation: true,
      });
      assert.equal(restoredWt.thread.environmentKind, "git-worktree");

      // 6. Astra Re-audit #8: grantEpoch > 0 after revocation omits fallbackHistorySummary
      await host.setGrantedFolders([], []);
      await host.setGrantedFolders([grantDir], [
        { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
      ]);
      const countBeforeRevokedTurn = fallbackChecks.length;
      await host.sendTurn({ threadId: wtThread.thread.id, text: "[chunks:post-grant-epoch]" });
      await waitUntil(async () => (await host.getThreadSnapshot(wtThread.thread.id)).turns.length === 2 && host.activeTurnsCount === 0);
      assert.equal(fallbackChecks[countBeforeRevokedTurn] ?? null, null);

      // 7. Astra P1: granted parent replacement with symlink to unapproved sibling fails closed on folder-write turn
      const p1Base = makeTempDir("oe-p1-grant-swap-");
      const p1Parent = path.join(p1Base, "granted-parent");
      const p1ApprovedChild = path.join(p1Parent, "approved-child");
      const p1UnapprovedSibling = path.join(p1Base, "unapproved-sibling");
      const p1SiblingChild = path.join(p1UnapprovedSibling, "approved-child");
      fs.mkdirSync(p1ApprovedChild, { recursive: true });
      fs.mkdirSync(p1SiblingChild, { recursive: true });

      await host.setGrantedFolders([grantDir, p1Parent], [
        { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
        { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: p1Parent },
      ]);
      const p1Thread = await host.createAndSend({
        clientRequestId: "cr-p1-swap",
        workspaceConnectionId: "ws-ra",
        text: "[chunks:p1 ok]",
        capabilityProfile: "folder-write",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: p1ApprovedChild },
        confirmEscalation: true,
      });
      await waitUntil(
        async () =>
          (await host.getThreadSnapshot(p1Thread.thread.id)).turns[0]?.status ===
            "completed" && host.activeTurnsCount === 0,
      );

      // Replace granted parent directory with a symlink pointing to unapprovedSibling
      fs.rmSync(p1Parent, { recursive: true, force: true });
      fs.symlinkSync(p1UnapprovedSibling, p1Parent);

      await assert.rejects(
        () =>
          host.sendTurn({
            threadId: p1Thread.thread.id,
            text: "Should never run inside symlink-replaced grant",
          }),
        (err: unknown) =>
          err instanceof PolicyError &&
          (err.code === "SYMLINK_ESCAPE" ||
            err.code === "ROOT_CHANGED" ||
            err.code === "WORKING_DIR_NOT_GRANTED"),
      );

      // Simulate syncWorkspaces refreshing identical grant path after replacement: pin MUST NOT re-pin to symlink
      await host.setGrantedFolders([grantDir, p1Parent], [
        { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
        { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: p1Parent },
      ]);
      await assert.rejects(
        () =>
          host.sendTurn({
            threadId: p1Thread.thread.id,
            text: "Should fail even after syncWorkspaces grant refresh",
          }),
        (err: unknown) =>
          err instanceof PolicyError &&
          (err.code === "SYMLINK_ESCAPE" ||
            err.code === "ROOT_CHANGED" ||
            err.code === "WORKING_DIR_NOT_GRANTED"),
      );

      // Simulate full ThreadHost restart on the same SQLite DB + reconcileOnBoot
      await host.close();
      const hostRestarted = new ThreadHost({
        store,
        appDataDir,
        drivers: [trackedDriver],
        defaultProviderId: "fake",
        connectionRegistry: registry,
        grantedFolders: [grantDir, p1Parent],
        scopedGrantedFolders: [
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: p1Parent },
        ],
      });
      try {
        await hostRestarted.reconcileOnBoot();
        await assert.rejects(
          () =>
            hostRestarted.sendTurn({
              threadId: p1Thread.thread.id,
              text: "Should fail across full ThreadHost restart via durable SQLite grant pin",
            }),
          (err: unknown) =>
            err instanceof PolicyError &&
            (err.code === "SYMLINK_ESCAPE" ||
              err.code === "ROOT_CHANGED" ||
              err.code === "WORKING_DIR_NOT_GRANTED"),
        );
      } finally {
        await hostRestarted.close();
      }

      // 8. Astra P1 edge case: if listPrincipalGrantPins fails during restart hydration, folder-write turn MUST fail closed
      const origListPins = store.listPrincipalGrantPins.bind(store);
      store.listPrincipalGrantPins = async () => {
        throw new Error("Simulated SQLite pin hydration read failure");
      };
      const hostHydrateFail = new ThreadHost({
        store,
        appDataDir,
        drivers: [trackedDriver],
        defaultProviderId: "fake",
        connectionRegistry: registry,
        grantedFolders: [grantDir, p1Parent],
        scopedGrantedFolders: [
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: p1Parent },
        ],
      });
      try {
        await assert.rejects(
          () =>
            hostHydrateFail.sendTurn({
              threadId: p1Thread.thread.id,
              text: "Must fail closed when grant pin hydration failed",
            }),
          /GRANT_PIN_HYDRATION_FAILED/,
        );
      } finally {
        store.listPrincipalGrantPins = origListPins;
        await hostHydrateFail.close();
      }

      // 9. Astra P1 (task-437 & task-475): initial upsertPrincipalGrantPin write failure poisons pins & fails closed across unchanged setGrantedFolders AND restart even when an ANCESTOR dir is replaced with a symlink
      const wfBase = makeTempDir("oe-p1-write-fail-");
      const wfParent = path.join(wfBase, "wf-parent");
      const wfApproved = path.join(wfParent, "approved");
      const wfChild = path.join(wfApproved, "sub");
      const wfSibling = path.join(wfBase, "wf-decoy-parent");
      fs.mkdirSync(wfChild, { recursive: true });
      fs.mkdirSync(path.join(wfSibling, "approved", "sub"), { recursive: true });

      const origUpsertPin = store.upsertPrincipalGrantPin.bind(store);
      store.upsertPrincipalGrantPin = async () => {
        throw new Error("Simulated SQLite pin write failure");
      };
      const hostWriteFail = new ThreadHost({
        store,
        appDataDir,
        drivers: [trackedDriver],
        defaultProviderId: "fake",
        connectionRegistry: registry,
        grantedFolders: [grantDir, p1Parent, wfApproved],
        scopedGrantedFolders: [
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: p1Parent },
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: wfApproved },
        ],
      });
      try {
        await assert.rejects(
          () => hostWriteFail.reconcileOnBoot(),
          /GRANT_PIN_PERSISTENCE_FAILED/,
        );
        await assert.rejects(
          () =>
            hostWriteFail.createAndSend({
              clientRequestId: "cr-wf-init",
              workspaceConnectionId: "ws-ra",
              title: "Write-fail initial turn",
              text: "Should fail closed when initial pin write fails",
              environmentKind: "granted-folder",
              capabilityProfile: "folder-write",
              localApprovalMode: "accept-edits",
              confirmEscalation: true,
              environmentConfig: { cwd: wfChild },
            }),
          /GRANT_PIN_PERSISTENCE_FAILED/,
        );

        // Replace ANCESTOR wfParent with symlink to decoy wfSibling (wfApproved leaf is not a symlink)
        fs.rmSync(wfParent, { recursive: true, force: true });
        fs.symlinkSync(wfSibling, wfParent, "dir");

        // Unchanged setGrantedFolders on same host (even after SQLite recovers) MUST keep poisoned pin and fail closed!
        store.upsertPrincipalGrantPin = origUpsertPin;
        await hostWriteFail.setGrantedFolders([grantDir, p1Parent, wfApproved], [
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: p1Parent },
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: wfApproved },
        ]);
        await assert.rejects(
          () =>
            hostWriteFail.createAndSend({
              clientRequestId: "cr-wf-refresh",
              workspaceConnectionId: "ws-ra",
              title: "Unchanged grant sync after write fail",
              text: "Must keep poisoned pin across unchanged setGrantedFolders",
              environmentKind: "granted-folder",
              capabilityProfile: "folder-write",
              localApprovalMode: "accept-edits",
              confirmEscalation: true,
              environmentConfig: { cwd: wfChild },
            }),
          (err: unknown) =>
            err instanceof PolicyError &&
            (/GRANT_PIN_PERSISTENCE_FAILED/.test(err.message) ||
              err.code === "SYMLINK_ESCAPE" ||
              err.code === "ROOT_CHANGED"),
        );
      } finally {
        store.upsertPrincipalGrantPin = origUpsertPin;
        await hostWriteFail.close();
      }

      // Restart ThreadHost on same DB after ancestor wfParent -> wfSibling symlink replacement
      const hostWriteFailRestart = new ThreadHost({
        store,
        appDataDir,
        drivers: [trackedDriver],
        defaultProviderId: "fake",
        connectionRegistry: registry,
        grantedFolders: [grantDir, p1Parent, wfApproved],
        scopedGrantedFolders: [
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: grantDir },
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: p1Parent },
          { workspaceConnectionId: "ws-ra", memberId: "mem-ra", path: wfApproved },
        ],
      });
      try {
        await hostWriteFailRestart.reconcileOnBoot();
        await assert.rejects(
          () =>
            hostWriteFailRestart.createAndSend({
              clientRequestId: "cr-wf-restart",
              workspaceConnectionId: "ws-ra",
              title: "Restart after ancestor symlink replacement",
              text: "Should fail closed after restart when ancestor dir was replaced",
              environmentKind: "granted-folder",
              capabilityProfile: "folder-write",
              localApprovalMode: "accept-edits",
              confirmEscalation: true,
              environmentConfig: { cwd: wfChild },
            }),
          (err: unknown) =>
            err instanceof PolicyError &&
            (err.code === "SYMLINK_ESCAPE" ||
              err.code === "ROOT_CHANGED" ||
              err.code === "WORKING_DIR_NOT_GRANTED"),
        );
      } finally {
        await hostWriteFailRestart.close();
      }
    } finally {
      await host.close();
      await store.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("injects Lead coordinator prompt contract on Lead turns without mutating stored user messages", async () => {
    const tmpDir = makeTempDir("oe-lead-prompt-");
    const appDataDir = path.join(tmpDir, "appdata");
    const repoDir = path.join(tmpDir, "owneverything");
    fs.mkdirSync(repoDir, { recursive: true });

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: [{ id: "mem-lead", role: "owner" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const store = await ThreadStore.open({
      dbPath: path.join(tmpDir, "threads.sqlite"),
      blobsDir: path.join(tmpDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-lead",
      name: "OwnEverything HQ",
      baseUrl: `http://127.0.0.1:${port}`,
      installationId: "inst-lead",
      memberId: "mem-lead",
      memberRole: "owner",
      token: "oe_user_lead_tok",
    });

    const seenPrompts: string[] = [];
    const baseFake = new FakeDriver();
    const capturingDriver: ProviderDriver = {
      capabilities: baseFake.capabilities,
      probe: baseFake.probe.bind(baseFake),
      async startOrResumeSession(params, emit) {
        const handle = await baseFake.startOrResumeSession(params, emit);
        return {
          ...handle,
          async sendTurn(input) {
            seenPrompts.push(input.prompt);
            return handle.sendTurn(input);
          },
        };
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [capturingDriver],
      defaultProviderId: "fake",
      connectionRegistry: registry,
      grantedFolders: [repoDir],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-lead", memberId: "mem-lead", path: repoDir },
      ],
    });

    try {
      await host.reconcileOnBoot();
      const registered = await host.registerLocalRepository({
        workspaceConnectionId: "ws-lead",
        folderPath: repoDir,
        name: "owneverything",
        shortTag: "oe",
      });
      assert.ok(registered.repository);

      // 1. Ordinary (non-Lead) thread receives raw user text
      const normal = await host.createAndSend({
        clientRequestId: "cr-normal-1",
        workspaceConnectionId: "ws-lead",
        title: "Normal thread",
        text: "Just say hi",
      });
      await waitUntil(async () => {
        const snap = await host.getThreadSnapshot(normal.thread.id);
        return snap.turns.every((t) => t.status === "completed");
      });
      assert.equal(seenPrompts[0], "Just say hi");

      // 2. Toggle Lead on -> next turn receives [Lead coordinator mode] with repo + oe-subthreads schema
      await host.setThreadLead({ threadId: normal.thread.id, isLead: true });
      await host.sendTurn({
        threadId: normal.thread.id,
        text: "Investigate what needs work",
      });
      await waitUntil(async () => {
        const snap = await host.getThreadSnapshot(normal.thread.id);
        return (
          snap.turns.length === 2 &&
          snap.turns.every((t) => t.status === "completed")
        );
      });
      assert.equal(seenPrompts.length, 2);
      assert.match(seenPrompts[1]!, /\[Lead coordinator mode\]/);
      assert.match(seenPrompts[1]!, new RegExp(`id=${registered.repository.id}`));
      assert.match(seenPrompts[1]!, /```oe-brief/);
      assert.match(seenPrompts[1]!, /```oe-subthreads/);
      assert.match(seenPrompts[1]!, /Investigate what needs work/);

      // Stored user message stays clean
      const snapAfter = await host.getThreadSnapshot(normal.thread.id);
      const userMsgs = snapAfter.messages.filter((m) => m.role === "user");
      assert.equal(
        userMsgs[userMsgs.length - 1]?.content.text,
        "Investigate what needs work",
      );
    } finally {
      await host.close();
      await store.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("ADR 0098: manages named workspace environments, enforces approval ceilings & authority tightening, preserves revision immutability, and manages project defaults", async () => {
    const tmp = makeTempDir("oe-adr0098-");
    const appDataDir = path.join(tmp, "appdata");
    fs.mkdirSync(appDataDir, { recursive: true });
    const primaryRepoDir = path.join(tmp, "repo-primary");
    const refRepoDir = path.join(tmp, "repo-ref");
    for (const r of [primaryRepoDir, refRepoDir]) {
      fs.mkdirSync(r, { recursive: true });
      fs.writeFileSync(path.join(r, "README.md"), "# Repo\n");
      execFileSync("git", ["init", "-b", "main"], { cwd: r });
      execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: r });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: r });
      execFileSync("git", ["add", "."], { cwd: r });
      execFileSync("git", ["commit", "-m", "init"], { cwd: r });
    }

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: [{ id: "mem-env", role: "owner" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const store = await ThreadStore.open({
      dbPath: path.join(tmp, "threads.sqlite"),
      blobsDir: path.join(tmp, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-env",
      name: "Env Workspace",
      baseUrl: `http://127.0.0.1:${port}`,
      installationId: "inst-env",
      memberId: "mem-env",
      memberRole: "owner",
      token: "oe_user_env_tok",
    });
    const baseFake = new FakeDriver();
    const fakeDriver: ProviderDriver = {
      capabilities: {
        ...baseFake.capabilities,
        supportsReferenceRepos: true,
        supportedApprovalModes: ["standard", "accept-edits", "full-access"],
      },
      probe: baseFake.probe.bind(baseFake),
      startOrResumeSession: baseFake.startOrResumeSession.bind(baseFake),
    };
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [fakeDriver],
      defaultProviderId: "fake",
      connectionRegistry: registry,
      grantedFolders: [tmp],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-env", memberId: "mem-env", path: tmp },
      ],
    });

    try {
      await host.reconcileOnBoot();
      const primReg = await host.registerLocalRepository({
        workspaceConnectionId: "ws-env",
        folderPath: primaryRepoDir,
        name: "owneverything",
        shortTag: "oe",
      });
      const refReg = await host.registerLocalRepository({
        workspaceConnectionId: "ws-env",
        folderPath: refRepoDir,
        name: "owneverything-cloud",
        shortTag: "cloud",
      });
      assert.ok(primReg.repository && refReg.repository);

      // 1. env.list synthesizes built-in Business data only + auto-available repo environments
      const initialList = await host.listWorkspaceEnvironments({
        workspaceConnectionId: "ws-env",
      });
      assert.equal(initialList.environments[0]?.id, "builtin:workspace-only");
      assert.equal(initialList.environments[0]?.source, "builtin");
      assert.ok(
        initialList.environments.some(
          (e) =>
            e.id === `repo:${primReg.repository!.id}` &&
            e.source === "repo" &&
            e.runtimeKind === "git-worktree",
        ),
      );

      // 2. Rejects editing or archiving built-in and auto-repo environments
      await assert.rejects(
        () =>
          host.archiveWorkspaceEnvironment({
            workspaceConnectionId: "ws-env",
            environmentId: "builtin:workspace-only",
            archived: true,
          }),
        (err: unknown) => (err as { code?: string }).code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          host.updateWorkspaceEnvironment({
            workspaceConnectionId: "ws-env",
            environmentId: `repo:${primReg.repository!.id}`,
            name: "Renamed",
          }),
        (err: unknown) => (err as { code?: string }).code === "FORBIDDEN",
      );

      // 3. Create custom multi-repo environment with accept-edits ceiling & authority tightening
      const created = await host.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-env",
        name: "Release Stack",
        description: "Primary core with cloud read-only",
        runtimeKind: "git-worktree",
        primaryRepositoryId: primReg.repository.id,
        referenceRepositoryIds: [refReg.repository.id],
        defaultLocalApprovalMode: "accept-edits",
        maxLocalApprovalMode: "accept-edits",
        workspaceAuthorityOverride: { external_effect: "deny" },
      });
      const customEnv = created.environment;
      assert.equal(customEnv.source, "custom");
      assert.equal(customEnv.maxLocalApprovalMode, "accept-edits");

      // 4. Attempting full-access against an accept-edits-capped environment fails closed
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "ws-env",
            title: "Exceeds ceiling",
            environmentKind: "git-worktree",
            localApprovalMode: "full-access",
            environmentSelection: {
              mode: "repos",
              environmentId: customEnv.id,
              primaryRepositoryId: primReg.repository!.id,
              worktree: true,
              referenceRepositoryIds: [refReg.repository!.id],
            },
            confirmEscalation: true,
          }),
        (err: unknown) => (err as { code?: string }).code === "POLICY_DENIED",
      );

      // 5. Attempting mismatched repository against customEnv fails closed
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "ws-env",
            title: "Mismatched repo",
            environmentKind: "git-worktree",
            localApprovalMode: "standard",
            environmentSelection: {
              mode: "repos",
              environmentId: customEnv.id,
              primaryRepositoryId: refReg.repository!.id,
              worktree: true,
              referenceRepositoryIds: [],
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          (err as { code?: string }).code === "INVALID_ENVIRONMENT",
      );

      // 6. Creating thread with customEnv stamps revision.environmentId and tightens authority
      const boundThread = await host.createThread({
        workspaceConnectionId: "ws-env",
        title: "Release work",
        environmentKind: "git-worktree",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          environmentId: customEnv.id,
          primaryRepositoryId: primReg.repository.id,
          worktree: true,
          referenceRepositoryIds: [refReg.repository.id],
        },
        confirmEscalation: true,
      });
      const activeRev = await store.getActiveEnvironmentRevision(
        boundThread.thread.id,
      );
      assert.equal(activeRev?.environmentId, customEnv.id);
      assert.equal(
        boundThread.thread.executionPolicy.workspaceAuthority.external_effect,
        "deny",
      );

      // 7. Editing & archiving customEnv NEVER mutates the existing thread revision
      const updatedEnv = await host.updateWorkspaceEnvironment({
        workspaceConnectionId: "ws-env",
        environmentId: customEnv.id,
        name: "Release Stack v2",
        maxLocalApprovalMode: "standard",
        defaultLocalApprovalMode: "standard",
      });
      assert.equal(updatedEnv.environment.name, "Release Stack v2");
      await host.archiveWorkspaceEnvironment({
        workspaceConnectionId: "ws-env",
        environmentId: customEnv.id,
        archived: true,
      });
      const revAfterArchive = await store.getActiveEnvironmentRevision(
        boundThread.thread.id,
      );
      assert.equal(revAfterArchive?.id, activeRev?.id);
      assert.equal(revAfterArchive?.environmentId, customEnv.id);

      // 8. Project default environments validate active environments & support clearing
      const setDef = await host.setProjectDefaultEnvironment({
        workspaceConnectionId: "ws-env",
        projectRecordId: "proj-release",
        environmentId: `repo:${primReg.repository.id}`,
      });
      assert.equal(setDef.default?.environmentId, `repo:${primReg.repository.id}`);
      const listedDefs = await host.listProjectDefaultEnvironments({
        workspaceConnectionId: "ws-env",
      });
      assert.equal(listedDefs.defaults.length, 1);

      // Archived environment cannot be set as a project default
      await assert.rejects(
        () =>
          host.setProjectDefaultEnvironment({
            workspaceConnectionId: "ws-env",
            projectRecordId: "proj-release",
            environmentId: customEnv.id,
          }),
        (err: unknown) => (err as { code?: string }).code === "NOT_FOUND",
      );

      const clearedDef = await host.setProjectDefaultEnvironment({
        workspaceConnectionId: "ws-env",
        projectRecordId: "proj-release",
        environmentId: null,
      });
      assert.equal(clearedDef.default, null);

      // 9. Project default dismissals RPCs & validation
      const initialDismissals = await host.listProjectDefaultDismissals({
        workspaceConnectionId: "ws-env",
      });
      assert.deepEqual(initialDismissals.dismissals, []);

      const dismissedRes = await host.setProjectDefaultDismissal({
        workspaceConnectionId: "ws-env",
        projectRecordId: "proj-release",
        dismissed: true,
      });
      assert.equal(dismissedRes.dismissal?.projectRecordId, "proj-release");
      assert.equal(
        (
          await host.listProjectDefaultDismissals({
            workspaceConnectionId: "ws-env",
          })
        ).dismissals.length,
        1,
      );

      const undismissedRes = await host.setProjectDefaultDismissal({
        workspaceConnectionId: "ws-env",
        projectRecordId: "proj-release",
        dismissed: false,
      });
      assert.equal(undismissedRes.dismissal, null);
      assert.equal(
        (
          await host.listProjectDefaultDismissals({
            workspaceConnectionId: "ws-env",
          })
        ).dismissals.length,
        0,
      );

      await assert.rejects(
        () =>
          host.setProjectDefaultDismissal({
            workspaceConnectionId: "ws-env",
            projectRecordId: "   ",
            dismissed: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ARGUMENT",
      );
      await assert.rejects(
        () =>
          host.setProjectDefaultDismissal({
            workspaceConnectionId: "ws-env",
            projectRecordId: "x".repeat(201),
            dismissed: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ARGUMENT",
      );
      await assert.rejects(
        () =>
          host.setProjectDefaultDismissal({
            workspaceConnectionId: "ws-env",
            projectRecordId: "proj-release",
            dismissed: "yes" as unknown as boolean,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ARGUMENT",
      );

      // 10. setComposeDraft / getComposeDraft persist linkedRecords & fromProjectDefault
      const draftRes = await host.setComposeDraft({
        workspaceConnectionId: "ws-env",
        draftId: "draft-proj-env",
        text: "Investigate release bug",
        environmentKind: "git-worktree",
        folderPath: primaryRepoDir,
        useWorktree: true,
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          environmentId: `repo:${primReg.repository.id}`,
          primaryRepositoryId: primReg.repository.id,
          worktree: true,
          referenceRepositoryIds: [],
        },
        linkedRecords: [
          {
            module: "projects",
            entity: "project",
            recordId: "proj-release",
            label: "Release Q4",
            linkRole: "primary",
          },
        ],
        fromProjectDefault: true,
      });
      assert.equal(draftRes.draft.fromProjectDefault, true);
      assert.equal(draftRes.draft.linkedRecords?.[0]?.recordId, "proj-release");

      const fetchedDraft = await host.getComposeDraft("ws-env");
      assert.equal(fetchedDraft.draft?.fromProjectDefault, true);
      assert.deepEqual(fetchedDraft.draft?.linkedRecords, [
        {
          module: "projects",
          entity: "project",
          recordId: "proj-release",
          label: "Release Q4",
          linkRole: "primary",
        },
      ]);

      await assert.rejects(
        () =>
          host.setComposeDraft({
            workspaceConnectionId: "ws-env",
            draftId: "draft-proj-env",
            linkedRecords: [
              {
                module: "projects",
                entity: "project",
                recordId: "proj-1",
                label: "Bad Role",
                linkRole: "referenced" as unknown as "primary",
              },
            ],
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ARGUMENT",
      );

      // 11. createAndSend with linkedRecords records thread_records atomically
      const linkedSend = await host.createAndSend({
        clientRequestId: "cr-linked-proj",
        workspaceConnectionId: "ws-env",
        text: "[chunks:Linked project thread]",
        environmentKind: "workspace-only",
        linkedRecords: [
          {
            module: "projects",
            entity: "project",
            recordId: "proj-release",
            label: "Release Q4",
            linkRole: "primary",
          },
          {
            module: "projects",
            entity: "task",
            recordId: "task-123",
            label: "Verify rollout",
            linkRole: "linked",
          },
        ],
      });
      const linkedSnap = await host.getThreadSnapshot(linkedSend.thread.id);
      assert.deepEqual(
        linkedSnap.records.map((r) => ({
          recordId: r.recordId,
          linkRole: r.linkRole,
          label: r.label,
        })),
        [
          { recordId: "proj-release", linkRole: "primary", label: "Release Q4" },
          { recordId: "task-123", linkRole: "linked", label: "Verify rollout" },
        ],
      );
      assert.equal(linkedSnap.thread.explicitRecords?.length, 2);
      await waitUntil(
        async () =>
          (await host.getThreadSnapshot(linkedSend.thread.id)).turns[0]
            ?.status === "completed",
      );
    } finally {
      await host.close();
      await store.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ADR 0101 Phase 2: parent folder discovery, tombstones, nested roots, revision-aware Git RPCs, and multi-writable escalation", async () => {
    const tmp = makeTempDir("oe-adr0101-p2-");
    const workspaceRoot = path.join(tmp, "OwnEverything");
    const repoA = path.join(workspaceRoot, "repo-a");
    const repoB = path.join(workspaceRoot, "repo-b");
    const repoOutside = path.join(tmp, "repo-outside");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(repoOutside, { recursive: true });

    for (const dir of [repoA, repoB, repoOutside]) {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
      execFileSync("git", ["add", "README.md"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
    }

    const store = await ThreadStore.open({
      dbPath: path.join(tmp, "threads.sqlite"),
    });
    let host: ThreadHost | null = null;
    try {
      await store.upsertConnection({
        id: "local",
        kind: "local",
        name: "Local",
        baseUrl: "http://127.0.0.1:0",
        installationId: "local",
        memberId: "local-owner",
        memberRole: "owner",
        status: "connected",
        generation: 1,
        updatedAt: new Date().toISOString(),
      });
      host = new ThreadHost({
        store,
        appDataDir: path.join(tmp, "appdata"),
        drivers: [new FakeDriver()],
        grantedFolders: [tmp],
      });
      await host.reconcileOnBoot();
      // 1. Registering parent folder automatically discovers depth-1 nested Git repos
      const parentReg = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: workspaceRoot,
      });
      assert.equal(parentReg.repository?.kind, "folder");

      const listed = await host.listRepositories({ workspaceConnectionId: "local" });
      const parentEntry = listed.repositories.find(
        (r) => r.repository.id === parentReg.repository?.id,
      );
      assert.ok(parentEntry);
      assert.equal(parentEntry.nestedRepositoryIds?.length, 2);
      const repoAEntry = listed.repositories.find(
        (r) => r.activeCheckout?.canonicalPath === fs.realpathSync(repoA),
      );
      const repoBEntry = listed.repositories.find(
        (r) => r.activeCheckout?.canonicalPath === fs.realpathSync(repoB),
      );
      assert.ok(repoAEntry && repoBEntry);
      assert.equal(repoAEntry.activeCheckout?.autoDiscovered, true);

      // 2. Removing a child checkout records a tombstone so refresh never resurrects it
      await host.removeRepositoryCheckout({
        workspaceConnectionId: "local",
        checkoutId: repoBEntry.activeCheckout!.id,
      });
      const afterRefresh = await host.listRepositories({
        workspaceConnectionId: "local",
        refresh: true,
      });
      const parentAfterRefresh = afterRefresh.repositories.find(
        (r) => r.repository.id === parentReg.repository?.id,
      );
      assert.deepEqual(parentAfterRefresh?.nestedRepositoryIds, [
        repoAEntry.repository.id,
      ]);
      assert.deepEqual(parentAfterRefresh?.excludedChildPaths, [
        fs.realpathSync(repoB),
      ]);

      // Re-registering repoB explicitly clears the exclusion tombstone
      await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoB,
      });
      const afterReinclude = await host.listRepositories({
        workspaceConnectionId: "local",
      });
      const parentAfterReinclude = afterReinclude.repositories.find(
        (r) => r.repository.id === parentReg.repository?.id,
      );
      assert.equal(parentAfterReinclude?.nestedRepositoryIds?.length, 2);
      assert.deepEqual(parentAfterReinclude?.excludedChildPaths, []);

      // 3. Direct parent-folder thread materializes nested roots and supports revision-aware Git RPCs
      const created = await host.createThread({
        workspaceConnectionId: "local",
        environmentKind: "granted-folder",
        capabilityProfile: "folder-write",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: parentReg.repository!.id,
          writableRepositoryIds: [parentReg.repository!.id],
          referenceRepositoryIds: [],
          worktree: false,
        },
        confirmEscalation: true,
      });
      const roots = created.thread.environmentRoots ?? [];
      const nestedRoots = roots.filter((r) => r.role === "nested");
      assert.equal(nestedRoots.length, 2);
      const revId = created.thread.activeEnvironmentRevisionId!;
      assert.ok(revId);

      // Mutating Git RPC without rootId on multi-repo thread fails closed with AMBIGUOUS_GIT_ROOT
      fs.writeFileSync(path.join(repoA, "README.md"), "# updated A\n");
      await assert.rejects(
        () =>
          host!.gitStage({
            threadId: created.thread.id,
            environmentRevisionId: revId,
            filePaths: ["README.md"],
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "AMBIGUOUS_GIT_ROOT",
      );

      // Stale revision ID fails closed with STALE_ENVIRONMENT_REVISION
      const rootA = nestedRoots.find(
        (r) => r.resolvedRootPath === fs.realpathSync(repoA),
      )!;
      await assert.rejects(
        () =>
          host!.gitStatus({
            threadId: created.thread.id,
            environmentRevisionId: "rev-stale-does-not-exist",
            rootId: rootA.id,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "STALE_ENVIRONMENT_REVISION",
      );

      // Valid rootId + revision succeeds for status, stage, and getThreadGitContext
      const statusA = await host.gitStatus({
        threadId: created.thread.id,
        environmentRevisionId: revId,
        rootId: rootA.id,
      });
      assert.ok(statusA.files.some((f) => f.path === "README.md"));
      await host.gitStage({
        threadId: created.thread.id,
        environmentRevisionId: revId,
        rootId: rootA.id,
        filePaths: ["README.md"],
      });
      const gitCtxA = await host.getThreadGitContext(
        created.thread.id,
        "local",
        { environmentRevisionId: revId, rootId: rootA.id },
      );
      assert.equal(gitCtxA?.rootId, rootA.id);
      assert.equal(gitCtxA?.repositoryId, repoAEntry.repository.id);
      assert.equal(gitCtxA?.headRef, "main");

      // 4. Adding a second writable repo to an existing thread requires explicit escalation confirmation
      const outsideReg = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoOutside,
      });
      const singleRepoThread = await host.createThread({
        workspaceConnectionId: "local",
        environmentKind: "granted-folder",
        capabilityProfile: "folder-write",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: repoAEntry.repository.id,
          writableRepositoryIds: [repoAEntry.repository.id],
          referenceRepositoryIds: [],
          worktree: false,
        },
        confirmEscalation: true,
      });
      await assert.rejects(
        () =>
          host!.updateEnvironment({
            threadId: singleRepoThread.thread.id,
            environmentKind: "granted-folder",
            capabilityProfile: "folder-write",
            localApprovalMode: "accept-edits",
            environmentSelection: {
              mode: "repos",
              primaryRepositoryId: repoAEntry.repository.id,
              writableRepositoryIds: [
                repoAEntry.repository.id,
                outsideReg.repository!.id,
              ],
              referenceRepositoryIds: [],
              worktree: false,
            },
            confirmEscalation: false,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );
      const expanded = await host.updateEnvironment({
        threadId: singleRepoThread.thread.id,
        environmentKind: "granted-folder",
        capabilityProfile: "folder-write",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: repoAEntry.repository.id,
          writableRepositoryIds: [
            repoAEntry.repository.id,
            outsideReg.repository!.id,
          ],
          referenceRepositoryIds: [],
          worktree: false,
        },
        confirmEscalation: true,
      });
      assert.equal(
        (expanded.thread.environmentRoots ?? []).filter(
          (r) => r.role === "primary" || r.role === "writable",
        ).length,
        2,
      );
    } finally {
      await host?.close();
      await store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ADR 0101 Phase 3: coordinated worktree bundles (multi-repo & parent folder), dirty-preserving edit reuse, loose-file unsafe remove guard, full-root preservation, rollback, and boot recovery", async () => {
    const tmp = makeTempDir("oe-adr0101-p3-");
    const appDataDir = path.join(tmp, "appdata");
    fs.mkdirSync(appDataDir, { recursive: true });
    const workspaceRoot = path.join(tmp, "OwnEverything");
    const repoA = path.join(workspaceRoot, "core");
    const repoB = path.join(workspaceRoot, "cloud");
    const repoRef = path.join(tmp, "docs-ref");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(repoRef, { recursive: true });

    const initGit = (dir: string, defaultBranch: string) => {
      execFileSync("git", ["init", "-b", defaultBranch], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
      execFileSync("git", ["add", "README.md"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
    };
    initGit(repoA, "main");
    initGit(repoB, "master");
    initGit(repoRef, "main");

    // Pre-create a legacy worktree path occupying worktrees/th-bundle-1 to verify separate namespace
    const legacyDir = path.join(fs.realpathSync(appDataDir), "worktrees", "th-bundle-1");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "legacy.txt"), "untouched\n");

    const store = await ThreadStore.open({
      dbPath: path.join(tmp, "threads.sqlite"),
    });
    let host: ThreadHost | null = null;
    try {
      await store.upsertConnection({
        id: "local",
        kind: "local",
        name: "Local",
        baseUrl: "http://127.0.0.1:0",
        installationId: "local",
        memberId: "local-owner",
        memberRole: "owner",
        status: "connected",
        generation: 1,
        updatedAt: new Date().toISOString(),
      });
      host = new ThreadHost({
        store,
        appDataDir,
        drivers: [withReferenceRepoSupport(new FakeDriver())],
        grantedFolders: [tmp],
      });
      await host.reconcileOnBoot();

      const parentReg = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: workspaceRoot,
      });
      const refReg = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoRef,
      });
      const listed = await host.listRepositories({ workspaceConnectionId: "local" });
      const repoAEntry = listed.repositories.find(
        (r) => r.activeCheckout?.canonicalPath === fs.realpathSync(repoA),
      )!;
      const repoBEntry = listed.repositories.find(
        (r) => r.activeCheckout?.canonicalPath === fs.realpathSync(repoB),
      )!;

      // 1. Parent folder with worktree=true provisions coordinated worktree bundle with per-repo baseRefs
      const bundleThread = await host.createThread({
        id: "th-bundle-1",
        title: "Add cross-repo feature",
        workspaceConnectionId: "local",
        environmentKind: "git-worktree",
        capabilityProfile: "code-execution",
        localApprovalMode: "standard",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: parentReg.repository!.id,
          writableRepositoryIds: [parentReg.repository!.id],
          referenceRepositoryIds: [refReg.repository!.id],
          worktree: true,
          baseRefsByRepositoryId: {
            [repoAEntry.repository.id]: "main",
            [repoBEntry.repository.id]: "master",
          },
        },
        confirmEscalation: true,
      });

      const bundleId = String(bundleThread.thread.environmentConfig["worktreeBundleId"]);
      const bundleDir = String(bundleThread.thread.environmentConfig["worktreeBundleDir"]);
      assert.match(bundleId, /^wb-/);
      assert.ok(bundleDir.includes(`${path.sep}worktree-bundles${path.sep}th-bundle-1${path.sep}${bundleId}`));
      assert.equal(fs.existsSync(path.join(legacyDir, "legacy.txt")), true);

      const roots = bundleThread.thread.environmentRoots ?? [];
      const wtRoots = roots.filter((r) => r.worktreePath !== null);
      const refRoots = roots.filter((r) => r.role === "reference");
      assert.equal(wtRoots.length, 2);
      assert.equal(refRoots.length, 1);

      // 2. Dirty edits in member worktree survive approval-mode toggle (bundle reused across revisions!)
      const memberACwd = wtRoots.find((r) => r.repositoryId === repoAEntry.repository.id)!.worktreePath!;
      fs.writeFileSync(path.join(memberACwd, "README.md"), "# dirty edit\n");

      const modeUpdated = await host.updateEnvironment({
        threadId: bundleThread.thread.id,
        environmentKind: "git-worktree",
        capabilityProfile: "code-execution",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: parentReg.repository!.id,
          writableRepositoryIds: [parentReg.repository!.id],
          referenceRepositoryIds: [refReg.repository!.id],
          worktree: true,
        },
        confirmEscalation: true,
      });
      assert.equal(modeUpdated.thread.environmentConfig["worktreeBundleId"], bundleId);
      assert.equal(fs.readFileSync(path.join(memberACwd, "README.md"), "utf8"), "# dirty edit\n");

      // 3. Loose untracked file in bundle root blocks safe removal (WORKTREE_UNSAFE_REMOVE)
      fs.writeFileSync(path.join(bundleDir, "loose-root.txt"), "keep me\n");
      const inspection = await host.inspectWorktree({
        threadId: bundleThread.thread.id,
        environmentRevisionId: modeUpdated.thread.activeEnvironmentRevisionId!,
      });
      assert.equal(inspection.bundleId, bundleId);
      assert.equal(inspection.members?.length, 2);
      assert.deepEqual(inspection.looseBundleFiles, ["loose-root.txt"]);
      assert.equal(inspection.safeToRemove, false);

      // Stale revision ID rejected with STALE_ENVIRONMENT_REVISION
      await assert.rejects(
        () =>
          host!.removeWorktree({
            threadId: bundleThread.thread.id,
            environmentRevisionId: bundleThread.thread.activeEnvironmentRevisionId!,
            force: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "STALE_ENVIRONMENT_REVISION",
      );

      // Unsafe remove without force rejected with WORKTREE_UNSAFE_REMOVE
      await assert.rejects(
        () =>
          host!.removeWorktree({
            threadId: bundleThread.thread.id,
            environmentRevisionId: modeUpdated.thread.activeEnvironmentRevisionId!,
            force: false,
          }),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "WORKTREE_UNSAFE_REMOVE",
      );

      // Force remove succeeds AND preserves full explicit environmentRoots (all 3 roots!)
      const removed = await host.removeWorktree({
        threadId: bundleThread.thread.id,
        environmentRevisionId: modeUpdated.thread.activeEnvironmentRevisionId!,
        force: true,
      });
      assert.equal(fs.existsSync(bundleDir), false);
      assert.equal(removed.thread.environmentRoots?.length, 3);
      assert.equal(
        removed.thread.environmentRoots?.filter((r) => r.role === "reference").length,
        1,
      );
      assert.ok(
        removed.thread.environmentRoots
          ?.filter((r) => r.worktreePath !== null)
          .every((r) => Boolean(r.worktreeRemovedAt)),
      );

      // 4. Failure on member 2 (branch already exists in repoB) rolls back member 1 cleanly
      execFileSync("git", ["branch", "oe/existing-collision"], { cwd: repoB });
      const repoBCollisionShaBefore = execFileSync(
        "git",
        ["rev-parse", "refs/heads/oe/existing-collision"],
        { cwd: repoB, encoding: "utf8" },
      ).trim();

      await assert.rejects(
        () =>
          host!.createThread({
            id: "th-bundle-rollback",
            workspaceConnectionId: "local",
            environmentKind: "git-worktree",
            capabilityProfile: "code-execution",
            localApprovalMode: "standard",
            environmentSelection: {
              mode: "repos",
              primaryRepositoryId: repoAEntry.repository.id,
              writableRepositoryIds: [
                repoAEntry.repository.id,
                repoBEntry.repository.id,
              ],
              referenceRepositoryIds: [],
              worktree: true,
              branchName: "oe/existing-collision",
            },
            confirmEscalation: true,
          }),
        (err: unknown) => err instanceof PolicyError && err.code === "CONFLICT",
      );
      // Member 1's newly created branch was cleaned up, while repoB's pre-existing branch is untouched!
      const repoABranches = execFileSync("git", ["branch", "--list", "oe/existing-collision"], {
        cwd: repoA,
        encoding: "utf8",
      }).trim();
      assert.equal(repoABranches, "");
      const repoBCollisionShaAfter = execFileSync(
        "git",
        ["rev-parse", "refs/heads/oe/existing-collision"],
        { cwd: repoB, encoding: "utf8" },
      ).trim();
      assert.equal(repoBCollisionShaAfter, repoBCollisionShaBefore);

      // 5. Orphan 'provisioning' bundle recovery on reconcileOnBoot cleans up worktree without deleting moved branches
      const orphanBundleDir = path.join(
        fs.realpathSync(appDataDir),
        "worktree-bundles",
        "th-orphan-crash",
        "wb-orphan123456",
      );
      fs.mkdirSync(orphanBundleDir, { recursive: true });
      const orphanMemberPath = path.join(orphanBundleDir, "core");
      execFileSync(
        "git",
        ["worktree", "add", "-b", "oe/orphan-moved", orphanMemberPath, "main"],
        { cwd: repoA },
      );
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoA,
        encoding: "utf8",
      }).trim();
      // Simulate user commit moving the branch past baseSha before crash
      fs.writeFileSync(path.join(orphanMemberPath, "moved.txt"), "commit\n");
      execFileSync("git", ["add", "moved.txt"], { cwd: orphanMemberPath });
      execFileSync("git", ["commit", "-m", "moved"], { cwd: orphanMemberPath });

      await store.createManagedWorktreeBundle({
        id: "wb-orphan123456",
        threadId: "th-orphan-crash",
        workspaceConnectionId: "local",
        memberId: "local-owner",
        bundleDir: orphanBundleDir,
        members: [
          {
            id: "wbm-orphan-1",
            repositoryId: repoAEntry.repository.id,
            checkoutId: repoAEntry.activeCheckout!.id,
            memberDirName: "core",
            repoRootPath: fs.realpathSync(repoA),
            worktreePath: orphanMemberPath,
            branchName: "oe/orphan-moved",
            branchCreatedByBundle: true,
            baseCommitSha: baseSha,
            baseRef: "main",
          },
        ],
      });
      await host.reconcileOnBoot();
      const recoveredBundle = await store.getManagedWorktreeBundle("wb-orphan123456");
      assert.equal(recoveredBundle?.status, "removed");
      assert.equal(fs.existsSync(orphanMemberPath), false);
      // Moved branch MUST NOT have been deleted!
      const movedBranchStillExists = execFileSync(
        "git",
        ["branch", "--list", "oe/orphan-moved"],
        { cwd: repoA, encoding: "utf8" },
      ).trim();
      assert.ok(movedBranchStillExists.includes("oe/orphan-moved"));
    } finally {
      await host?.close();
      await store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ADR 0101 Phase 4: scattered multi-root pre-persistence gate, driver writableRoots propagation, and multi-repo/environmentId subthreads", async () => {
    const tmp = makeTempDir("oe-adr0101-p4-");
    const appDataDir = path.join(tmp, "appdata");
    fs.mkdirSync(appDataDir, { recursive: true });
    const repoA = path.join(tmp, "service-a");
    const repoB = path.join(tmp, "service-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    for (const dir of [repoA, repoB]) {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
      execFileSync("git", ["add", "README.md"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
    }

    const startedSessions: Array<{
      readonly providerId: string;
      readonly cwd: string;
      readonly writableRoots?: readonly string[];
    }> = [];
    const multiDriver = new FakeDriver({
      id: "multi-prov",
      maxWritableRoots: 10,
      supportsAdditionalWritableRoots: true,
    });
    const origMultiStart = multiDriver.startOrResumeSession.bind(multiDriver);
    multiDriver.startOrResumeSession = async (p, emit) => {
      startedSessions.push({
        providerId: "multi-prov",
        cwd: p.cwd,
        ...(p.writableRoots ? { writableRoots: p.writableRoots } : {}),
      });
      return origMultiStart(p, emit);
    };

    const singleRootDriver = new FakeDriver({
      id: "single-only",
      maxWritableRoots: 1,
      supportsAdditionalWritableRoots: false,
    });

    const store = await ThreadStore.open({
      dbPath: path.join(tmp, "threads.sqlite"),
    });
    let host: ThreadHost | null = null;
    try {
      await store.upsertConnection({
        id: "local",
        kind: "local",
        name: "Local",
        baseUrl: "http://127.0.0.1:0",
        installationId: "local",
        memberId: "local-owner",
        memberRole: "owner",
        status: "connected",
        generation: 1,
        updatedAt: new Date().toISOString(),
      });
      host = new ThreadHost({
        store,
        appDataDir,
        drivers: [multiDriver, singleRootDriver],
        defaultProviderId: "multi-prov",
        grantedFolders: [tmp],
      });
      await host.reconcileOnBoot();

      const regA = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoA,
      });
      const regB = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoB,
      });

      // 1. Pre-persistence gate: single-only provider rejects scattered direct-checkout createAndSend
      //    with MULTI_ROOT_REQUIRES_WORKTREE and creates ZERO orphaned threads in SQLite!
      const threadsBefore = await host.listThreads({ workspaceConnectionId: "local" });
      await assert.rejects(
        () =>
          host!.createAndSend({
            clientRequestId: "cr-multi-fail",
            workspaceConnectionId: "local",
            providerId: "single-only",
            text: "edit both repos",
            environmentKind: "granted-folder",
            localApprovalMode: "accept-edits",
            environmentSelection: {
              mode: "repos",
              primaryRepositoryId: regA.repository!.id,
              writableRepositoryIds: [regA.repository!.id, regB.repository!.id],
              referenceRepositoryIds: [],
              worktree: false,
            },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "MULTI_ROOT_REQUIRES_WORKTREE",
      );
      const threadsAfter = await host.listThreads({ workspaceConnectionId: "local" });
      assert.equal(threadsAfter.length, threadsBefore.length);

      // 2. Same single-only provider SUCCEEDS with coordinated worktree bundle (1 bundle cwd!)
      const wtCreated = await host.createAndSend({
        clientRequestId: "cr-multi-wt-ok",
        workspaceConnectionId: "local",
        providerId: "multi-prov",
        text: "[chunks:bundle ok]",
        environmentKind: "git-worktree",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regA.repository!.id,
          writableRepositoryIds: [regA.repository!.id, regB.repository!.id],
          referenceRepositoryIds: [],
          worktree: true,
        },
        confirmEscalation: true,
      });
      await waitUntil(
        async () =>
          (await host!.getThreadSnapshot(wtCreated.thread.id)).turns[0]
            ?.status === "completed",
      );
      const bundleStart = startedSessions.find((s) =>
        s.cwd.includes(`${path.sep}worktree-bundles${path.sep}`),
      );
      assert.ok(bundleStart);
      assert.equal(bundleStart.writableRoots?.length, 2);
      assert.ok(
        bundleStart.writableRoots!.every((r) => r.startsWith(`${bundleStart.cwd}${path.sep}`)),
      );

      // 3. Scattered direct checkouts on multi-prov pass both real paths in writableRoots
      const scattered = await host.createAndSend({
        clientRequestId: "cr-scattered-ok",
        workspaceConnectionId: "local",
        providerId: "multi-prov",
        text: "[chunks:scattered ok]",
        environmentKind: "granted-folder",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regA.repository!.id,
          writableRepositoryIds: [regA.repository!.id, regB.repository!.id],
          referenceRepositoryIds: [],
          worktree: false,
        },
        confirmEscalation: true,
      });
      await waitUntil(
        async () =>
          (await host!.getThreadSnapshot(scattered.thread.id)).turns[0]
            ?.status === "completed",
      );
      const scatteredStart = startedSessions.find(
        (s) => s.cwd === fs.realpathSync(repoA),
      );
      assert.deepEqual(scatteredStart?.writableRoots, [
        fs.realpathSync(repoA),
        fs.realpathSync(repoB),
      ]);

      // 4. Multi-repo & environmentId subthreads + conflict rejection
      const parent = await host.createThread({
        workspaceConnectionId: "local",
        title: "Lead Parent",
      });
      const savedEnv = await host.createWorkspaceEnvironment({
        workspaceConnectionId: "local",
        name: "Dual Service Stack",
        runtimeKind: "git-worktree",
        primaryRepositoryId: regA.repository!.id,
        writableRepositoryIds: [regA.repository!.id, regB.repository!.id],
        referenceRepositoryIds: [],
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "accept-edits",
      });

      // Conflicting environmentId + repositoryId is rejected
      await assert.rejects(
        () =>
          host!.spawnChildThread({
            parentThreadId: parent.thread.id,
            confirmEscalation: true,
            spec: {
              clientRequestId: "sub-conflict-1",
              title: "Bad conflict",
              prompt: "do stuff",
              environmentId: savedEnv.environment.id,
              repositoryId: regA.repository!.id,
            },
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ENVIRONMENT",
      );

      // Spawning child via environmentId creates a coordinated 2-repo bundle child thread
      const envChild = await host.spawnChildThread({
        parentThreadId: parent.thread.id,
        confirmEscalation: true,
        spec: {
          clientRequestId: "sub-env-multi",
          title: "Cross-service migration",
          prompt: "[chunks:child done]",
          environmentId: savedEnv.environment.id,
        },
      });
      assert.equal(envChild.thread.environmentKind, "git-worktree");
      assert.equal(
        (envChild.thread.environmentRoots ?? []).filter((r) => r.worktreePath !== null).length,
        2,
      );
      await waitUntil(
        async () =>
          (await host!.getThreadSnapshot(envChild.thread.id)).turns[0]
            ?.status === "completed",
      );
    } finally {
      await host?.close();
      await store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces ADR 0101 review regressions: reference isolation, nested .git writableRoots, fail-fast Git lease, spawnBatch environmentId, bundle transitions/reuse/recovery, cross-thread ownership, consent invalidation, and clone-scoped removal", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oe-adr0101-rev-"));
    const appDataDir = path.join(tmp, "app-data");
    const parentDir = path.join(tmp, "stack-parent");
    const repoZWeb = path.join(parentDir, "z-web");
    const repoAApi = path.join(parentDir, "a-api");
    const repoRef = path.join(tmp, "ref-only");
    const clone1 = path.join(tmp, "clone-1");
    const clone2 = path.join(tmp, "clone-2");
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(parentDir, { recursive: true });

    const initGitRepo = (dir: string, remote?: string) => {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
      execFileSync("git", ["add", "README.md"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
      if (remote) {
        execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
      }
    };

    initGitRepo(repoZWeb);
    initGitRepo(repoAApi);
    initGitRepo(repoRef);
    initGitRepo(clone1, "https://github.com/acme/shared-service.git");
    initGitRepo(clone2, "https://github.com/acme/shared-service.git");

    const startedSessions: Array<{
      readonly threadId: string;
      readonly cwd: string;
      readonly writableRoots?: readonly string[];
      readonly readableRoots?: readonly string[];
    }> = [];
    const driver = new FakeDriver({
      id: "multi-prov",
      maxWritableRoots: 10,
      supportsAdditionalWritableRoots: true,
    });
    (driver.capabilities as { supportsReferenceRepos?: boolean }).supportsReferenceRepos = true;
    const origStart = driver.startOrResumeSession.bind(driver);
    driver.startOrResumeSession = async (p, emit) => {
      startedSessions.push({
        threadId: p.threadId,
        cwd: p.cwd,
        ...(p.writableRoots ? { writableRoots: p.writableRoots } : {}),
        ...(p.readableRoots ? { readableRoots: p.readableRoots } : {}),
      });
      return origStart(p, emit);
    };

    const store = await ThreadStore.open({
      dbPath: path.join(tmp, "threads.sqlite"),
    });
    let host: ThreadHost | null = null;
    try {
      await store.upsertConnection({
        id: "local",
        kind: "local",
        name: "Local",
        baseUrl: "http://127.0.0.1:0",
        installationId: "local",
        memberId: "local-owner",
        memberRole: "owner",
        status: "connected",
        generation: 1,
        updatedAt: new Date().toISOString(),
      });
      host = new ThreadHost({
        store,
        appDataDir,
        drivers: [driver],
        defaultProviderId: "multi-prov",
        grantedFolders: [tmp],
      });
      await host.reconcileOnBoot();

      const regParent = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: parentDir,
      });
      const regZWeb = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoZWeb,
      });
      const regAApi = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoAApi,
      });
      const regRef = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: repoRef,
      });
      const regClone2 = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: clone2,
      });
      const regClone1 = await host.registerLocalRepository({
        workspaceConnectionId: "local",
        folderPath: clone1,
      });
      assert.equal(regClone1.repository!.id, regClone2.repository!.id);

      // 1. GPT P0-1 & P0-2: Direct parent-folder + reference repo passes parent + nested rw roots
      //    in writableRoots (for Codex nested .git protection) and NEVER leaks reference paths into readableRoots!
      const parentThread = await host.createAndSend({
        clientRequestId: "cr-parent-ref",
        workspaceConnectionId: "local",
        text: "[chunks:parent ok]",
        environmentKind: "granted-folder",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regParent.repository!.id,
          writableRepositoryIds: [regParent.repository!.id],
          referenceRepositoryIds: [regRef.repository!.id],
          worktree: false,
        },
        confirmEscalation: true,
      });
      await waitUntil(
        async () =>
          (await host!.getThreadSnapshot(parentThread.thread.id)).turns[0]
            ?.status === "completed",
      );
      const parentSession = startedSessions.find(
        (s) => s.threadId === parentThread.thread.id,
      );
      assert.ok(parentSession);
      assert.equal(parentSession!.readableRoots, undefined);
      assert.ok(parentSession!.writableRoots?.includes(fs.realpathSync(parentDir)));
      assert.ok(parentSession!.writableRoots?.includes(fs.realpathSync(repoZWeb)));
      assert.ok(parentSession!.writableRoots?.includes(fs.realpathSync(repoAApi)));

      // 2. Opus P0-1 + GPT P0-6: Active turn holding direct-checkout lease causes gitRevertFile/gitStage to FAIL FAST with CONFLICT
      const leaseThread = await host.createThread({
        workspaceConnectionId: "local",
        title: "Lease test",
        environmentKind: "granted-folder",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regZWeb.repository!.id,
          writableRepositoryIds: [regZWeb.repository!.id],
          referenceRepositoryIds: [],
          worktree: false,
        },
        confirmEscalation: true,
      });
      fs.writeFileSync(path.join(repoZWeb, "README.md"), "# dirty before turn\n");
      const heldTurn = await host.sendTurn({
        threadId: leaseThread.thread.id,
        text: "[script:permission]",
      });
      await waitUntil(
        async () =>
          (await host!.getThreadSnapshot(leaseThread.thread.id)).turns.find(
            (t) => t.id === heldTurn.turnId,
          )?.status === "waiting_interaction",
      );
      await assert.rejects(
        () =>
          host!.gitRevertFile({
            threadId: leaseThread.thread.id,
            environmentRevisionId:
              leaseThread.thread.activeEnvironmentRevisionId ?? undefined,
            filePath: "README.md",
          }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "CONFLICT",
      );
      await assert.rejects(
        () =>
          host!.gitStage({
            threadId: leaseThread.thread.id,
            environmentRevisionId:
              leaseThread.thread.activeEnvironmentRevisionId ?? undefined,
            filePaths: ["README.md"],
          }),
        (err: unknown) => err instanceof SidecarRpcError && err.code === "CONFLICT",
      );
      // Finish the paused turn, then gitRevertFile succeeds cleanly
      const snapWaiting = await host.getThreadSnapshot(leaseThread.thread.id);
      const pendingInter = snapWaiting.interactions.find(
        (i) => i.status === "pending",
      )!;
      await host.resolveInteraction({
        threadId: leaseThread.thread.id,
        interactionId: pendingInter.id,
        decision: "approve",
      });
      await waitUntil(
        async () =>
          (await host!.getThreadSnapshot(leaseThread.thread.id)).turns.find(
            (t) => t.id === heldTurn.turnId,
          )?.status === "completed",
      );
      const reverted = await host.gitRevertFile({
        threadId: leaseThread.thread.id,
        filePath: "README.md",
      });
      assert.equal(reverted.reverted, true);

      // 3. Opus P1-1 + GPT P1-12: spawnBatch with named environmentId succeeds without double-normalization error
      const batchEnv = await host.createWorkspaceEnvironment({
        workspaceConnectionId: "local",
        name: "Batch Stack",
        runtimeKind: "git-worktree",
        primaryRepositoryId: regZWeb.repository!.id,
        writableRepositoryIds: [regZWeb.repository!.id, regAApi.repository!.id],
        referenceRepositoryIds: [regRef.repository!.id],
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "accept-edits",
      });
      const leadParent = await host.createThread({
        workspaceConnectionId: "local",
        title: "Batch Parent",
      });
      const batchRes = await host.spawnBatch({
        parentThreadId: leadParent.thread.id,
        idempotencyKey: "batch-env-id-1",
        confirmEscalation: true,
        specs: [
          {
            clientRequestId: "child-env-1",
            title: "Env batch child",
            prompt: "[chunks:batch env child ok]",
            environmentId: batchEnv.environment.id,
          },
        ],
      });
      assert.equal(batchRes.children.length, 1);
      assert.equal(batchRes.children[0]!.thread.environmentKind, "git-worktree");
      await waitUntil(
        async () =>
          (await host!.getThreadSnapshot(batchRes.children[0]!.thread.id))
            .turns[0]?.status === "completed",
      );

      // 4. Opus P1-3 + GPT P1-17: Bundle reuse with primary 'z-web' sorting alphabetically AFTER 'a-api'
      //    preserves 'z-web' as primary, and removing last reference does not resurrect it on later edit.
      const bundleThread = await host.createThread({
        workspaceConnectionId: "local",
        title: "Order and transition bundle",
        environmentKind: "git-worktree",
        localApprovalMode: "standard",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regZWeb.repository!.id,
          writableRepositoryIds: [regZWeb.repository!.id, regAApi.repository!.id],
          referenceRepositoryIds: [regRef.repository!.id],
          worktree: true,
        },
        confirmEscalation: true,
      });
      const origBundleId = String(bundleThread.thread.environmentConfig["worktreeBundleId"]);
      assert.ok(origBundleId);
      // Bundle activation is atomic inside createThread (already 'active'!)
      const createdBundle = await store.getManagedWorktreeBundle(origBundleId);
      assert.equal(createdBundle?.status, "active");

      // Remove last reference repo
      const removedRef = await host.updateEnvironment({
        threadId: bundleThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        localApprovalMode: "standard",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regZWeb.repository!.id,
          writableRepositoryIds: [regZWeb.repository!.id, regAApi.repository!.id],
          referenceRepositoryIds: [],
          worktree: true,
        },
        confirmEscalation: false,
      });
      assert.equal(
        removedRef.thread.environmentRoots?.find((r) => r.role === "primary")?.repositoryId,
        regZWeb.repository!.id,
      );
      assert.equal(
        removedRef.thread.environmentRoots?.filter((r) => r.role === "reference").length,
        0,
      );
      // Permission-only update reuses the same bundle, keeps z-web as primary, and does NOT resurrect ref!
      const permUpdated = await host.updateEnvironment({
        threadId: bundleThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        localApprovalMode: "accept-edits",
        environmentConfig: removedRef.thread.environmentConfig,
        confirmEscalation: true,
      });
      assert.equal(permUpdated.thread.environmentConfig["worktreeBundleId"], origBundleId);
      assert.equal(
        permUpdated.thread.environmentRoots?.find((r) => r.role === "primary")?.repositoryId,
        regZWeb.repository!.id,
      );
      assert.equal(
        permUpdated.thread.environmentRoots?.filter((r) => r.role === "reference").length,
        0,
      );

      // 5. Opus P1-5: bundle -> direct -> bundle reuses retained dirty bundle preserving uncommitted file!
      const zMember = (await store.getManagedWorktreeBundle(origBundleId))!.members.find(
        (m) => m.repositoryId === regZWeb.repository!.id,
      )!;
      fs.writeFileSync(path.join(zMember.worktreePath, "wip.txt"), "keep my edits\n");
      const toDirect = await host.updateEnvironment({
        threadId: bundleThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        localApprovalMode: "standard",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regZWeb.repository!.id,
          writableRepositoryIds: [regZWeb.repository!.id],
          referenceRepositoryIds: [],
          worktree: false,
        },
        confirmEscalation: true,
      });
      assert.equal(toDirect.thread.environmentKind, "granted-folder");
      const backToBundle = await host.updateEnvironment({
        threadId: bundleThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        localApprovalMode: "standard",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regZWeb.repository!.id,
          writableRepositoryIds: [regZWeb.repository!.id, regAApi.repository!.id],
          referenceRepositoryIds: [],
          worktree: true,
        },
        confirmEscalation: true,
      });
      assert.equal(backToBundle.thread.environmentConfig["worktreeBundleId"], origBundleId);
      assert.equal(fs.readFileSync(path.join(zMember.worktreePath, "wip.txt"), "utf8"), "keep my edits\n");

      // 6. Opus P1-4 + GPT P1-18: {z-web, a-api} bundle -> {z-web} single worktree succeeds cleanly (no WORKTREE_REMOVED, no stale bundle keys)
      const toSingleWt = await host.updateEnvironment({
        threadId: bundleThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        localApprovalMode: "standard",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regZWeb.repository!.id,
          writableRepositoryIds: [regZWeb.repository!.id],
          referenceRepositoryIds: [],
          worktree: true,
        },
        confirmEscalation: true,
      });
      assert.equal(toSingleWt.thread.environmentKind, "git-worktree");
      assert.equal(toSingleWt.thread.environmentConfig["worktreeBundleId"], undefined);
      assert.equal(toSingleWt.thread.environmentConfig["worktreeBundleDir"], undefined);
      const singleWtPath = String(toSingleWt.thread.environmentConfig["cwd"]);
      assert.ok(fs.existsSync(singleWtPath));

      // {z-web} single -> {z-web, a-api} bundle -> {z-web} single reuses single worktree cleanly with zero stale bundle keys
      await host.updateEnvironment({
        threadId: bundleThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        localApprovalMode: "standard",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regZWeb.repository!.id,
          writableRepositoryIds: [regZWeb.repository!.id, regAApi.repository!.id],
          referenceRepositoryIds: [],
          worktree: true,
        },
        confirmEscalation: true,
      });
      const backToSingleWt = await host.updateEnvironment({
        threadId: bundleThread.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        localApprovalMode: "standard",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regZWeb.repository!.id,
          writableRepositoryIds: [regZWeb.repository!.id],
          referenceRepositoryIds: [],
          worktree: true,
        },
        confirmEscalation: true,
      });
      assert.equal(backToSingleWt.thread.environmentConfig["cwd"], singleWtPath);
      assert.equal(backToSingleWt.thread.environmentConfig["worktreeBundleId"], undefined);
      assert.equal(backToSingleWt.thread.environmentConfig["worktreeBundleDir"], undefined);

      // 7. GPT P0-11: Cross-thread bundle forgery is stripped; archiving forged thread NEVER removes another thread's bundle!
      const forgedThread = await host.createThread({
        workspaceConnectionId: "local",
        title: "Forged thread",
        environmentKind: "git-worktree",
        localApprovalMode: "standard",
        environmentConfig: {
          cwd: repoZWeb,
          repoDir: repoZWeb,
          worktreeBundleId: origBundleId,
        },
        confirmEscalation: true,
      });
      assert.equal(forgedThread.thread.environmentConfig["worktreeBundleId"], undefined);
      await host.archiveThread(forgedThread.thread.id, true, { removeWorktree: true });
      const stillActiveBundle = await store.getManagedWorktreeBundle(origBundleId);
      assert.equal(stillActiveBundle?.status, "active");

      // 8. Opus P1-7 + GPT P0-10 & Opus P1-6 + GPT P1-16:
      //    a) Referenced 'provisioning' bundle is promoted to 'active' on boot (never deleted!)
      //    b) Partial removal retry succeeds even after one member was already removed & bundle stuck in 'removing'
      await store.updateManagedWorktreeBundleStatus({
        bundleId: origBundleId,
        status: "provisioning",
      });
      await host.reconcileOnBoot();
      assert.equal((await store.getManagedWorktreeBundle(origBundleId))?.status, "active");

      // Manually remove member z-web on disk & in Git, mark bundle 'removing', reconcile on boot -> 'failed', then retry removeWorktree!
      execFileSync("git", ["worktree", "remove", "--force", zMember.worktreePath], {
        cwd: repoZWeb,
      });
      await store.updateManagedWorktreeBundleStatus({
        bundleId: origBundleId,
        status: "removing",
      });
      await host.reconcileOnBoot();
      assert.equal((await store.getManagedWorktreeBundle(origBundleId))?.status, "failed");
      await host.removeWorktree({
        threadId: bundleThread.thread.id,
        bundleId: origBundleId,
        force: true,
      });
      assert.equal((await store.getManagedWorktreeBundle(origBundleId))?.status, "removed");

      // 9. GPT P0-3: Editing a saved environment widens authority -> transactionally invalidates remembered project default!
      const singleSavedEnv = await host.createWorkspaceEnvironment({
        workspaceConnectionId: "local",
        name: "Single Env",
        runtimeKind: "local-folder",
        primaryRepositoryId: regZWeb.repository!.id,
        writableRepositoryIds: [regZWeb.repository!.id],
        referenceRepositoryIds: [],
        defaultLocalApprovalMode: "accept-edits",
        maxLocalApprovalMode: "accept-edits",
      });
      const setDef = await host.setProjectDefaultEnvironment({
        workspaceConnectionId: "local",
        projectRecordId: "proj_alpha",
        environmentId: singleSavedEnv.environment.id,
      });
      assert.ok(setDef.default?.consentedAuthorityFingerprint);
      assert.equal(
        setDef.default?.consentedAuthorityFingerprint,
        setDef.default?.currentAuthorityFingerprint,
      );
      await host.updateWorkspaceEnvironment({
        workspaceConnectionId: "local",
        environmentId: singleSavedEnv.environment.id,
        writableRepositoryIds: [regZWeb.repository!.id, regAApi.repository!.id],
      });
      const defsAfterEdit = await host.listProjectDefaultEnvironments({
        workspaceConnectionId: "local",
      });
      assert.equal(
        defsAfterEdit.defaults.some((d) => d.projectRecordId === "proj_alpha"),
        false,
      );

      // 10. GPT P1-20: Removing clone 1 does NOT retire active session on clone 2!
      const clone2Thread = await host.createAndSend({
        clientRequestId: "cr-clone2",
        workspaceConnectionId: "local",
        text: "[chunks:clone2 alive]",
        environmentKind: "granted-folder",
        localApprovalMode: "accept-edits",
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: regClone2.repository!.id,
          writableRepositoryIds: [regClone2.repository!.id],
          referenceRepositoryIds: [],
          worktree: false,
        },
        confirmEscalation: true,
      });
      await waitUntil(
        async () =>
          (await host!.getThreadSnapshot(clone2Thread.thread.id)).turns[0]
            ?.status === "completed",
      );
      assert.equal(
        clone2Thread.thread.environmentRoots?.[0]?.checkoutId,
        regClone2.checkout!.id,
      );
      const clone2SessionsBefore = await store.listProviderSessions(
        clone2Thread.thread.id,
      );
      assert.ok(clone2SessionsBefore.some((s) => s.status === "active"));
      await host.removeRepositoryCheckout({
        workspaceConnectionId: "local",
        checkoutId: regClone1.checkout!.id,
      });
      const clone2SessionsAfter = await store.listProviderSessions(
        clone2Thread.thread.id,
      );
      assert.ok(clone2SessionsAfter.some((s) => s.status === "active"));
    } finally {
      await host?.close();
      await store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
