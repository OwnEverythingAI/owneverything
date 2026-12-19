import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { FakeDriver } from "./providers/fake-driver.ts";
import type { ProviderDriver } from "./providers/types.ts";
import { ThreadStore } from "./store/thread-store.ts";
import { ThreadHost } from "./thread-host.ts";
import type { ThreadEvent } from "../shared/thread-contract.ts";
import { WorkspaceConnectionRegistry } from "./workspace-connection.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

async function createMockHttpServer(): Promise<{
  readonly server: http.Server;
  readonly baseUrl: string;
}> {
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/actions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          result: [{ id: "mem-s3-chal", name: "Alice", role: "owner" }],
        }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { server, baseUrl };
}

describe("Stage 3 Challenger Regressions", () => {
  it("queued follow-up resetting modelOverride=null and effort=null on the same provider clears prior turn model/effort on drain", async () => {
    const dir = makeTempDir("oe-s3-chal-qreset-");
    const { server, baseUrl } = await createMockHttpServer();
    const store = await ThreadStore.open({
      dbPath: path.join(dir, "threads.db"),
      blobsDir: path.join(dir, "blobs"),
    });
    const events: ThreadEvent[] = [];
    const connRegistry = new WorkspaceConnectionRegistry({ store });
    await connRegistry.connectPaired({
      id: "ws-s3-qreset",
      name: "Stage 3 QReset",
      baseUrl,
      token: "tok",
      installationId: "inst-s3-qreset",
      memberId: "mem-s3-chal",
    });

    const host = new ThreadHost({
      store,
      appDataDir: dir,
      resolvedPath: process.env["PATH"] ?? "",
      drivers: [new FakeDriver({ id: "codex", chunkDelayMs: 30 })],
      defaultProviderId: "codex",
      connectionRegistry: connRegistry,
      hooks: { onThreadEvent: (ev) => events.push(ev) },
    });

    try {
      const created = await host.createAndSend({
        clientRequestId: "cr-qreset-1",
        workspaceConnectionId: "ws-s3-qreset",
        text: "[delay:45]Turn 1 explicit codex gpt-5.4 high",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "high",
      });
      const tid = created.thread.id;

      // While Turn 1 is active with (codex, gpt-5.4, high), reset composer to Default
      // (modelOverride: null, effort: null) on the same provider and queue follow-up.
      const q2 = await host.enqueueFollowUp({
        threadId: tid,
        text: "Turn 2 queued reset to Default",
        providerId: "codex",
        modelOverride: null,
        effort: null,
      });
      assert.equal(q2.queued, true);

      await waitUntil(
        () =>
          events.filter(
            (e) => e.threadId === tid && e.kind === "turn_completed",
          ).length >= 2,
      );

      const snap = await store.getThreadSnapshot(tid);
      assert.equal(snap.turns.length, 2);
      const drainedTurn = snap.turns[1]!;
      assert.equal(drainedTurn.triggerKind, "queued_follow_up");
      assert.equal(drainedTurn.providerId, "codex");
      assert.equal(
        drainedTurn.model,
        null,
        "Queued follow-up with explicit modelOverride=null on same provider must reset model to null",
      );
      assert.equal(
        drainedTurn.effort,
        null,
        "Queued follow-up with explicit effort=null on same provider must reset effort to null",
      );
    } finally {
      await host.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("interrupting mid-flight during applySelection does not leave cached session model desynchronized from remote session", async () => {
    const dir = makeTempDir("oe-s3-chal-apply-int-");
    const { server, baseUrl } = await createMockHttpServer();
    const store = await ThreadStore.open({
      dbPath: path.join(dir, "threads.db"),
      blobsDir: path.join(dir, "blobs"),
    });
    const events: ThreadEvent[] = [];
    const connRegistry = new WorkspaceConnectionRegistry({ store });
    await connRegistry.connectPaired({
      id: "ws-s3-apply-int",
      name: "Stage 3 Apply Int",
      baseUrl,
      token: "tok",
      installationId: "inst-s3-apply-int",
      memberId: "mem-s3-chal",
    });

    let applyCalls = 0;
    let releaseApply!: () => void;
    let applyGate: Promise<void> | null = null;
    let remoteModel: string | null = null;
    const executedRemoteModels: Array<string | null> = [];

    const inner = new FakeDriver({ id: "codex", chunkDelayMs: 5 });
    const driver: ProviderDriver = {
      capabilities: inner.capabilities,
      probe: (rp, op) => inner.probe(rp, op),
      startOrResumeSession: async (params, emit) => {
        remoteModel = params.model ?? null;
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
          applySelection: async (sel) => {
            applyCalls += 1;
            if (applyGate) {
              await applyGate;
            }
            remoteModel = sel.model;
            return true;
          },
          sendTurn: async (input) => {
            executedRemoteModels.push(remoteModel);
            return handle.sendTurn(input);
          },
          interrupt: () => handle.interrupt(),
          resolveInteraction: (iid, res) =>
            handle.resolveInteraction(iid, res),
          close: () => handle.close(),
        };
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir: dir,
      resolvedPath: process.env["PATH"] ?? "",
      drivers: [driver],
      defaultProviderId: "codex",
      connectionRegistry: connRegistry,
      hooks: { onThreadEvent: (ev) => events.push(ev) },
    });

    try {
      const created = await host.createAndSend({
        clientRequestId: "cr-apply-int-1",
        workspaceConnectionId: "ws-s3-apply-int",
        text: "Turn 1 on gpt-5.4",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "high",
      });
      const tid = created.thread.id;
      await waitUntil(() =>
        events.some(
          (e) =>
            e.turnId === created.sendResult.turnId &&
            e.kind === "turn_completed",
        ),
      );

      // Start Turn 2 switching to gpt-5.3-codex, pause inside applySelection, and interrupt Turn 2 mid-flight.
      applyGate = new Promise<void>((resolve) => {
        releaseApply = resolve;
      });
      const t2 = await host.sendTurn({
        threadId: tid,
        text: "Turn 2 interrupted mid applySelection",
        providerId: "codex",
        model: "gpt-5.3-codex",
        effort: "high",
      });
      await waitUntil(() => applyCalls === 1);
      await host.interrupt(tid);
      await waitUntil(() =>
        events.some(
          (e) => e.turnId === t2.turnId && e.kind === "turn_interrupted",
        ),
      );

      // Remote applySelection completes after interrupt, mutating remoteModel -> gpt-5.3-codex.
      releaseApply();
      applyGate = null;
      await new Promise((r) => setTimeout(r, 40));

      // Turn 3 requests gpt-5.4 again: ThreadHost must not reuse a stale session pointing at gpt-5.3-codex.
      const t3 = await host.sendTurn({
        threadId: tid,
        text: "Turn 3 back to gpt-5.4",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "high",
      });
      await waitUntil(() =>
        events.some(
          (e) => e.turnId === t3.turnId && e.kind === "turn_completed",
        ),
      );

      assert.deepEqual(executedRemoteModels, ["gpt-5.4", "gpt-5.4"]);
    } finally {
      await host.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("postApply commit fence rejects turn when workspace connection goes offline during mid-flight applySelection", async () => {
    const dir = makeTempDir("oe-s3-chal-apply-offline-");
    const { server, baseUrl } = await createMockHttpServer();
    const store = await ThreadStore.open({
      dbPath: path.join(dir, "threads.db"),
      blobsDir: path.join(dir, "blobs"),
    });
    const events: ThreadEvent[] = [];
    const connRegistry = new WorkspaceConnectionRegistry({ store });
    await connRegistry.connectPaired({
      id: "ws-s3-apply-off",
      name: "Stage 3 Apply Offline",
      baseUrl,
      token: "tok",
      installationId: "inst-s3-apply-off",
      memberId: "mem-s3-chal",
    });

    let applyCalls = 0;
    let releaseApply!: () => void;
    let applyGate: Promise<void> | null = null;
    let sentWhileOffline = false;

    const inner = new FakeDriver({ id: "codex", chunkDelayMs: 5 });
    const driver: ProviderDriver = {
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
          applySelection: async () => {
            applyCalls += 1;
            if (applyGate) {
              await applyGate;
            }
            return true;
          },
          sendTurn: async (input) => {
            if (applyCalls > 0) {
              sentWhileOffline = true;
            }
            return handle.sendTurn(input);
          },
          interrupt: () => handle.interrupt(),
          resolveInteraction: (iid, res) =>
            handle.resolveInteraction(iid, res),
          close: () => handle.close(),
        };
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir: dir,
      resolvedPath: process.env["PATH"] ?? "",
      drivers: [driver],
      defaultProviderId: "codex",
      connectionRegistry: connRegistry,
      hooks: { onThreadEvent: (ev) => events.push(ev) },
    });

    try {
      const created = await host.createAndSend({
        clientRequestId: "cr-apply-off-1",
        workspaceConnectionId: "ws-s3-apply-off",
        text: "Turn 1 while connected",
        providerId: "codex",
        model: "gpt-5.4",
      });
      const tid = created.thread.id;
      await waitUntil(() =>
        events.some(
          (e) =>
            e.turnId === created.sendResult.turnId &&
            e.kind === "turn_completed",
        ),
      );

      applyGate = new Promise<void>((resolve) => {
        releaseApply = resolve;
      });
      const t2 = await host.sendTurn({
        threadId: tid,
        text: "Turn 2 while connection goes offline mid-applySelection",
        providerId: "codex",
        model: "gpt-5.3-codex",
      });
      await waitUntil(() => applyCalls === 1);

      await connRegistry.markOffline("ws-s3-apply-off");
      releaseApply();
      applyGate = null;

      await waitUntil(() =>
        events.some(
          (e) =>
            e.turnId === t2.turnId &&
            (e.kind === "turn_failed" || e.kind === "turn_completed"),
        ),
      );

      const terminalEv = events.find(
        (e) =>
          e.turnId === t2.turnId &&
          (e.kind === "turn_failed" || e.kind === "turn_completed"),
      );
      assert.equal(
        terminalEv?.kind,
        "turn_failed",
        "Turn must fail closed when workspace connection goes offline during applySelection",
      );
      assert.equal(sentWhileOffline, false);
    } finally {
      await host.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });
});
