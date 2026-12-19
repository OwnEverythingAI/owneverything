import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http, { type Server } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import {
  ProcessLedger,
  buildChildLedgerEnv,
  generateChildLedgerMarker,
  parsePsOutputLine,
} from "./process-ledger.ts";
import { FakeDriver } from "./providers/fake-driver.ts";
import { SessionPool } from "./providers/session-pool.ts";
import type { ProviderDriver } from "./providers/types.ts";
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
      drivers: [new FakeDriver({ chunkDelayMs: 60 })],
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
    const baseDriver = new FakeDriver({ chunkDelayMs: 5 });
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
    const baseDriver = new FakeDriver({ chunkDelayMs: 5 });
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
    const baseDriver = new FakeDriver({ chunkDelayMs: 5 });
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

    const baseDriver = new FakeDriver({ chunkDelayMs: 5 });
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

      // Non-code-execution thread is blocked from gitStatus
      await assert.rejects(
        () => host.gitStatus({ threadId: nonGitThread.thread.id }),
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
      assert.ok(lastSession.fallbackHistorySummary?.includes("turn A1"));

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
    raw.exec("DELETE FROM schema_migrations WHERE version = 11;");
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
});
