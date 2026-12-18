import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ThreadStore, resolveSqliteWorkerPath } from "./thread-store.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ThreadStore + SQLite worker", () => {
  it("resolves sqlite-worker.mjs before sqlite-worker.ts", () => {
    const dir = makeTempDir("oe-worker-res-");
    const tsFile = path.join(dir, "sqlite-worker.ts");
    const mjsFile = path.join(dir, "sqlite-worker.mjs");
    fs.writeFileSync(tsFile, "// ts");
    assert.equal(resolveSqliteWorkerPath(dir), tsFile);
    fs.writeFileSync(mjsFile, "// mjs");
    assert.equal(resolveSqliteWorkerPath(dir), mjsFile);
  });

  it("enforces WAL, foreign_keys, synchronous=FULL, 0700/0600 permissions, and creates all 15 v1 tables", async () => {
    const appDataDir = path.join(makeTempDir("oe-store-"), "data");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });

    try {
      const info = await store.getSchemaInfo();
      assert.equal(info.migrations.length, 3);
      assert.equal(info.migrations[0]!.version, 1);
      assert.equal(info.migrations[1]!.version, 2);
      assert.equal(info.migrations[2]!.version, 3);
      assert.equal(
        String(info.pragmas["journalMode"] && (info.pragmas["journalMode"] as { journal_mode: string }).journal_mode).toLowerCase(),
        "wal",
      );
      assert.equal(
        (info.pragmas["foreignKeys"] as { foreign_keys: number }).foreign_keys,
        1,
      );
      assert.equal(
        (info.pragmas["synchronous"] as { synchronous: number }).synchronous,
        2,
      );
      assert.equal(
        (info.pragmas["busyTimeout"] as { timeout: number }).timeout,
        5000,
      );

      const expectedTables = [
        "child_processes",
        "device_execution_grants",
        "interactions",
        "messages",
        "paused_checkpoints",
        "provider_sessions",
        "queued_inputs",
        "schema_migrations",
        "thread_events",
        "thread_records",
        "thread_view_state",
        "thread_workspaces",
        "threads",
        "tool_executions",
        "turns",
        "workspace_connections",
      ];
      for (const table of expectedTables) {
        assert.ok(info.tables.includes(table), `Missing table: ${table}`);
      }

      if (process.platform !== "win32") {
        assert.equal(fs.statSync(appDataDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
        for (const suffix of ["-wal", "-shm"]) {
          const p = `${dbPath}${suffix}`;
          if (fs.existsSync(p)) {
            assert.equal(fs.statSync(p).mode & 0o777, 0o600);
          }
        }
      }
    } finally {
      await store.close();
    }
  });

  it("commits synchronously across close/reopen and spills >32KiB outputs to 0600 blobs", async () => {
    const appDataDir = makeTempDir("oe-store-spill-");
    const dbPath = path.join(appDataDir, "threads.db");

    const store1 = await ThreadStore.open({ dbPath });
    let blobPath: string | null = null;
    const hugeText = "X".repeat(40 * 1024);

    try {
      await store1.upsertConnection({
        id: "local",
        kind: "local",
        name: "Local Studio",
        baseUrl: "http://127.0.0.1:4100",
        installationId: "inst-1",
        memberId: "user-1",
        memberRole: "owner",
        generation: 1,
        status: "connected",
        updatedAt: new Date().toISOString(),
      });

      const conn = await store1.getConnection("local");
      await store1.createThread({
        id: "th-1",
        title: "Test thread",
        workspaceConnectionId: "local",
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
        connection: conn,
      });

      await store1.acceptTurn({
        threadId: "th-1",
        turnId: "turn-1",
        userMessageId: "msg-u1",
        text: "Hello",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });

      const assistantMsg = await store1.upsertMessage({
        id: "msg-a1",
        threadId: "th-1",
        turnId: "turn-1",
        role: "assistant",
        content: { text: hugeText },
        finalized: true,
      });
      assert.ok(assistantMsg.blobPath, "Expected >32KiB message to spill to blob");
      blobPath = assistantMsg.blobPath;
      assert.equal(assistantMsg.content.truncated, true);
      assert.equal(assistantMsg.content.byteLen, 40 * 1024);
      assert.ok(assistantMsg.content.text.length <= 4096);

      await store1.logToolIntent({
        id: "exec-1",
        threadId: "th-1",
        turnId: "turn-1",
        workspaceConnectionId: "local",
        canonicalAction: "crm.contact.list",
        viaTool: "crm_contact_list",
        riskTier: "read",
        retryKey: "retry-1",
        inputSummary: { limit: 100 },
      });
      const updatedTool = await store1.updateToolExecution({
        id: "exec-1",
        status: "succeeded",
        receipt: { output: hugeText },
      });
      assert.equal(updatedTool.receipt?.["truncated"], true);
      assert.ok(typeof updatedTool.receipt?.["blobPath"] === "string");

      if (process.platform !== "win32") {
        assert.equal(fs.statSync(blobPath).mode & 0o777, 0o600);
      }
      assert.equal(await store1.readBlob(blobPath), hugeText);
      await assert.rejects(() => store1.readBlob(path.join(appDataDir, "threads.db")));
    } finally {
      await store1.close();
    }

    const store2 = await ThreadStore.open({ dbPath });
    try {
      const snapshot = await store2.getThreadSnapshot("th-1");
      assert.equal(snapshot.thread.title, "Test thread");
      assert.equal(snapshot.messages.length, 2);
      assert.equal(snapshot.messages[1]!.blobPath, blobPath);
      assert.equal(snapshot.toolExecutions.length, 1);
      assert.equal(snapshot.toolExecutions[0]!.status, "succeeded");
    } finally {
      await store2.close();
    }
  });

  it("persists v2 argsHash/commandName/marker, strips large receipt fields on spill, and lists unreconciled tool executions", async () => {
    const appDataDir = makeTempDir("oe-store-v2-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });

    try {
      await store.createThread({
        id: "th-v2",
        title: "V2 Thread",
        workspaceConnectionId: "ws-v2",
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
      });

      const binding = await store.upsertThreadWorkspaceBinding({
        threadId: "th-v2",
        workspaceConnectionId: "ws-v2",
        alias: "V2 WS",
        installationId: "inst-v2",
        memberId: "alice",
        connectionGeneration: 1,
      });
      assert.equal(binding.memberId, "alice");
      const fetchedBinding = await store.getThreadWorkspaceBinding("th-v2", "ws-v2");
      assert.equal(fetchedBinding?.installationId, "inst-v2");

      await store.acceptTurn({
        threadId: "th-v2",
        turnId: "turn-v2",
        userMessageId: "msg-v2",
        text: "go",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });

      await store.logToolIntent({
        id: "exec-v2",
        threadId: "th-v2",
        turnId: "turn-v2",
        workspaceConnectionId: "ws-v2",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "internal_write",
        retryKey: "rk-v2",
        argsHash: "hash-abc",
        inputSummary: { id: "deal-1" },
        status: "dispatched",
      });

      // Even if parent turn transitions to interrupted, listUnreconciledToolExecutions still finds it
      await store.updateTurnStatus({
        turnId: "turn-v2",
        threadId: "th-v2",
        status: "interrupted",
      });
      const unreconciled = await store.listUnreconciledToolExecutions();
      assert.equal(unreconciled.length, 1);
      assert.equal(unreconciled[0]!.argsHash, "hash-abc");

      // Large nested receipt (no top-level `output`) spills cleanly without spreading original keys
      const updated = await store.updateToolExecution({
        id: "exec-v2",
        status: "succeeded",
        receipt: {
          structuredContent: { ok: true, data: "Z".repeat(48 * 1024) },
          extraHuge: "W".repeat(48 * 1024),
        },
      });
      assert.equal(updated.receipt?.["spilled"], true);
      assert.equal(updated.receipt?.["truncated"], true);
      assert.equal(updated.receipt?.["retryKey"], "rk-v2");
      assert.equal(updated.receipt?.["canonicalAction"], "crm.deal.update");
      assert.equal(updated.receipt?.["structuredContent"], undefined);
      assert.equal(updated.receipt?.["extraHuge"], undefined);
      assert.ok(Buffer.byteLength(JSON.stringify(updated.receipt), "utf8") <= 16 * 1024);

      await store.registerChildProcess({
        pid: 99999,
        pgid: 99999,
        startedAtMs: Date.now(),
        kind: "codex",
        commandName: "codex",
        marker: "OE_LEDGER_MARKER",
        threadId: "th-v2",
      });
      const running = await store.listRunningChildProcesses();
      assert.equal(running[0]!.commandName, "codex");
      assert.equal(running[0]!.marker, "OE_LEDGER_MARKER");

      // Paused checkpoints & device execution grants RPCs
      await store.upsertPausedCheckpoint({
        workspaceId: "ws-v2",
        approvalId: "appr-v2",
        expectedVersion: 1,
        scheduleId: "sched-v2",
        scheduleRunId: "run-v2",
        leaseToken: "lease-v2",
        wakeAgentId: null,
        threadId: "th-v2",
        checkpoint: {
          pipelineId: "pipe-v2",
          stepIndex: 0,
          totalSteps: 1,
          stepTitle: "Step 1",
          commandPreview: "node -e ok",
          remainingSteps: [],
          resumeContext: {},
        },
        priorOutputs: ["ok"],
      });
      const cps = await store.listPausedCheckpoints();
      assert.equal(cps.length, 1);
      assert.equal(cps[0]!.approvalId, "appr-v2");

      await store.upsertDeviceExecutionGrant({
        id: "grant-v2",
        workspaceId: "ws-v2",
        memberId: "alice",
        scheduleId: "sched-v2",
        commandIdentity: "node",
        workingDir: "/tmp",
        configVersion: "v1",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      assert.equal((await store.listDeviceExecutionGrants("ws-v2")).length, 1);
      await store.revokeDeviceExecutionGrant("grant-v2");
      const grantsAfter = await store.listDeviceExecutionGrants("ws-v2");
      assert.equal(grantsAfter[0]!.status, "revoked");
      assert.ok(grantsAfter[0]!.invalidatedAt);

      // v3 provider_sessions capability_profile persistence across close/reopen
      await store.upsertProviderSession({
        id: "ps-v3-typed",
        threadId: "th-v2",
        providerId: "codex",
        providerVersion: "1.0.0",
        remoteSessionId: "rem-v3-typed",
        model: null,
        effort: null,
        configGeneration: 1,
        capabilityProfile: "code-execution",
        environmentKind: "workspace-only",
        cwd: appDataDir,
        status: "idle",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await store.upsertProviderSession({
        id: "ps-v3-legacy",
        threadId: "th-v2",
        providerId: "codex",
        providerVersion: "1.0.0",
        remoteSessionId: "rem-v3-legacy",
        model: null,
        effort: null,
        configGeneration: 1,
        capabilityProfile: null,
        environmentKind: "workspace-only",
        cwd: appDataDir,
        status: "idle",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await store.close();

      const reopened = await ThreadStore.open({ dbPath });
      try {
        const snap = await reopened.getThreadSnapshot("th-v2");
        const list = await reopened.listProviderSessions("th-v2");
        assert.equal(snap.providerSessions.length, 2);
        assert.equal(list.length, 2);
        assert.equal(
          snap.providerSessions.find((p) => p.id === "ps-v3-typed")?.capabilityProfile,
          "code-execution",
        );
        assert.equal(
          list.find((p) => p.id === "ps-v3-legacy")?.capabilityProfile,
          null,
        );
      } finally {
        await reopened.close();
      }
    } finally {
      await store.close().catch(() => {});
    }
  });
});
