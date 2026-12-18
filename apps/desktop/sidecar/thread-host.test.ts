import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http, { type Server } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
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
import { ThreadStore } from "./store/thread-store.ts";
import {
  SidecarRpcError,
  ThreadHost,
  assertSafePathSegment,
  clampExecutionPolicy,
  computePersonalReceiptKey,
  computeReceiptLookupHashes,
} from "./thread-host.ts";
import type { StreamDeltaPayload, ThreadEvent } from "./types.ts";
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
        inputId: q2.queuedInput.id,
        text: "[chunks:FollowUp2Edited][delay:10]",
      });
      await host.reorderQueuedInput({
        threadId: thread.id,
        orderedIds: [q2.queuedInput.id, q1.queuedInputId!, q3.queuedInput.id],
      });
      await host.cancelQueuedInput({
        threadId: thread.id,
        inputId: q3.queuedInput.id,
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
      assert.ok(assistantMsgs[0]!.content.text.includes("Permission granted"));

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
      await host2.sendTurn({
        threadId: profileThread.id,
        text: "[chunks:Code exec turn]",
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

      // Restart and run Turn 2 as folder-read -> must NOT pass code-execution remoteSessionId
      const host3 = new ThreadHost({
        store,
        appDataDir,
        drivers: [baseDriver],
        grantedFolders: [grantDir],
      });
      await host3.sendTurn({
        threadId: profileThread.id,
        text: "[chunks:Folder read turn]",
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
      assert.equal(listedProviders.length, 4);
      assert.deepEqual(
        listedProviders.map((p) => p.id).sort(),
        ["agy", "codex", "fake", "gemini"],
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
