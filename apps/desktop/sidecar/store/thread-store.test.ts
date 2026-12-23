import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
  clampLocalApprovalMode,
  resolveEffectiveLocalApprovalMode,
} from "../../shared/thread-contract.ts";
import { buildFts5PrefixQuery } from "./sqlite-worker.ts";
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
      assert.equal(info.migrations.length, 20);
      assert.equal(info.migrations[0]!.version, 1);
      assert.equal(info.migrations[1]!.version, 2);
      assert.equal(info.migrations[2]!.version, 3);
      assert.equal(info.migrations[3]!.version, 4);
      assert.equal(info.migrations[4]!.version, 5);
      assert.equal(info.migrations[5]!.version, 6);
      assert.equal(info.migrations[6]!.version, 7);
      assert.equal(info.migrations[7]!.version, 8);
      assert.equal(info.migrations[8]!.version, 9);
      assert.equal(info.migrations[9]!.version, 10);
      assert.equal(info.migrations[10]!.version, 11);
      assert.equal(info.migrations[11]!.version, 12);
      assert.equal(info.migrations[12]!.version, 13);
      assert.equal(info.migrations[13]!.version, 14);
      assert.equal(info.migrations[14]!.version, 15);
      assert.equal(info.migrations[15]!.version, 16);
      assert.equal(info.migrations[16]!.version, 17);
      assert.equal(info.migrations[17]!.version, 18);
      assert.equal(info.migrations[18]!.version, 19);
      assert.equal(info.migrations[19]!.version, 20);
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
        "compose_drafts",
        "delegation_batches",
        "device_execution_grants",
        "interactions",
        "local_repository_checkouts",
        "messages",
        "paused_checkpoints",
        "project_default_dismissals",
        "project_default_environments",
        "provider_sessions",
        "queued_inputs",
        "schema_migrations",
        "thread_environment_revisions",
        "thread_environment_roots",
        "thread_events",
        "thread_records",
        "thread_view_state",
        "thread_workspaces",
        "threads",
        "tool_executions",
        "turns",
        "workspace_composer_defaults",
        "workspace_connections",
        "workspace_repositories",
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
      assert.ok((assistantMsg.content.text ?? "").length <= 4096);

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
      assert.equal(
        (await store.listDeviceExecutionGrants("ws-v2", "alice")).length,
        1,
      );
      await store.revokeDeviceExecutionGrant("grant-v2");
      const grantsAfter = await store.listDeviceExecutionGrants(
        "ws-v2",
        "alice",
      );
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

  it("supports FTS5 search, safe query quoting, backfill triggers, and preserves workspace_approval_link on stranded turns", async () => {
    const appDataDir = makeTempDir("oe-store-fts-");
    const dbPath = path.join(appDataDir, "threads.db");

    // Verify FTS5 prefix sanitizer neutralizes keywords and returns null for punctuation-only
    assert.equal(buildFts5PrefixQuery("   --- ??? *** "), null);
    assert.equal(
      buildFts5PrefixQuery('acme AND OR NOT NEAR "deal"'),
      '"acme"* "AND"* "OR"* "NOT"* "NEAR"* "deal"*',
    );

    const store = await ThreadStore.open({ dbPath });
    try {
      const conn = await store.upsertConnection({
        id: "ws-fts",
        kind: "local",
        name: "FTS Workspace",
        baseUrl: "http://127.0.0.1:4100",
        installationId: "inst-fts",
        memberId: "m-fts",
        memberRole: "owner",
        generation: 1,
        status: "connected",
        updatedAt: new Date().toISOString(),
      });

      await store.createThread({
        id: "th-title",
        title: "Quarterly Revenue Forecast",
        workspaceConnectionId: "ws-fts",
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

      await store.createThread({
        id: "th-msg",
        title: "General Notes",
        workspaceConnectionId: "ws-fts",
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

      await store.acceptTurn({
        threadId: "th-msg",
        turnId: "turn-fts-1",
        userMessageId: "msg-fts-u1",
        text: "Investigate <b>Acme</b> renewal pipeline AND OR NOT NEAR",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });

      await store.upsertThreadRecord({
        threadId: "th-msg",
        workspaceId: "inst-fts",
        module: "crm",
        entity: "deal",
        recordId: "deal-fts-1",
        label: "Zeta Enterprise Expansion",
      });

      // Title match
      const titleHits = await store.searchThreads({ query: "forecast" });
      assert.equal(titleHits.length, 1);
      assert.equal(titleHits[0]!.thread.id, "th-title");
      assert.equal(titleHits[0]!.matchKind, "title");

      // Message match with FTS5 operators + HTML stripping in snippet
      const msgHits = await store.searchThreads({ query: "Acme AND OR NOT NEAR" });
      assert.equal(msgHits.length, 1);
      assert.equal(msgHits[0]!.thread.id, "th-msg");
      assert.equal(msgHits[0]!.matchKind, "message");
      assert.ok(!msgHits[0]!.snippet.includes("<b>"));
      assert.ok(msgHits[0]!.snippet.length <= 180);

      // Record match + 5-part PK update trigger sync
      const recHits1 = await store.searchThreads({ query: "Zeta" });
      assert.equal(recHits1.length, 1);
      assert.equal(recHits1[0]!.matchKind, "record");

      await store.upsertThreadRecord({
        threadId: "th-msg",
        workspaceId: "inst-fts",
        module: "crm",
        entity: "deal",
        recordId: "deal-fts-1",
        label: "Omega Enterprise Expansion",
      });
      assert.equal((await store.searchThreads({ query: "Zeta" })).length, 0);
      assert.equal((await store.searchThreads({ query: "Omega" })).length, 1);

      // Punctuation-only query returns [] safely without MATCH error
      assert.deepEqual(await store.searchThreads({ query: "??? !!! ***" }), []);

      // workspace_approval_link is returned by listPendingApprovalInteractions and excluded from listStrandedTurns
      await store.createInteraction({
        id: "int-appr-1",
        threadId: "th-msg",
        turnId: null,
        kind: "workspace_approval_link",
        title: "Approval required",
        payload: { workspaceId: "ws-fts", approvalId: "appr-fts-1" },
      });
      const pendingAppr = await store.listPendingApprovalInteractions(
        "ws-fts",
        "appr-fts-1",
      );
      assert.equal(pendingAppr.length, 1);
      const stranded = await store.listStrandedTurns();
      assert.equal(stranded[0]!.pendingInteractions.length, 0);

      // Archive filtering & limit clamping
      await store.archiveThread("th-title", true);
      assert.equal(
        (await store.searchThreads({ query: "forecast" })).length,
        0,
      );
      assert.equal(
        (await store.searchThreads({ query: "forecast", includeArchived: true }))
          .length,
        1,
      );

      // Verify migration v4 backfill works on pre-v4 DB rows
      await store.close();
      const raw = new DatabaseSync(dbPath);
      raw.exec("DELETE FROM threads_fts; DELETE FROM messages_fts; DELETE FROM thread_records_fts; DELETE FROM schema_migrations WHERE version = 4;");
      raw.close();

      const upgraded = await ThreadStore.open({ dbPath });
      try {
        const backfilled = await upgraded.searchThreads({
          query: "Omega",
        });
        assert.equal(backfilled.length, 1);
        assert.equal(backfilled[0]!.thread.id, "th-msg");
        await upgraded.close();
      } finally {
        await upgraded.close().catch(() => {});
      }

      // Overwriting valid JSON message with malformed JSON must purge stale messages_fts row
      const rawInvalid = new DatabaseSync(dbPath);
      rawInvalid
        .prepare("UPDATE messages SET content_json = ? WHERE id = ?")
        .run("{not-valid-json", "msg-fts-u1");
      rawInvalid.close();

      const afterInvalid = await ThreadStore.open({ dbPath });
      try {
        const staleHits = await afterInvalid.searchThreads({ query: "Acme" });
        assert.equal(staleHits.length, 0);
      } finally {
        await afterInvalid.close();
      }
    } finally {
      await store.close().catch(() => {});
    }
  });

  it("migration v5 persists automation metadata, actorKind/agentId/runId, principal-isolated findThreadByScheduleOrRun, and excludes paused_checkpoints from listStrandedTurns", async () => {
    const dbPath = path.join(makeTempDir("oe-store-v5-"), "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const connAlice = {
      id: "ws-v5",
      kind: "paired" as const,
      name: "WS v5",
      baseUrl: "https://v5.example.test",
      installationId: "inst-v5",
      memberId: "alice",
      memberRole: "owner" as const,
      generation: 1,
      status: "connected" as const,
      updatedAt: new Date().toISOString(),
    };

    try {
      await store.upsertConnection(connAlice);
      await store.createThread({
        id: "th-sched-v5",
        title: "Persistent Schedule",
        workspaceConnectionId: "ws-v5",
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
        originKind: "automation",
        originRef: "Daily Digest",
        scheduleId: "sched-1",
        scheduleRunId: "srun-1",
        threadKey: "digest-key",
        connection: connAlice,
      });

      const thLoaded = await store.getThread("th-sched-v5");
      assert.equal(thLoaded?.scheduleId, "sched-1");
      assert.equal(thLoaded?.scheduleRunId, "srun-1");
      assert.equal(thLoaded?.threadKey, "digest-key");
      assert.equal(thLoaded?.agentRunId, null);

      await store.acceptTurn({
        threadId: "th-sched-v5",
        turnId: "turn-srun-1",
        userMessageId: "msg-u-1",
        text: "Run 1",
        attachments: [],
        providerSessionId: null,
        principalKind: "automation",
        triggerKind: "scheduled",
      });
      await store.updateTurnStatus({
        turnId: "turn-srun-1",
        threadId: "th-sched-v5",
        status: "completed",
      });

      // Run 2 advances schedule_run_id on the persistent thread
      const thUpdated = await store.updateThreadRunMetadata({
        threadId: "th-sched-v5",
        scheduleRunId: "srun-2",
      });
      assert.equal(thUpdated.scheduleRunId, "srun-2");

      // Principal-matched findThreadByScheduleOrRun locates both srun-2 and earlier srun-1 (via turns)
      const hitRun1 = await store.findThreadByScheduleOrRun("ws-v5", {
        scheduleRunId: "srun-1",
        installationId: "inst-v5",
        memberId: "alice",
      });
      assert.equal(hitRun1?.id, "th-sched-v5");
      const hitKey = await store.findThreadByScheduleOrRun("ws-v5", {
        threadKey: "digest-key",
        installationId: "inst-v5",
        memberId: "alice",
      });
      assert.equal(hitKey?.id, "th-sched-v5");

      // Swapped or missing principal MUST fail closed -> null
      assert.equal(
        await store.findThreadByScheduleOrRun("ws-v5", {
          scheduleId: "sched-1",
          installationId: "inst-v5",
          memberId: "bob",
        }),
        null,
      );
      assert.equal(
        await store.findThreadByScheduleOrRun("ws-v5", {
          scheduleId: "sched-1",
        }),
        null,
      );

      // Agent run thread + actorKind='agent', agentId, runId
      await store.createThread({
        id: "paired-agent:arun-1",
        title: "Agent Run",
        workspaceConnectionId: "ws-v5",
        executionPolicy: thLoaded!.executionPolicy,
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "agent_run",
        originRef: "agent-alpha",
        agentRunId: "arun-1",
        connection: connAlice,
      });
      await store.acceptTurn({
        threadId: "paired-agent:arun-1",
        turnId: "turn-arun-1",
        userMessageId: "msg-a-1",
        text: "Execute",
        attachments: [],
        providerSessionId: null,
        principalKind: "automation",
        triggerKind: "agent_run",
      });
      const loggedExec = await store.logToolIntent({
        id: "te-v5-agent",
        threadId: "paired-agent:arun-1",
        turnId: "turn-arun-1",
        workspaceConnectionId: "ws-v5",
        canonicalAction: "crm.deal.update",
        viaTool: "crm_deal_update",
        riskTier: "internal_write",
        retryKey: "rk-v5-agent-1",
        inputSummary: { id: "d-1" },
        actorKind: "agent",
        agentId: "agent-alpha",
        runId: "arun-1",
      });
      assert.equal(loggedExec.actorKind, "agent");
      assert.equal(loggedExec.agentId, "agent-alpha");
      assert.equal(loggedExec.runId, "arun-1");

      const agentHit = await store.findThreadByScheduleOrRun("ws-v5", {
        agentRunId: "arun-1",
        installationId: "inst-v5",
        memberId: "alice",
      });
      assert.equal(agentHit?.id, "paired-agent:arun-1");

      // Paused checkpoint turn in waiting_interaction is excluded from listStrandedTurns
      await store.acceptTurn({
        threadId: "th-sched-v5",
        turnId: "turn-srun-2-s0",
        userMessageId: "msg-s-2",
        text: "Paused pipeline step",
        attachments: [],
        providerSessionId: null,
        principalKind: "automation",
        triggerKind: "scheduled",
      });
      await store.updateTurnStatus({
        turnId: "turn-srun-2-s0",
        threadId: "th-sched-v5",
        status: "waiting_interaction",
      });
      await store.upsertPausedCheckpoint({
        workspaceId: "ws-v5",
        approvalId: "appr-cp-v5",
        expectedVersion: 1,
        scheduleId: "sched-1",
        scheduleRunId: "srun-2",
        leaseToken: "lease-v5",
        wakeAgentId: null,
        threadId: "th-sched-v5",
        checkpoint: {
          pipelineId: "schedule:sched-1:srun-2",
          scheduleId: "sched-1",
          scheduleRunId: "srun-2",
          stepIndex: 0,
          totalSteps: 1,
          stepTitle: "Step 0",
          commandPreview: "echo ok",
          workingDir: null,
          remainingSteps: [],
          resumeContext: {},
        },
        priorOutputs: [],
      });

      // Unrelated waiting_interaction turn on same thread MUST still appear in listStrandedTurns,
      // while turn-scoped sourceTurnId workspace_approval_link turn stays excluded.
      await store.acceptTurn({
        threadId: "th-sched-v5",
        turnId: "turn-unrelated-wait",
        userMessageId: "msg-s-unrel",
        text: "Interactive waiting turn",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store.updateTurnStatus({
        turnId: "turn-unrelated-wait",
        threadId: "th-sched-v5",
        status: "waiting_interaction",
      });
      await store.acceptTurn({
        threadId: "th-sched-v5",
        turnId: "turn-linked-wait",
        userMessageId: "msg-s-linked",
        text: "Approval-linked turn",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store.updateTurnStatus({
        turnId: "turn-linked-wait",
        threadId: "th-sched-v5",
        status: "waiting_interaction",
      });
      await store.createInteraction({
        id: "int-linked-wait",
        threadId: "th-sched-v5",
        turnId: null,
        kind: "workspace_approval_link",
        title: "Approval required",
        payload: {
          workspaceId: "ws-v5",
          approvalId: "appr-linked-1",
          sourceTurnId: "turn-linked-wait",
        },
      });

      const stranded = await store.listStrandedTurns();
      assert.equal(
        stranded.some((s) => s.turn.id === "turn-srun-2-s0"),
        false,
        "waiting_interaction turn with active paused_checkpoints row must be excluded from listStrandedTurns",
      );
      assert.equal(
        stranded.some((s) => s.turn.id === "turn-linked-wait"),
        false,
        "waiting_interaction turn matching workspace_approval_link sourceTurnId must be excluded",
      );
      assert.equal(
        stranded.some((s) => s.turn.id === "turn-unrelated-wait"),
        true,
        "unrelated waiting_interaction turn on same thread must remain stranded for boot reconciliation",
      );
      assert.equal(
        stranded.some((s) => s.turn.id === "turn-arun-1"),
        true,
        "accepted/running turn without paused checkpoint remains stranded",
      );
    } finally {
      await store.close();
    }
  });

  it("supports M1 acceptOrEnqueueTurn idempotency, live-blob cleanup, bounded snapshot/messages/events, toolCalls projection, and getMessageBlob fallback", async () => {
    const appDataDir = path.join(makeTempDir("oe-store-m1-"), "data");
    const dbPath = path.join(appDataDir, "threads.db");
    const blobsDir = path.join(appDataDir, "blobs");
    const store = await ThreadStore.open({ dbPath, blobsDir });

    try {
      await store.createThread({
        id: "th-m1",
        title: "New thread",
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
      });

      // 1. acceptOrEnqueueTurn auto-titles, syncs providerId/model, sets eventSeq === event.seq, and deduplicates clientRequestId
      const first = await store.acceptOrEnqueueTurn({
        threadId: "th-m1",
        turnId: "turn-m1-1",
        userMessageId: "msg-m1-u1",
        text: "# Help me summarize Q4 pipeline numbers",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "fake",
        model: "fake-fast",
        clientRequestId: "creq-1",
      });
      assert.equal(first.queued, false);
      assert.equal(first.idempotentHit, false);
      assert.equal(first.thread.title, "Help me summarize Q4 pipeline numbers");
      assert.equal(first.thread.providerId, "fake");
      assert.equal(first.thread.model, "fake-fast");
      assert.equal(first.userMessage.eventSeq, first.event.seq);
      assert.ok(
        first.updatedThreadEvents.some((e) => e.kind === "thread_updated"),
      );

      // Duplicate clientRequestId returns exact idempotent turn without creating a queued input or second turn
      const dupTurn = await store.acceptOrEnqueueTurn({
        threadId: "th-m1",
        turnId: "turn-m1-dup",
        userMessageId: "msg-m1-dup",
        text: "Should be deduplicated",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        clientRequestId: "creq-1",
      });
      assert.equal(dupTurn.queued, false);
      assert.equal(dupTurn.idempotentHit, true);
      assert.equal(dupTurn.turn.id, "turn-m1-1");

      // 2. Active turn causes second distinct request to enqueue atomically with clientRequestId idempotency
      const queued1 = await store.acceptOrEnqueueTurn({
        threadId: "th-m1",
        turnId: "turn-m1-q",
        userMessageId: "msg-m1-q",
        queuedInputIdForEnqueue: "qi-m1-1",
        text: "Follow up question",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        clientRequestId: "creq-2",
      });
      assert.equal(queued1.queued, true);
      assert.equal(queued1.queuedInput.id, "qi-m1-1");

      const dupQueue = await store.acceptOrEnqueueTurn({
        threadId: "th-m1",
        turnId: "turn-m1-q-dup",
        userMessageId: "msg-m1-q-dup",
        text: "Follow up question",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        clientRequestId: "creq-2",
      });
      assert.equal(dupQueue.queued, true);
      assert.equal(dupQueue.idempotentHit, true);
      assert.equal(dupQueue.queuedInput.id, "qi-m1-1");

      // peekHeadQueuedInput reads without mutating status
      const peeked = await store.peekHeadQueuedInput("th-m1");
      assert.equal(peeked?.id, "qi-m1-1");
      assert.equal(peeked?.status, "queued");

      // 3. Live temp spill uses live-<id>.txt while unfinalized, then moves to SHA-256 blob & unlinks temp on finalization
      const hugeBody = "X".repeat(38 * 1024);
      const hugeReasoning = "R".repeat(35 * 1024);
      const liveMsg = await store.upsertMessage({
        id: "msg-m1-a1",
        threadId: "th-m1",
        turnId: "turn-m1-1",
        role: "assistant",
        content: {
          text: hugeBody,
          reasoning: hugeReasoning,
          blocks: [
            { id: "b-r", kind: "reasoning", text: hugeReasoning },
            { id: "b-a", kind: "answer", text: hugeBody },
          ],
        },
        finalized: false,
      });
      assert.ok(liveMsg.blobPath?.endsWith("live-msg-m1-a1.txt"));
      assert.ok(fs.existsSync(liveMsg.blobPath!));
      assert.ok(
        fs.existsSync(path.join(blobsDir, "live-msg-m1-a1-reasoning.txt")),
      );

      const finalMsg = await store.upsertMessage({
        id: "msg-m1-a1",
        threadId: "th-m1",
        turnId: "turn-m1-1",
        role: "assistant",
        content: {
          text: hugeBody,
          reasoning: hugeReasoning,
          blocks: [
            { id: "b-r", kind: "reasoning", text: hugeReasoning },
            { id: "b-a", kind: "answer", text: hugeBody },
          ],
        },
        finalized: true,
      });
      assert.ok(finalMsg.blobPath);
      assert.ok(!finalMsg.blobPath!.includes("live-msg-m1-a1"));
      assert.equal(
        fs.existsSync(path.join(blobsDir, "live-msg-m1-a1.txt")),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(blobsDir, "live-msg-m1-a1-reasoning.txt")),
        false,
      );

      // getMessageBlob works for spilled blob AND inline fallback (blobPath == null)
      const fetchedBlob = await store.getMessageBlob("th-m1", "msg-m1-a1");
      assert.equal(fetchedBlob.text, hugeBody);
      assert.equal(fetchedBlob.reasoning, hugeReasoning);
      const inlineBlob = await store.getMessageBlob("th-m1", "msg-m1-u1");
      assert.equal(inlineBlob.text, "# Help me summarize Q4 pipeline numbers");

      // 4. tool_call events reduce into snapshot.toolCalls
      await store.appendThreadEvent({
        threadId: "th-m1",
        turnId: "turn-m1-1",
        kind: "tool_call",
        payload: {
          toolCallId: "tc-1",
          toolName: "crm_contact_search",
          canonicalAction: "crm.contact.search",
          riskTier: "read",
          inputSummary: { q: "acme" },
          status: "started",
        },
      });
      await store.appendThreadEvent({
        threadId: "th-m1",
        turnId: "turn-m1-1",
        kind: "tool_call",
        payload: {
          toolCallId: "tc-1",
          toolName: "crm_contact_search",
          canonicalAction: "crm.contact.search",
          riskTier: "read",
          inputSummary: { q: "acme" },
          status: "succeeded",
          output: "found 2",
        },
      });

      await store.updateTurnStatus({
        turnId: "turn-m1-1",
        threadId: "th-m1",
        status: "completed",
        assistantMessageId: "msg-m1-a1",
        eventKind: "turn_completed",
        eventPayload: { turnId: "turn-m1-1" },
      });

      // Retry after queue->turn promotion with clientRequestId creq-2 returns the turn, not the dispatched queuedInput
      const drained = await store.acceptOrEnqueueTurn({
        threadId: "th-m1",
        turnId: "turn-m1-2",
        userMessageId: "msg-m1-u2",
        queuedInputId: "qi-m1-1",
        text: "Follow up question",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "queued_follow_up",
        mode: "drain_queued",
      });
      assert.equal(drained.queued, false);
      assert.equal(drained.turn.id, "turn-m1-2");
      const retryAfterDrain = await store.acceptOrEnqueueTurn({
        threadId: "th-m1",
        turnId: "turn-m1-2-retry",
        userMessageId: "msg-m1-u2-retry",
        text: "Follow up question",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        clientRequestId: "creq-2",
      });
      assert.equal(retryAfterDrain.queued, false);
      assert.equal(retryAfterDrain.idempotentHit, true);
      assert.equal(retryAfterDrain.turn.id, "turn-m1-2");

      // Bounded snapshot & getMessages & bounded listThreadEventsAfter
      const boundedSnap = await store.getThreadSnapshot("th-m1", {
        messageLimit: 1,
      });
      assert.equal(boundedSnap.messages.length, 1);
      assert.equal(boundedSnap.hasMoreMessages, true);
      assert.equal(boundedSnap.oldestMessageSeq, boundedSnap.messages[0]!.seq);

      const fullSnap = await store.getThreadSnapshot("th-m1");
      assert.equal(fullSnap.hasMoreMessages, false);
      assert.equal(fullSnap.toolCalls.length, 1);
      assert.equal(fullSnap.toolCalls[0]!.status, "succeeded");
      assert.equal(fullSnap.toolCalls[0]!.output, "found 2");

      const older = await store.getMessages({
        threadId: "th-m1",
        beforeSeq: boundedSnap.oldestMessageSeq!,
        limit: 10,
      });
      assert.equal(older.messages.length, 2);
      assert.equal(older.hasMore, false);

      const page1 = await store.listThreadEventsAfter("th-m1", 0, 2);
      assert.equal(page1.events.length, 2);
      assert.equal(page1.hasMore, true);
      assert.equal(page1.nextAfterSeq, page1.events[1]!.seq);

      // P2 #8: UTF-8 safe chunked getMessageBlob
      const emojiText = "😀👍".repeat(250);
      await store.upsertMessage({
        id: "msg-utf8-chunk",
        threadId: "th-m1",
        turnId: "turn-m1-2",
        role: "assistant",
        content: { text: emojiText, reasoning: "short reasoning" },
        finalized: true,
      });
      const chunks: string[] = [];
      let offset = 0;
      while (true) {
        const chunk = await store.getMessageBlob("th-m1", "msg-utf8-chunk", {
          offset,
          maxBytes: 700,
        });
        chunks.push(chunk.text);
        if (offset === 0) {
          assert.equal(chunk.reasoning, "short reasoning");
        }
        assert.equal(chunk.totalByteLen, Buffer.byteLength(emojiText, "utf8"));
        if (!chunk.hasMore || chunk.nextOffset === null) {
          assert.equal(chunk.hasMore, false);
          assert.equal(chunk.nextOffset, null);
          break;
        }
        offset = chunk.nextOffset;
      }
      assert.equal(chunks.join(""), emojiText);

      // P2 #8: listThreadEventsAfter & getThreadSnapshot byte caps (< 4 MiB)
      const largeStr = "E".repeat(1.6 * 1024 * 1024);
      await store.appendThreadEvent({
        threadId: "th-m1",
        turnId: "turn-m1-2",
        kind: "tool_summary",
        payload: {
          turnId: "turn-m1-2",
          messageId: "m-ev-1",
          text: largeStr,
        },
      });
      await store.appendThreadEvent({
        threadId: "th-m1",
        turnId: "turn-m1-2",
        kind: "tool_summary",
        payload: {
          turnId: "turn-m1-2",
          messageId: "m-ev-2",
          text: largeStr,
        },
      });
      await store.appendThreadEvent({
        threadId: "th-m1",
        turnId: "turn-m1-2",
        kind: "tool_summary",
        payload: {
          turnId: "turn-m1-2",
          messageId: "m-ev-3",
          text: largeStr,
        },
      });
      const largeEvPage = await store.listThreadEventsAfter(
        "th-m1",
        page1.nextAfterSeq,
        50,
      );
      assert.equal(largeEvPage.hasMore, true);
      assert.ok(
        Buffer.byteLength(JSON.stringify(largeEvPage), "utf8") <= 3.6 * 1024 * 1024,
      );

      // P2 #10: Atomic tool_executions + thread_events across ALL statuses including denied
      await store.logToolIntent({
        id: "te-atomic-1",
        threadId: "th-m1",
        turnId: "turn-m1-2",
        workspaceConnectionId: "local",
        canonicalAction: "crm.deal.delete",
        viaTool: "actions_run_destructive",
        riskTier: "destructive",
        retryKey: "rk-atomic-1",
        inputSummary: { id: "d1" },
      });
      const deniedRes = await store.updateToolExecutionWithEvent({
        id: "te-atomic-1",
        status: "denied",
        errorMessage: "Declined by user",
      });
      assert.equal(deniedRes.toolExecution.status, "denied");
      assert.equal(deniedRes.event.kind, "tool_execution");
      assert.equal(deniedRes.event.payload.toolExecution.status, "denied");

      // P1 #1: propagateUnknownOutcomeToTurnIfTerminal on already-completed turn
      await store.updateTurnStatus({
        turnId: "turn-m1-2",
        threadId: "th-m1",
        status: "completed",
      });
      const prop = await store.propagateUnknownOutcomeToTurnIfTerminal({
        threadId: "th-m1",
        turnId: "turn-m1-2",
      });
      assert.equal(prop.updated, true);
      assert.equal(prop.event?.kind, "turn_unknown_outcome");
      assert.equal(prop.thread?.status, "unknown_outcome");

      // P2 #3 & #4: field="reasoning" pagination + heavy JSON-escaping envelope shrink + oversized single event truncation
      const escapedText = '\n"\u0007'.repeat(350);
      const longReasoning = "Step reasoning detail. ".repeat(60);
      await store.upsertMessage({
        id: "msg-r-chunk",
        threadId: "th-m1",
        turnId: "turn-m1-2",
        role: "assistant",
        content: { text: escapedText, reasoning: longReasoning },
        finalized: true,
      });

      const tChunk0 = await store.getMessageBlob("th-m1", "msg-r-chunk", {
        field: "text",
        offset: 0,
        maxBytes: 700,
      });
      assert.ok(Buffer.byteLength(JSON.stringify(tChunk0), "utf8") <= 700);
      assert.equal(tChunk0.reasoning, undefined);
      assert.equal(tChunk0.reasoningHasMore, true);
      assert.equal(
        tChunk0.reasoningTotalByteLen,
        Buffer.byteLength(longReasoning, "utf8"),
      );

      const textParts: string[] = [tChunk0.text];
      let tOff = tChunk0.nextOffset;
      while (tOff !== null) {
        const nextC = await store.getMessageBlob("th-m1", "msg-r-chunk", {
          field: "text",
          offset: tOff,
          maxBytes: 700,
        });
        assert.ok(Buffer.byteLength(JSON.stringify(nextC), "utf8") <= 700);
        textParts.push(nextC.text);
        tOff = nextC.nextOffset;
      }
      assert.equal(textParts.join(""), escapedText);

      const reasonParts: string[] = [];
      let rOff: number | null = 0;
      while (rOff !== null) {
        const rChunk = await store.getMessageBlob("th-m1", "msg-r-chunk", {
          field: "reasoning",
          offset: rOff,
          maxBytes: 700,
        });
        assert.equal(rChunk.text, "");
        assert.ok(Buffer.byteLength(JSON.stringify(rChunk), "utf8") <= 700);
        reasonParts.push(rChunk.reasoning ?? "");
        rOff = rChunk.nextOffset;
      }
      assert.equal(reasonParts.join(""), longReasoning);

      // P2 #1: Oversized non-tool_call event > 3.5 MiB throws PAYLOAD_TOO_LARGE (never lossy payloadTruncated);
      // oversized tool_call output spills ONLY output cleanly.
      const giantEv = await store.appendThreadEvent({
        threadId: "th-m1",
        turnId: "turn-m1-2",
        kind: "tool_summary",
        payload: {
          turnId: "turn-m1-2",
          messageId: "m-giant",
          text: "G".repeat(3.8 * 1024 * 1024),
        },
      });
      await assert.rejects(
        () => store.listThreadEventsAfter("th-m1", giantEv.seq - 1, 10),
        (err: unknown) =>
          err instanceof Error && err.message.includes("PAYLOAD_TOO_LARGE"),
      );

      const giantToolEv = await store.appendThreadEvent({
        threadId: "th-m1",
        turnId: "turn-m1-2",
        kind: "tool_call",
        payload: {
          toolCallId: "tc-giant-raw",
          toolName: "read_huge",
          canonicalAction: null,
          riskTier: null,
          inputSummary: {},
          status: "succeeded",
          output: "H".repeat(3.8 * 1024 * 1024),
        },
      });
      const giantToolPage = await store.listThreadEventsAfter(
        "th-m1",
        giantToolEv.seq - 1,
        10,
      );
      assert.equal(giantToolPage.events.length, 1);
      assert.ok(
        Buffer.byteLength(JSON.stringify(giantToolPage), "utf8") <=
          3.5 * 1024 * 1024,
      );
      assert.equal(
        (giantToolPage.events[0]!.payload as Record<string, unknown>)["outputTruncated"],
        true,
      );
      assert.equal(
        (giantToolPage.events[0]!.payload as Record<string, unknown>)["payloadTruncated"],
        undefined,
      );

      // P2 #2: getMessages enforces 3.5 MiB serialized budget INCLUDING toolCalls
      await store.createThread({
        id: "th-msg-cap",
        title: "Msg Cap",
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
      });
      // Turn 1 has 2.2 MiB of toolCalls; Turn 2 has 2.0 MiB of toolCalls -> together > 3.5 MiB
      await store.acceptTurn({
        threadId: "th-msg-cap",
        turnId: "t-mc-1",
        userMessageId: "m-mc-1",
        text: "Turn 1",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store.appendThreadEvent({
        threadId: "th-msg-cap",
        turnId: "t-mc-1",
        kind: "tool_call",
        payload: {
          toolCallId: "tc-mc-1",
          toolName: "t1",
          canonicalAction: null,
          riskTier: null,
          inputSummary: { big: "A".repeat(2_200_000) },
          status: "succeeded",
        },
      });
      await store.acceptTurn({
        threadId: "th-msg-cap",
        turnId: "t-mc-2",
        userMessageId: "m-mc-2",
        text: "Turn 2",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store.appendThreadEvent({
        threadId: "th-msg-cap",
        turnId: "t-mc-2",
        kind: "tool_call",
        payload: {
          toolCallId: "tc-mc-2",
          toolName: "t2",
          canonicalAction: null,
          riskTier: null,
          inputSummary: { big: "B".repeat(2_000_000) },
          status: "succeeded",
        },
      });
      const mcPage = await store.getMessages({
        threadId: "th-msg-cap",
        beforeSeq: 9999,
        limit: 10,
      });
      assert.equal(mcPage.messages.length, 1);
      assert.equal(mcPage.messages[0]!.id, "m-mc-2");
      assert.equal(mcPage.hasMore, true);
      assert.ok(
        Buffer.byteLength(JSON.stringify(mcPage), "utf8") <=
          Math.floor(3.5 * 1024 * 1024),
      );

      // P1 #2: listUnreconciledToolExecutions includes unknown_outcome on non-unknown terminal parent turns
      await store.acceptTurn({
        threadId: "th-m1",
        turnId: "turn-m1-3-completed",
        userMessageId: "msg-m1-3",
        text: "Done turn",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store.updateTurnStatus({
        turnId: "turn-m1-3-completed",
        threadId: "th-m1",
        status: "completed",
      });
      await store.logToolIntent({
        id: "te-preexisting-uo",
        threadId: "th-m1",
        turnId: "turn-m1-3-completed",
        workspaceConnectionId: "local",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "external_effect",
        retryKey: "rk-preexisting-uo",
        inputSummary: {},
        status: "unknown_outcome",
      });
      const unreconciledAfter = await store.listUnreconciledToolExecutions();
      assert.ok(
        unreconciledAfter.some((te) => te.id === "te-preexisting-uo"),
      );
    } finally {
      await store.close();
    }
  });

  it("supports Stage 2 v8 lazy compose, createThreadAndAcceptTurn, drafts, defaults, and empty legacy cleanup", async () => {
    const appDataDir = path.join(makeTempDir("oe-stage2-"), "data");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });

    try {
      // 1. Contract helpers
      assert.equal(clampLocalApprovalMode("business", "full-access"), "standard");
      assert.equal(clampLocalApprovalMode("folder-read", "accept-edits"), "standard");
      assert.equal(clampLocalApprovalMode("folder-write", "full-access"), "accept-edits");
      assert.equal(clampLocalApprovalMode("folder-write", "standard"), "standard");
      assert.equal(clampLocalApprovalMode("code-execution", "full-access"), "full-access");

      assert.deepEqual(resolveEffectiveLocalApprovalMode("workspace-only", "full-access"), {
        capabilityProfile: "business",
        localApprovalMode: "standard",
      });
      assert.deepEqual(resolveEffectiveLocalApprovalMode("granted-folder", "standard"), {
        capabilityProfile: "folder-read",
        localApprovalMode: "standard",
      });
      assert.deepEqual(resolveEffectiveLocalApprovalMode("granted-folder", "accept-edits"), {
        capabilityProfile: "folder-write",
        localApprovalMode: "accept-edits",
      });
      assert.deepEqual(resolveEffectiveLocalApprovalMode("granted-folder", "full-access"), {
        capabilityProfile: "code-execution",
        localApprovalMode: "full-access",
      });
      assert.deepEqual(resolveEffectiveLocalApprovalMode("git-worktree", "accept-edits"), {
        capabilityProfile: "code-execution",
        localApprovalMode: "accept-edits",
      });

      const defaultAuthority = {
        read: "allow",
        internal_write: "allow",
        external_effect: "confirm",
        destructive: "confirm",
        admin: "confirm",
      } as const;

      // 2. Compose drafts with connectionGeneration & attachment management
      const initialDraft = await store.setComposeDraft({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        draftId: "draft-1",
        text: "Drafting prompt",
        providerId: "claude",
        model: "sonnet",
        effort: "high",
        environmentKind: "workspace-only",
        useWorktree: false,
        localApprovalMode: "full-access",
      });
      assert.equal(initialDraft.draftId, "draft-1");
      assert.equal(initialDraft.text, "Drafting prompt");
      assert.equal(initialDraft.localApprovalMode, "standard");

      assert.equal(await store.getComposeDraft("ws-1", "mem-1", 2) !== null, true);

      const withAtt = await store.upsertComposeDraftAttachment({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        draftId: "draft-1",
        attachment: { id: "att-1", name: "spec.md", byteLen: 42 },
      });
      assert.equal(withAtt.attachments.length, 1);

      const activeKeys = await store.listActiveComposeDraftKeys("ws-1");
      assert.equal(activeKeys.length, 1);
      assert.equal(activeKeys[0]!.draftId, "draft-1");
      assert.equal(activeKeys[0]!.connectionGeneration, 2);
      assert.equal(activeKeys[0]!.attachments[0]!.id, "att-1");

      const afterRem = await store.removeComposeDraftAttachment({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        draftId: "draft-1",
        attachmentId: "att-1",
      });
      assert.equal(afterRem?.attachments.length, 0);

      // Generation mismatch deletes stale draft
      assert.equal(await store.getComposeDraft("ws-1", "mem-1", 99), null);

      // Switching draftId does NOT inherit previous draftId's text/attachments/environment
      await store.setComposeDraft({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        draftId: "draft-1",
        text: "Previous draft text",
        environmentKind: "granted-folder",
        folderPath: "/tmp/prev",
        useWorktree: true,
        localApprovalMode: "accept-edits",
      });
      const switchedDraft = await store.setComposeDraft({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        draftId: "draft-new",
      });
      assert.equal(switchedDraft.draftId, "draft-new");
      assert.equal(switchedDraft.text, "");
      assert.equal(switchedDraft.attachments.length, 0);
      assert.equal(switchedDraft.environmentKind, "workspace-only");
      assert.equal(switchedDraft.folderPath, null);
      assert.equal(switchedDraft.useWorktree, false);
      assert.equal(switchedDraft.localApprovalMode, "standard");

      // upsertComposeDraftAttachment on mismatched draft_id resets ALL prior draft columns cleanly
      const resetFromOldDraft = await store.upsertComposeDraftAttachment({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        draftId: "draft-brand-new",
        attachment: { id: "att-fresh", name: "fresh.txt", byteLen: 10 },
      });
      assert.equal(resetFromOldDraft.draftId, "draft-brand-new");
      assert.equal(resetFromOldDraft.text, "");
      assert.equal(resetFromOldDraft.environmentKind, "workspace-only");
      assert.equal(resetFromOldDraft.folderPath, null);
      assert.equal(resetFromOldDraft.useWorktree, false);
      assert.equal(resetFromOldDraft.localApprovalMode, "standard");
      assert.equal(resetFromOldDraft.attachments.length, 1);

      // Re-seed draft-1 and verify passing draftId to createThreadAndAcceptTurn only clears draft-1 (preserving a newer draft-2 if created mid-flight)
      await store.setComposeDraft({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        draftId: "draft-2",
        text: "Newer concurrent draft",
      });
      const keepNewerRes = await store.createThreadAndAcceptTurn({
        id: "th-lazy-keep-newer",
        turnId: "turn-lazy-keep-newer",
        userMessageId: "msg-lazy-keep-newer",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: defaultAuthority,
          capabilityProfile: "business",
          localApprovalMode: "standard",
        },
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "user",
        originRef: null,
        memberId: "mem-1",
        draftId: "draft-1",
        text: "First draft send",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        clientRequestId: "req-lazy-keep-newer",
      });
      assert.equal(keepNewerRes.idempotentHit, false);
      assert.equal((await store.getComposeDraft("ws-1", "mem-1", 2))?.draftId, "draft-2");

      // Re-seed draft so createThreadAndAcceptTurn clears it
      await store.setComposeDraft({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        draftId: "draft-1",
        text: "Will be cleared",
      });

      // 3. Atomic createThreadAndAcceptTurn + draft clear + idempotency
      const created = await store.createThreadAndAcceptTurn({
        id: "th-lazy-1",
        turnId: "turn-lazy-1",
        userMessageId: "msg-lazy-1",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: defaultAuthority,
          capabilityProfile: "folder-write",
          localApprovalMode: "accept-edits",
        },
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/tmp/proj" },
        originKind: "user",
        originRef: null,
        memberId: "mem-1",
        text: "  # Refactor onboarding flow\nPlease clean up the steps.",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "claude",
        model: "sonnet",
        clientRequestId: "req-lazy-1",
      });
      assert.equal(created.idempotentHit, false);
      assert.equal(created.thread.title, "Refactor onboarding flow");
      assert.equal(created.thread.hasTurns, true);
      assert.equal(created.thread.executionPolicy.localApprovalMode, "accept-edits");
      assert.equal(created.threadCreatedEvent.kind, "thread_created");
      assert.equal(created.event.kind, "turn_accepted");
      assert.equal(created.userMessage.eventSeq, created.event.seq);

      const clearedDraft = await store.getComposeDraft("ws-1", "mem-1");
      assert.equal(clearedDraft, null);

      const foundByReq = await store.findThreadByClientRequestId("ws-1", "req-lazy-1", "mem-1");
      assert.equal(foundByReq?.id, "th-lazy-1");
      assert.equal(
        await store.findThreadByClientRequestId("ws-1", "req-lazy-1", "mem-other"),
        null,
      );

      const retry = await store.createThreadAndAcceptTurn({
        id: "th-lazy-dup",
        turnId: "turn-lazy-dup",
        userMessageId: "msg-lazy-dup",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: defaultAuthority,
          capabilityProfile: "folder-write",
          localApprovalMode: "accept-edits",
        },
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/tmp/proj" },
        originKind: "user",
        originRef: null,
        memberId: "mem-1",
        text: "ignored",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        clientRequestId: "req-lazy-1",
      });
      assert.equal(retry.idempotentHit, true);
      assert.equal(retry.thread.id, "th-lazy-1");
      assert.equal(retry.turn.id, "turn-lazy-1");

      // 4. updateThreadEnvironment persists localApprovalMode in policy and event
      const envUpd = await store.updateThreadEnvironment({
        threadId: "th-lazy-1",
        executionPolicy: {
          workspaceAuthority: defaultAuthority,
          capabilityProfile: "code-execution",
          localApprovalMode: "full-access",
        },
        environmentKind: "granted-folder",
        localApprovalMode: "full-access",
        environmentConfig: { cwd: "/tmp/proj" },
      });
      assert.equal(envUpd.thread.executionPolicy.localApprovalMode, "full-access");
      assert.equal(envUpd.event.kind, "environment_updated");
      if (envUpd.event.kind === "environment_updated") {
        assert.equal(envUpd.event.payload.localApprovalMode, "full-access");
      }

      // 5. Remembered defaults never persist full-access + clear by connection + generation check
      const def1 = await store.setComposerDefaults({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        providerId: "codex",
        model: "gpt-5.4",
        effort: "medium",
        environmentKind: "git-worktree",
        folderPath: "/tmp/repo",
        preferWorktree: true,
        localApprovalMode: "full-access",
        autoAcceptEditsOptIn: true,
      });
      assert.equal(def1.localApprovalMode, "standard");
      assert.equal(def1.preferWorktree, true);

      const defOptIn = await store.setComposerDefaults({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        localApprovalMode: "accept-edits",
        autoAcceptEditsOptIn: true,
      });
      assert.equal(defOptIn.localApprovalMode, "accept-edits");

      const def2 = await store.setComposerDefaults({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        environmentKind: "workspace-only",
        localApprovalMode: "full-access",
      });
      assert.equal(def2.localApprovalMode, "standard");
      assert.equal((await store.getComposerDefaults("ws-1", "mem-1", 2))?.providerId, "codex");
      // Generation mismatch deletes stale defaults
      assert.equal(await store.getComposerDefaults("ws-1", "mem-1", 99), null);

      await store.setComposeDraft({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        draftId: "draft-clear",
        text: "to clear",
      });
      await store.setComposerDefaults({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 2,
        providerId: "codex",
      });
      const clearedDraftsCount = await store.clearComposeDraftForConnection("ws-1");
      assert.equal(clearedDraftsCount.deleted, 1);
      const clearedDefsCount = await store.clearComposerDefaultsForConnection("ws-1");
      assert.equal(clearedDefsCount.deleted, 1);
      assert.equal(await store.getComposerDefaults("ws-1", "mem-1"), null);

      // 6. Safe empty legacy thread cleanup + hasTurns=false
      const emptyLegacy = await store.createThread({
        id: "th-empty-legacy",
        title: "New thread",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: defaultAuthority,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "user",
        originRef: null,
      });
      assert.equal(emptyLegacy.thread.hasTurns, false);

      // Thread with custom title or folder or record must NOT be listed/deleted
      await store.createThread({
        id: "th-nonempty-folder",
        title: "New thread",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: defaultAuthority,
          capabilityProfile: "folder-read",
        },
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/tmp/proj" },
        originKind: "user",
        originRef: null,
      });
      await store.createThread({
        id: "th-with-record",
        title: "New thread",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: defaultAuthority,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "user",
        originRef: null,
      });
      await store.upsertThreadRecord({
        threadId: "th-with-record",
        workspaceId: "ws-1",
        module: "crm",
        entity: "deal",
        recordId: "d-1",
        label: "Deal 1",
      });

      const candidates = await store.listEmptyLegacyThreads("ws-1");
      assert.deepEqual(
        candidates.map((t) => t.id),
        ["th-empty-legacy"],
      );
      assert.deepEqual(
        await store.deleteEmptyLegacyThread("th-with-record"),
        { deleted: false },
      );
      assert.deepEqual(
        await store.deleteEmptyLegacyThread("th-nonempty-folder"),
        { deleted: false },
      );
      assert.deepEqual(
        await store.deleteEmptyLegacyThread("th-empty-legacy"),
        { deleted: true },
      );
      assert.equal(await store.getThread("th-empty-legacy"), null);
      assert.ok(await store.getThread("th-with-record"));
    } finally {
      await store.close();
    }
  });

  it("Migration v10 adds provider_id/model/effort to turns idempotently even if a column pre-exists", async () => {
    const appDataDir = path.join(makeTempDir("oe-store-v10-"), "data");
    const dbPath = path.join(appDataDir, "threads.db");
    const store1 = await ThreadStore.open({ dbPath });
    await store1.close();

    // Simulate a partial v10 state where provider_id already exists on turns
    // while model/effort are missing and version 10 is not recorded in schema_migrations.
    const raw = new DatabaseSync(dbPath);
    raw.exec("ALTER TABLE turns DROP COLUMN model;");
    raw.exec("ALTER TABLE turns DROP COLUMN effort;");
    raw.exec("DELETE FROM schema_migrations WHERE version = 10;");
    raw.close();

    const store2 = await ThreadStore.open({ dbPath });
    try {
      const info = await store2.getSchemaInfo();
      assert.equal(info.migrations.length, 20);
      assert.equal(info.migrations[9]!.version, 10);
      assert.equal(info.migrations[10]!.version, 11);
      assert.equal(info.migrations[11]!.version, 12);
      assert.equal(info.migrations[12]!.version, 13);
      assert.equal(info.migrations[13]!.version, 14);
      assert.equal(info.migrations[14]!.version, 15);
      assert.equal(info.migrations[15]!.version, 16);
      assert.equal(info.migrations[16]!.version, 17);
      assert.equal(info.migrations[17]!.version, 18);
      assert.equal(info.migrations[18]!.version, 19);
      assert.equal(info.migrations[19]!.version, 20);
    } finally {
      await store2.close();
    }

    const verifyRaw = new DatabaseSync(dbPath);
    const cols = verifyRaw
      .prepare("PRAGMA table_info('turns')")
      .all() as Array<{ name: string }>;
    verifyRaw.close();
    const names = new Set(cols.map((c) => c.name));
    assert.ok(names.has("provider_id"));
    assert.ok(names.has("model"));
    assert.ok(names.has("effort"));
  });

  it("persists per-turn provider/model/effort provenance, clears stale model/effort on provider switch, and isolates queued_inputs from threads.environment_config_json", async () => {
    const appDataDir = path.join(makeTempDir("oe-store-prov-"), "data");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const authority = {
      read: "allow",
      internal_write: "allow",
      external_effect: "confirm",
      destructive: "confirm",
      admin: "confirm",
    } as const;
    try {
      await store.upsertConnection({
        id: "ws-1",
        kind: "paired",
        name: "Test",
        baseUrl: "https://app.test",
        installationId: "inst-1",
        memberId: "mem-1",
        memberRole: "owner",
        generation: 1,
        status: "connected",
        updatedAt: new Date().toISOString(),
      });

      // Turn 1 via createThreadAndAcceptTurn persists provenance on turns row
      const created = await store.createThreadAndAcceptTurn({
        id: "th-prov-1",
        turnId: "turn-1",
        userMessageId: "msg-1",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: authority,
          capabilityProfile: "business",
          localApprovalMode: "standard",
        },
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "user",
        originRef: null,
        memberId: "mem-1",
        text: "First turn on codex",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "high",
        clientRequestId: "req-1",
      });
      assert.equal(created.turn.providerId, "codex");
      assert.equal(created.turn.model, "gpt-5.4");
      assert.equal(created.turn.effort, "high");
      assert.equal(created.thread.providerId, "codex");
      assert.equal(created.thread.model, "gpt-5.4");
      assert.equal(created.thread.effort, "high");

      // While Turn 1 is active, enqueue a follow-up for a different provider/model/effort
      // and verify threads.environment_config_json & ThreadSummary are NOT mutated.
      const queuedRes = await store.acceptOrEnqueueTurn({
        threadId: "th-prov-1",
        turnId: "turn-unused",
        userMessageId: "msg-unused",
        queuedInputIdForEnqueue: "qi-1",
        text: "Queued turn on claude",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "claude",
        modelOverride: "claude-sonnet-4-6",
        effort: "medium",
        clientRequestId: "req-2",
      });
      assert.equal(queuedRes.queued, true);
      assert.equal(queuedRes.queuedInput.providerId, "claude");
      assert.equal(queuedRes.queuedInput.modelOverride, "claude-sonnet-4-6");
      assert.equal(queuedRes.queuedInput.effort, "medium");
      assert.equal(queuedRes.thread.providerId, "codex");
      assert.equal(queuedRes.thread.model, "gpt-5.4");
      assert.equal(queuedRes.thread.effort, "high");
      assert.equal(queuedRes.thread.environmentConfig["providerId"], "codex");
      assert.equal(queuedRes.thread.environmentConfig["model"], "gpt-5.4");
      assert.equal(queuedRes.thread.environmentConfig["effort"], "high");

      // Complete turn 1 and start turn 2 switching to claude WITHOUT explicit model/effort:
      // stale codex model ("gpt-5.4") and effort ("high") must clear to null.
      await store.updateTurnStatus({
        threadId: "th-prov-1",
        turnId: "turn-1",
        status: "completed",
        eventKind: "turn_completed",
        eventPayload: {},
      });
      const turn2Res = await store.acceptOrEnqueueTurn({
        threadId: "th-prov-1",
        turnId: "turn-2",
        userMessageId: "msg-2",
        text: "Switch to claude with provider defaults",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "claude",
        clientRequestId: "req-3",
      });
      assert.equal(turn2Res.queued, false);
      assert.equal(turn2Res.turn.providerId, "claude");
      assert.equal(turn2Res.turn.model, null);
      assert.equal(turn2Res.turn.effort, null);
      assert.equal(turn2Res.thread.providerId, "claude");
      assert.equal(turn2Res.thread.model, null);
      assert.equal(turn2Res.thread.effort, null);

      await store.updateTurnStatus({
        threadId: "th-prov-1",
        turnId: "turn-2",
        status: "completed",
        eventKind: "turn_completed",
        eventPayload: {},
      });

      // Same-provider turn 3 with explicit model & effort persists and updates summary;
      // historical turn 1 & turn 2 keep their per-turn provenance.
      const turn3Res = await store.acceptOrEnqueueTurn({
        threadId: "th-prov-1",
        turnId: "turn-3",
        userMessageId: "msg-3",
        text: "Claude opus turn",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "claude",
        model: "claude-opus-4-6",
        effort: "max",
        clientRequestId: "req-4",
      });
      assert.equal(turn3Res.queued, false);
      assert.equal(turn3Res.turn.providerId, "claude");
      assert.equal(turn3Res.turn.model, "claude-opus-4-6");
      assert.equal(turn3Res.turn.effort, "max");

      const snap = await store.getThreadSnapshot("th-prov-1");
      assert.ok(snap);
      const t1 = snap.turns.find((t) => t.id === "turn-1");
      const t2 = snap.turns.find((t) => t.id === "turn-2");
      const t3 = snap.turns.find((t) => t.id === "turn-3");
      assert.equal(t1?.providerId, "codex");
      assert.equal(t1?.model, "gpt-5.4");
      assert.equal(t1?.effort, "high");
      assert.equal(t2?.providerId, "claude");
      assert.equal(t2?.model, null);
      assert.equal(t2?.effort, null);
      assert.equal(t3?.providerId, "claude");
      assert.equal(t3?.model, "claude-opus-4-6");
      assert.equal(t3?.effort, "max");
    } finally {
      await store.close();
    }
  });

  it("#buildThreadSummary gives envConfig.providerId precedence over stale provider_sessions while preserving matching/fallback sessions", async () => {
    const appDataDir = path.join(makeTempDir("oe-store-summary-"), "data");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    const authority = {
      read: "allow",
      internal_write: "allow",
      external_effect: "confirm",
      destructive: "confirm",
      admin: "confirm",
    } as const;
    try {
      const now = new Date().toISOString();
      // 1. Thread with envConfig.providerId = null falls back to latestSessionRow
      await store.createThread({
        id: "th-sum-1",
        title: "Summary precedence",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: authority,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "user",
        originRef: null,
      });
      await store.upsertProviderSession({
        id: "ps-codex",
        threadId: "th-sum-1",
        providerId: "codex",
        providerVersion: "0.180.0",
        remoteSessionId: "rs-1",
        model: "gpt-5.4",
        effort: "high",
        configGeneration: 1,
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: "/tmp",
        status: "idle",
        createdAt: now,
        updatedAt: now,
      });
      const fromFallback = await store.getThread("th-sum-1");
      assert.equal(fromFallback?.providerId, "codex");
      assert.equal(fromFallback?.model, "gpt-5.4");
      assert.equal(fromFallback?.effort, "high");

      // 2. Switching envConfig to claude (with explicit null model/effort) via acceptOrEnqueueTurn
      // overrides stale codex provider_sessions row immediately.
      await store.acceptOrEnqueueTurn({
        threadId: "th-sum-1",
        turnId: "turn-s1",
        userMessageId: "msg-s1",
        text: "Switch to claude",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "claude",
        model: null,
        effort: null,
        clientRequestId: "req-s1",
      });
      const afterSwitch = await store.getThread("th-sum-1");
      assert.equal(afterSwitch?.providerId, "claude");
      assert.equal(afterSwitch?.model, null);
      assert.equal(afterSwitch?.effort, null);

      // 3. Updating envConfig to codex with explicit model/effort overrides stale session
      await store.updateTurnStatus({
        threadId: "th-sum-1",
        turnId: "turn-s1",
        status: "completed",
        eventKind: "turn_completed",
        eventPayload: {},
      });
      await store.updateThreadEnvironment({
        threadId: "th-sum-1",
        executionPolicy: {
          workspaceAuthority: authority,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: {
          providerId: "codex",
          model: "gpt-5.3-codex",
          effort: "low",
        },
      });
      const afterEnvUpdate = await store.getThread("th-sum-1");
      assert.equal(afterEnvUpdate?.providerId, "codex");
      assert.equal(afterEnvUpdate?.model, "gpt-5.3-codex");
      assert.equal(afterEnvUpdate?.effort, "low");

      // 4. Same-provider explicit null reset when model/effort keys were absent from environment_config_json
      // persists explicit null keys and overrides stale provider_sessions row for that same provider.
      await store.createThread({
        id: "th-sum-null-reset",
        title: "Same-provider null reset",
        workspaceConnectionId: "ws-1",
        executionPolicy: {
          workspaceAuthority: authority,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: { providerId: "codex" },
        originKind: "user",
        originRef: null,
      });
      await store.upsertProviderSession({
        id: "ps-codex-same",
        threadId: "th-sum-null-reset",
        providerId: "codex",
        providerVersion: "0.180.0",
        remoteSessionId: "rs-same",
        model: "gpt-5.4",
        effort: "high",
        configGeneration: 1,
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: "/tmp",
        status: "idle",
        createdAt: now,
        updatedAt: now,
      });
      const beforeResetSummary = await store.getThread("th-sum-null-reset");
      assert.equal(beforeResetSummary?.providerId, "codex");
      assert.equal(beforeResetSummary?.model, null);
      assert.equal(beforeResetSummary?.effort, null);

      const resetRes = await store.acceptOrEnqueueTurn({
        threadId: "th-sum-null-reset",
        turnId: "turn-nr-1",
        userMessageId: "msg-nr-1",
        text: "Explicit same-provider default reset",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "codex",
        model: null,
        effort: null,
        clientRequestId: "req-nr-1",
      });
      assert.equal(resetRes.queued, false);
      assert.equal(
        Object.prototype.hasOwnProperty.call(
          resetRes.thread.environmentConfig,
          "model",
        ),
        true,
      );
      assert.equal(resetRes.thread.environmentConfig["model"], null);
      assert.equal(resetRes.thread.environmentConfig["effort"], null);
      assert.equal(resetRes.thread.model, null);
      assert.equal(resetRes.thread.effort, null);
    } finally {
      await store.close();
    }
  });

  it("Migration v11 tracks queued_inputs field presence, backfills pre-v11 rows safely, and tags thread_updated with triggerKind", async () => {
    const appDataDir = path.join(makeTempDir("oe-store-v11-"), "data");
    const dbPath = path.join(appDataDir, "threads.db");
    const authority = {
      read: "allow",
      internal_write: "allow",
      external_effect: "confirm",
      destructive: "confirm",
      admin: "confirm",
    } as const;

    const store1 = await ThreadStore.open({ dbPath });
    try {
      await store1.createThread({
        id: "th-v11",
        title: "v11 Migration",
        workspaceConnectionId: "ws-v11",
        executionPolicy: {
          workspaceAuthority: authority,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: {
          providerId: "codex",
          model: "gpt-5.4",
          effort: "high",
        },
        originKind: "user",
        originRef: null,
      });
    } finally {
      await store1.close();
    }

    // Simulate pre-v11 schema & rows in queued_inputs
    const raw = new DatabaseSync(dbPath);
    raw.exec("ALTER TABLE queued_inputs DROP COLUMN provider_specified;");
    raw.exec("ALTER TABLE queued_inputs DROP COLUMN model_specified;");
    raw.exec("ALTER TABLE queued_inputs DROP COLUMN effort_specified;");
    raw.exec("DELETE FROM schema_migrations WHERE version = 11;");
    const now = new Date().toISOString();
    // Row 1: pre-v11 same-provider omitted model/effort -> non-null provider_id, NULL model_override, NULL effort
    raw
      .prepare(
        `INSERT INTO queued_inputs
         (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, execution_policy_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', NULL, 'codex', NULL, NULL, 'queued', ?, ?)`,
      )
      .run("qi-legacy-omitted", "th-v11", 1, "Legacy omitted", now, now);
    // Row 2: pre-v11 partial model override -> non-null model_override, NULL effort
    raw
      .prepare(
        `INSERT INTO queued_inputs
         (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, execution_policy_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', 'gpt-5.3-codex', 'codex', NULL, NULL, 'queued', ?, ?)`,
      )
      .run("qi-legacy-model", "th-v11", 2, "Legacy model", now, now);
    // Row 3: pre-v11 partial effort override -> NULL model_override, non-null effort, NULL provider_id
    raw
      .prepare(
        `INSERT INTO queued_inputs
         (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, execution_policy_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', NULL, NULL, 'low', NULL, 'queued', ?, ?)`,
      )
      .run("qi-legacy-effort", "th-v11", 3, "Legacy effort", now, now);
    // Row 4: pre-v11 explicit provider switch -> different provider_id ('claude'), NULL model_override, NULL effort
    raw
      .prepare(
        `INSERT INTO queued_inputs
         (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, execution_policy_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', NULL, 'claude', NULL, NULL, 'queued', ?, ?)`,
      )
      .run("qi-legacy-claude", "th-v11", 4, "Legacy switch to claude", now, now);
    raw.close();

    const store2 = await ThreadStore.open({ dbPath });
    try {
      const info = await store2.getSchemaInfo();
      assert.equal(info.migrations.length, 20);
      assert.equal(info.migrations[10]!.version, 11);
      assert.equal(info.migrations[11]!.version, 12);
      assert.equal(info.migrations[12]!.version, 13);
      assert.equal(info.migrations[13]!.version, 14);
      assert.equal(info.migrations[14]!.version, 15);
      assert.equal(info.migrations[15]!.version, 16);
      assert.equal(info.migrations[16]!.version, 17);
      assert.equal(info.migrations[17]!.version, 18);
      assert.equal(info.migrations[18]!.version, 19);
      assert.equal(info.migrations[19]!.version, 20);

      const snap = await store2.getThreadSnapshot("th-v11");
      const qOmitted = snap.queuedInputs.find((q) => q.id === "qi-legacy-omitted")!;
      assert.equal(qOmitted.providerSpecified, true);
      assert.equal(qOmitted.providerId, "codex");
      assert.equal(qOmitted.modelSpecified, false);
      assert.equal(qOmitted.effortSpecified, false);

      const qModel = snap.queuedInputs.find((q) => q.id === "qi-legacy-model")!;
      assert.equal(qModel.providerSpecified, true);
      assert.equal(qModel.modelSpecified, true);
      assert.equal(qModel.modelOverride, "gpt-5.3-codex");
      assert.equal(qModel.effortSpecified, false);

      const qEffort = snap.queuedInputs.find((q) => q.id === "qi-legacy-effort")!;
      assert.equal(qEffort.providerSpecified, false);
      assert.equal(qEffort.modelSpecified, false);
      assert.equal(qEffort.effortSpecified, true);
      assert.equal(qEffort.effort, "low");

      const qClaude = snap.queuedInputs.find((q) => q.id === "qi-legacy-claude")!;
      assert.equal(qClaude.providerSpecified, true);
      assert.equal(qClaude.providerId, "claude");
      assert.equal(qClaude.modelSpecified, false);
      assert.equal(qClaude.effortSpecified, false);

      // Direct acceptOrEnqueueTurn defaults specified flags from property presence unless overridden
      const tActive = await store2.acceptOrEnqueueTurn({
        threadId: "th-v11",
        turnId: "turn-v11-1",
        userMessageId: "msg-v11-1",
        text: "Active turn",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "codex",
        model: "gpt-5.4",
        effort: "high",
      });
      assert.equal(tActive.queued, false);
      const updEv1 = tActive.updatedThreadEvents.find(
        (e) => e.kind === "thread_updated",
      );
      if (updEv1 && updEv1.kind === "thread_updated") {
        assert.equal(updEv1.payload.triggerKind, "user_message");
      }

      // Enqueue with explicit providerSpecified=false, modelSpecified=true (null), effortSpecified=false
      const qExplicitReset = await store2.acceptOrEnqueueTurn({
        threadId: "th-v11",
        turnId: "turn-unused",
        userMessageId: "msg-unused",
        queuedInputIdForEnqueue: "qi-explicit-reset",
        text: "Reset model only",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "codex",
        model: null,
        providerSpecified: false,
        modelSpecified: true,
        effortSpecified: false,
      });
      assert.equal(qExplicitReset.queued, true);
      assert.equal(qExplicitReset.queuedInput.providerSpecified, false);
      assert.equal(qExplicitReset.queuedInput.modelSpecified, true);
      assert.equal(qExplicitReset.queuedInput.modelOverride, null);
      assert.equal(qExplicitReset.queuedInput.effortSpecified, false);

      // Enqueue via direct ThreadStore caller omitting *Specified flags -> infers from property presence
      const qDirect = await store2.acceptOrEnqueueTurn({
        threadId: "th-v11",
        turnId: "turn-unused-2",
        userMessageId: "msg-unused-2",
        queuedInputIdForEnqueue: "qi-direct-flags",
        text: "Direct store caller",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
        providerId: "claude",
      });
      assert.equal(qDirect.queued, true);
      assert.equal(qDirect.queuedInput.providerSpecified, true);
      assert.equal(qDirect.queuedInput.modelSpecified, false);
      assert.equal(qDirect.queuedInput.effortSpecified, false);

      // Complete turn and drain with triggerKind="queued_follow_up" -> thread_updated carries triggerKind
      await store2.updateTurnStatus({
        threadId: "th-v11",
        turnId: "turn-v11-1",
        status: "completed",
      });
      const drained = await store2.acceptOrEnqueueTurn({
        threadId: "th-v11",
        turnId: "turn-v11-2",
        userMessageId: "msg-v11-2",
        queuedInputId: "qi-explicit-reset",
        text: "Reset model only",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "queued_follow_up",
        providerId: "codex",
        model: null,
        mode: "drain_queued",
      });
      assert.equal(drained.queued, false);
      const updEv2 = drained.updatedThreadEvents.find(
        (e): e is Extract<typeof e, { kind: "thread_updated" }> =>
          e.kind === "thread_updated",
      );
      assert.ok(updEv2, "Expected thread_updated event on metadata change");
      assert.equal(updEv2.payload.triggerKind, "queued_follow_up");
      assert.equal(drained.turn.model, null);
      assert.equal(drained.turn.effort, "high");
    } finally {
      await store2.close();
    }
  });

  it("Migration v12 upgrades pre-v12 DBs idempotently, isolates workspace/member checkouts, deduplicates clones by remote, and persists environmentSelection", async () => {
    const appDataDir = path.join(makeTempDir("oe-store-v12-"), "data");
    const dbPath = path.join(appDataDir, "threads.db");

    const store1 = await ThreadStore.open({ dbPath });
    try {
      // Seed pre-v12 draft & defaults rows before simulating pre-v12 schema
      await store1.setComposeDraft({
        workspaceConnectionId: "ws-pre12",
        memberId: "mem-a",
        connectionGeneration: 1,
        draftId: "draft-pre12",
        text: "Existing pre-v12 draft",
      });
      await store1.setComposerDefaults({
        workspaceConnectionId: "ws-pre12",
        memberId: "mem-a",
        connectionGeneration: 1,
        providerId: "codex",
      });
    } finally {
      await store1.close();
    }

    // Simulate a pre-v12 DB (missing v12 tables/columns) and also a partial column state
    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP TABLE IF EXISTS local_repository_checkouts;");
    raw.exec("DROP TABLE IF EXISTS workspace_repositories;");
    raw.exec("ALTER TABLE compose_drafts DROP COLUMN environment_selection_json;");
    raw.exec("DELETE FROM schema_migrations WHERE version IN (12, 16, 20);");
    raw.close();

    const store = await ThreadStore.open({ dbPath });
    try {
      const info = await store.getSchemaInfo();
      assert.equal(info.migrations.length, 20);
      assert.equal(info.migrations[11]!.version, 12);
      assert.equal(info.migrations[12]!.version, 13);
      assert.equal(info.migrations[13]!.version, 14);
      assert.equal(info.migrations[14]!.version, 15);
      assert.equal(info.migrations[15]!.version, 16);
      assert.equal(info.migrations[16]!.version, 17);
      assert.equal(info.migrations[17]!.version, 18);
      assert.equal(info.migrations[18]!.version, 19);
      assert.equal(info.migrations[19]!.version, 20);
      assert.ok(info.tables.includes("workspace_repositories"));
      assert.ok(info.tables.includes("local_repository_checkouts"));

      const preDraft = await store.getComposeDraft("ws-pre12", "mem-a", 1);
      assert.equal(preDraft?.text, "Existing pre-v12 draft");
      assert.equal(preDraft?.environmentSelection, null);
      const preDefaults = await store.getComposerDefaults("ws-pre12", "mem-a", 1);
      assert.equal(preDefaults?.providerId, "codex");
      assert.equal(preDefaults?.environmentSelection, null);

      // 1. Register repo + deduplicate across two local clones of the same remote
      const clone1 = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: "github.com/owneverythingai/owneverything",
        scmHost: "github.com",
        externalRepoFullName: "owneverythingai/owneverything",
        canonicalPath: "/Users/dev/code/oe-main",
        grantRef: "/Users/dev/code",
        detectedRemoteUrl: "git@github.com:owneverythingai/owneverything.git",
        currentBranch: "main",
        headSha: "abc1234",
        dirtyFileCount: 1,
        activeWorktreeCount: 0,
      });
      assert.equal(clone1.createdRepository, true);
      assert.equal(clone1.createdCheckout, true);
      assert.equal(clone1.checkout.isPrimaryCheckout, true);
      assert.ok(clone1.repository.id.startsWith("wrep_"));

      const clone2 = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        kind: "git",
        name: "oe-secondary",
        shortTag: "oe2",
        normalizedRemoteUrl: "github.com/owneverythingai/owneverything",
        scmHost: "github.com",
        externalRepoFullName: "owneverythingai/owneverything",
        canonicalPath: "/Users/dev/code/oe-secondary",
        grantRef: "/Users/dev/code",
        detectedRemoteUrl: "https://github.com/owneverythingai/owneverything.git",
        currentBranch: "feature/x",
        headSha: "def5678",
        dirtyFileCount: 0,
        activeWorktreeCount: 2,
      });
      assert.equal(clone2.createdRepository, false);
      assert.equal(clone2.createdCheckout, true);
      assert.equal(clone2.repository.id, clone1.repository.id);
      // Preserves workspace repo display name & shortTag from first registration
      assert.equal(clone2.repository.name, "owneverything");
      assert.equal(clone2.repository.shortTag, "oe");
      assert.equal(clone2.checkout.isPrimaryCheckout, false);

      // 2. Non-git folder registration + idempotent re-registration on same path
      const folder1 = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        kind: "folder",
        name: "ops-docs",
        shortTag: "docs",
        canonicalPath: "/Users/dev/docs",
        grantRef: "/Users/dev/docs",
      });
      assert.equal(folder1.createdRepository, true);
      const folder1Again = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        kind: "folder",
        name: "ops-docs",
        shortTag: "docs",
        canonicalPath: "/Users/dev/docs",
        grantRef: "/Users/dev/docs",
      });
      assert.equal(folder1Again.createdRepository, false);
      assert.equal(folder1Again.createdCheckout, false);
      assert.equal(folder1Again.repository.id, folder1.repository.id);

      // 3. Member & workspace isolation
      const otherMemberClone = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-1",
        memberId: "mem-2",
        kind: "git",
        name: "oe-mem2",
        shortTag: "oem2",
        normalizedRemoteUrl: "github.com/owneverythingai/owneverything",
        canonicalPath: "/Users/mem2/oe",
        grantRef: "/Users/mem2",
      });
      assert.equal(otherMemberClone.repository.id, clone1.repository.id);
      assert.equal(otherMemberClone.checkout.isPrimaryCheckout, true);

      const otherWsRepo = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-2",
        memberId: "mem-1",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: "github.com/owneverythingai/owneverything",
        canonicalPath: "/Users/dev/code/oe-main",
        grantRef: "/Users/dev/code",
      });
      assert.notEqual(otherWsRepo.repository.id, clone1.repository.id);

      const mem1Repos = await store.listWorkspaceRepositories("ws-1", "mem-1");
      assert.equal(mem1Repos.length, 2);
      const oeEntry = mem1Repos.find((r) => r.repository.id === clone1.repository.id)!;
      assert.equal(oeEntry.checkouts.length, 2);
      assert.equal(oeEntry.activeCheckout?.id, clone1.checkout.id);

      const mem2Repos = await store.listWorkspaceRepositories("ws-1", "mem-2");
      const oeMem2 = mem2Repos.find((r) => r.repository.id === clone1.repository.id)!;
      assert.equal(oeMem2.checkouts.length, 1);
      assert.equal(oeMem2.activeCheckout?.id, otherMemberClone.checkout.id);

      // 4. Checkout validation updates & activeCheckout fallback
      const invalidated = await store.updateLocalCheckoutValidation({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        checkoutId: clone1.checkout.id,
        validationState: "grant_revoked",
      });
      assert.equal(invalidated?.validationState, "grant_revoked");
      // Cross-member validation update must return null
      assert.equal(
        await store.updateLocalCheckoutValidation({
          workspaceConnectionId: "ws-1",
          memberId: "mem-2",
          checkoutId: clone1.checkout.id,
          validationState: "missing",
        }),
        null,
      );

      const mem1AfterInvalid = await store.listWorkspaceRepositories("ws-1", "mem-1");
      const oeAfterInvalid = mem1AfterInvalid.find(
        (r) => r.repository.id === clone1.repository.id,
      )!;
      assert.equal(oeAfterInvalid.activeCheckout?.id, clone2.checkout.id);

      // 5. Checkout removal & repository rename / archive / re-register same remote
      const wrongMemberRemove = await store.removeLocalCheckout({
        workspaceConnectionId: "ws-1",
        memberId: "mem-2",
        checkoutId: clone2.checkout.id,
      });
      assert.equal(wrongMemberRemove.deleted, false);

      const rightRemove = await store.removeLocalCheckout({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        checkoutId: clone2.checkout.id,
      });
      assert.equal(rightRemove.deleted, true);

      const renamed = await store.updateWorkspaceRepository({
        workspaceConnectionId: "ws-1",
        repositoryId: clone1.repository.id,
        name: "OwnEverything Core",
        shortTag: "oe-core",
      });
      assert.equal(renamed.name, "OwnEverything Core");
      assert.equal(renamed.shortTag, "oe-core");

      const archived = await store.updateWorkspaceRepository({
        workspaceConnectionId: "ws-1",
        repositoryId: clone1.repository.id,
        archive: true,
      });
      assert.ok(archived.archivedAt);
      const activeOnly = await store.listWorkspaceRepositories("ws-1", "mem-1");
      assert.deepEqual(
        activeOnly.map((r) => r.repository.id),
        [folder1.repository.id],
      );
      const withArchived = await store.listWorkspaceRepositories("ws-1", "mem-1", {
        includeArchived: true,
      });
      assert.equal(withArchived.length, 2);

      // Archiving releases the partial unique index so the remote can be registered cleanly again
      const reRegistered = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        kind: "git",
        name: "OwnEverything Fresh",
        shortTag: "oe",
        normalizedRemoteUrl: "github.com/owneverythingai/owneverything",
        canonicalPath: "/Users/dev/code/oe-fresh",
        grantRef: "/Users/dev/code",
      });
      assert.equal(reRegistered.createdRepository, true);
      assert.notEqual(reRegistered.repository.id, clone1.repository.id);

      // 6. Draft & defaults environmentSelection persistence (full-access still never persisted in defaults)
      const draftSelection = {
        mode: "repos" as const,
        primaryRepositoryId: reRegistered.repository.id,
        worktree: true,
        branchName: "oe/feature",
        baseRef: "main",
        referenceRepositoryIds: [folder1.repository.id],
      };
      const savedDraft = await store.setComposeDraft({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 3,
        draftId: "draft-repos-1",
        text: "Coordinate across repos",
        environmentKind: "git-worktree",
        folderPath: "/Users/dev/code/oe-fresh",
        useWorktree: true,
        localApprovalMode: "full-access",
        environmentSelection: draftSelection,
      });
      assert.deepEqual(savedDraft.environmentSelection, draftSelection);

      const loadedDraft = await store.getComposeDraft("ws-1", "mem-1", 3);
      assert.deepEqual(loadedDraft?.environmentSelection, draftSelection);

      const savedDefaults = await store.setComposerDefaults({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        connectionGeneration: 3,
        providerId: "codex",
        environmentKind: "git-worktree",
        folderPath: "/Users/dev/code/oe-fresh",
        preferWorktree: true,
        localApprovalMode: "full-access",
        autoAcceptEditsOptIn: true,
        environmentSelection: draftSelection,
      });
      assert.equal(savedDefaults.localApprovalMode, "standard");
      assert.deepEqual(savedDefaults.environmentSelection, draftSelection);

      const loadedDefaults = await store.getComposerDefaults("ws-1", "mem-1", 3);
      assert.equal(loadedDefaults?.localApprovalMode, "standard");
      assert.deepEqual(loadedDefaults?.environmentSelection, draftSelection);
    } finally {
      await store.close();
    }
  });

  it("M3A: migrates pre-v13 DBs with mandatory backfill, tracks monotonic environment revisions, preserves record link_role, and aggregates child waiting counts", async () => {
    const dir = makeTempDir("oe-m3a-store-");
    const dbPath = path.join(dir, "threads.db");

    // 1. Create a v12 database and downgrade/strip v13 schema to simulate upgrading a populated pre-v13 DB
    const seedStore = await ThreadStore.open({ dbPath });
    await seedStore.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS thread_environment_roots;
      DROP TABLE IF EXISTS thread_environment_revisions;
      DROP INDEX IF EXISTS idx_threads_parent;
      ALTER TABLE threads DROP COLUMN parent_thread_id;
      ALTER TABLE threads DROP COLUMN active_environment_revision_id;
      ALTER TABLE threads DROP COLUMN primary_repository_id;
      ALTER TABLE provider_sessions DROP COLUMN environment_revision_id;
      ALTER TABLE thread_records DROP COLUMN link_role;
      DELETE FROM schema_migrations WHERE version >= 13;
      PRAGMA foreign_keys = ON;
    `);

    const ts = "2026-12-01T00:00:00.000Z";
    const insertThread = raw.prepare(`
      INSERT INTO threads
      (id, title, workspace_connection_id, member_id, archived_at, pinned, section, execution_policy_json, environment_kind, environment_config_json, origin_kind, origin_ref, created_at, updated_at)
      VALUES (?, ?, 'ws-v12', 'mem-1', NULL, 0, 'default', ?, ?, ?, 'user', NULL, ?, ?)
    `);
    insertThread.run(
      "th-v12-ws",
      "WS Only",
      JSON.stringify({
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "business",
        localApprovalMode: "standard",
      }),
      "workspace-only",
      "{}",
      ts,
      ts,
    );
    insertThread.run(
      "th-v12-folder",
      "Granted Folder",
      JSON.stringify({
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "folder-read",
        localApprovalMode: "standard",
      }),
      "granted-folder",
      JSON.stringify({ cwd: "/repo/a" }),
      ts,
      ts,
    );
    insertThread.run(
      "th-v12-wt",
      "Worktree",
      JSON.stringify({
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
        localApprovalMode: "accept-edits",
      }),
      "git-worktree",
      JSON.stringify({
        cwd: "/wt/th-v12-wt",
        repoDir: "/repo/b",
        branchName: "oe/th-v12-wt",
        baseRef: "main",
        managedWorktree: true,
      }),
      ts,
      ts,
    );

    const insertSession = raw.prepare(`
      INSERT INTO provider_sessions
      (id, thread_id, provider_id, provider_version, remote_session_id, model, effort, config_generation, capability_profile, environment_kind, cwd, status, created_at, updated_at)
      VALUES (?, ?, 'codex', '1.0', ?, NULL, NULL, 1, ?, ?, ?, 'idle', ?, ?)
    `);
    insertSession.run("ps-match-ws", "th-v12-ws", "rem-ws", "business", "workspace-only", "/scratch/ws", ts, ts);
    insertSession.run("ps-match-wt", "th-v12-wt", "rem-wt", "code-execution", "git-worktree", "/wt/th-v12-wt", ts, ts);
    insertSession.run("ps-stale-wt", "th-v12-wt", "rem-stale", "folder-read", "granted-folder", "/repo/b", ts, ts);

    raw
      .prepare(
        `INSERT INTO thread_records (thread_id, workspace_id, module, entity, record_id, label, created_at)
         VALUES ('th-v12-ws', 'inst-1', 'projects', 'task', 'task-1', 'Pre-v13 Task', ?)`,
      )
      .run(ts);
    raw.close();

    // 2. Open with ThreadStore -> runs Migration 13 + backfill
    const store = await ThreadStore.open({ dbPath });
    try {
      const thWs = await store.getThread("th-v12-ws");
      const thFolder = await store.getThread("th-v12-folder");
      const thWt = await store.getThread("th-v12-wt");

      assert.equal(thWs?.activeEnvironmentRevisionId, "rev_th-v12-ws_1");
      assert.equal(thWs?.environmentRoots?.length, 0);
      assert.equal(thFolder?.activeEnvironmentRevisionId, "rev_th-v12-folder_1");
      assert.equal(thFolder?.environmentRoots?.length, 1);
      assert.equal(thFolder?.environmentRoots?.[0]?.id, "root_th-v12-folder_1");
      assert.equal(thFolder?.environmentRoots?.[0]?.resolvedRootPath, "/repo/a");
      assert.equal(thWt?.activeEnvironmentRevisionId, "rev_th-v12-wt_1");
      assert.equal(thWt?.environmentRoots?.[0]?.worktreeBranch, "oe/th-v12-wt");
      assert.equal(thWt?.environmentRoots?.[0]?.managedWorktree, true);

      const wsSessions = await store.listProviderSessions("th-v12-ws");
      assert.equal(wsSessions[0]?.environmentRevisionId, "rev_th-v12-ws_1");

      const wtSessions = await store.listProviderSessions("th-v12-wt");
      const matchWt = wtSessions.find((s) => s.id === "ps-match-wt");
      const staleWt = wtSessions.find((s) => s.id === "ps-stale-wt");
      assert.equal(matchWt?.environmentRevisionId, "rev_th-v12-wt_1");
      assert.equal(staleWt?.environmentRevisionId, null);

      const snapWs = await store.getThreadSnapshot("th-v12-ws");
      assert.equal(snapWs.records[0]?.linkRole, "referenced");

      // 3. Monotonic environment revisions across update_thread_environment (even A -> B -> A)
      const rev1 = await store.getActiveEnvironmentRevision("th-v12-folder");
      assert.equal(rev1?.revisionNumber, 1);

      await store.updateThreadEnvironment({
        threadId: "th-v12-folder",
        executionPolicy: thFolder!.executionPolicy,
        environmentKind: "workspace-only",
        environmentConfig: {},
        environmentRoots: [],
      });
      await store.updateThreadEnvironment({
        threadId: "th-v12-folder",
        executionPolicy: thFolder!.executionPolicy,
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/repo/a" },
      });
      const revs = await store.listEnvironmentRevisions("th-v12-folder");
      assert.deepEqual(
        revs.map((r) => r.revisionNumber),
        [1, 2, 3],
      );
      assert.notEqual(revs[0]!.id, revs[2]!.id);

      // 4. thread_records link_role preservation: 'primary'/'linked' never downgraded by 'referenced'
      const upLinked = await store.upsertThreadRecord({
        threadId: "th-v12-ws",
        workspaceId: "inst-1",
        module: "projects",
        entity: "task",
        recordId: "task-1",
        label: "Upgraded to Linked",
        linkRole: "linked",
      });
      assert.equal(upLinked.record.linkRole, "linked");

      const attemptDowngrade = await store.upsertThreadRecord({
        threadId: "th-v12-ws",
        workspaceId: "inst-1",
        module: "projects",
        entity: "task",
        recordId: "task-1",
        label: "Auto-extracted Label",
        linkRole: "referenced",
      });
      assert.equal(attemptDowngrade.record.linkRole, "linked");
      assert.equal(attemptDowngrade.record.label, "Auto-extracted Label");

      const upPrimary = await store.upsertThreadRecord({
        threadId: "th-v12-ws",
        workspaceId: "inst-1",
        module: "projects",
        entity: "task",
        recordId: "task-1",
        label: "Primary Task",
        linkRole: "primary",
      });
      assert.equal(upPrimary.record.linkRole, "primary");

      const attemptPrimaryDowngrade = await store.upsertThreadRecord({
        threadId: "th-v12-ws",
        workspaceId: "inst-1",
        module: "projects",
        entity: "task",
        recordId: "task-1",
        label: "Primary Task",
        linkRole: "linked",
      });
      assert.equal(attemptPrimaryDowngrade.record.linkRole, "primary");

      // 5. Child threads & aggregatedWaitingCount / childCount
      await store.createThread({
        id: "th-child-1",
        title: "Child 1",
        workspaceConnectionId: "ws-v12",
        executionPolicy: thWs!.executionPolicy,
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "subthread",
        originRef: "th-v12-ws",
        parentThreadId: "th-v12-ws",
      });
      await store.createThread({
        id: "th-child-2",
        title: "Child 2",
        workspaceConnectionId: "ws-v12",
        executionPolicy: thWs!.executionPolicy,
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "subthread",
        originRef: "th-v12-ws",
        parentThreadId: "th-v12-ws",
      });

      await store.createInteraction({
        id: "int-parent-1",
        threadId: "th-v12-ws",
        turnId: null,
        kind: "user_question",
        title: "Parent question",
        payload: {},
      });
      await store.createInteraction({
        id: "int-child-1",
        threadId: "th-child-1",
        turnId: null,
        kind: "provider_permission",
        title: "Child permission",
        payload: {},
      });
      await store.createInteraction({
        id: "int-child-2",
        threadId: "th-child-2",
        turnId: null,
        kind: "provider_permission",
        title: "Archived child permission",
        payload: {},
      });
      await store.archiveThread("th-child-2", true);

      await store.upsertMessage({
        id: "msg-parent-1",
        threadId: "th-v12-ws",
        turnId: null,
        role: "user",
        content: { text: "Parent initial prompt" },
        finalized: true,
      });
      await store.upsertMessage({
        id: "msg-child-1",
        threadId: "th-child-1",
        turnId: null,
        role: "user",
        content: { text: "Inspect repo X carefully" },
        finalized: true,
      });
      await store.upsertMessage({
        id: "msg-child-1-followup",
        threadId: "th-child-1",
        turnId: null,
        role: "user",
        content: { text: "Follow-up prompt" },
        finalized: true,
      });

      const parentSummary = await store.getThread("th-v12-ws");
      assert.equal(parentSummary?.childCount, 1);
      assert.equal(parentSummary?.aggregatedWaitingCount, 2);
      assert.equal(parentSummary?.originPrompt, null);

      const activeChildren = await store.listChildThreads({
        parentThreadId: "th-v12-ws",
      });
      assert.equal(activeChildren.length, 1);
      assert.equal(activeChildren[0]!.id, "th-child-1");
      assert.equal(activeChildren[0]!.originPrompt, "Inspect repo X carefully");

      const allChildren = await store.listChildThreads({
        parentThreadId: "th-v12-ws",
        includeArchived: true,
      });
      assert.equal(allChildren.length, 2);
    } finally {
      await store.close();
    }
  });

  it("M4A: migrates pre-v14 DBs idempotently, persists isLead + resolutionState + childOutcome, and enforces delegation_batches idempotency", async () => {
    const dir = makeTempDir("oe-m4a-store-");
    const dbPath = path.join(dir, "threads.db");

    const seedStore = await ThreadStore.open({ dbPath });
    try {
      await seedStore.createThread({
        id: "th-pre14-parent",
        title: "Pre-v14 Parent",
        workspaceConnectionId: "ws-m4a",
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
    } finally {
      await seedStore.close();
    }

    // Simulate a pre-v14 DB (with partial recovery: is_lead retained, resolution_state + child_outcome_json + delegation_batches dropped)
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS delegation_batches;
      ALTER TABLE threads DROP COLUMN resolution_state;
      ALTER TABLE threads DROP COLUMN child_outcome_json;
      DELETE FROM schema_migrations WHERE version IN (14, 15);
    `);
    raw.close();

    const store = await ThreadStore.open({ dbPath });
    try {
      const info = await store.getSchemaInfo();
      assert.equal(info.migrations.length, 20);
      assert.equal(info.migrations[13]!.version, 14);
      assert.equal(info.migrations[14]!.version, 15);
      assert.equal(info.migrations[15]!.version, 16);
      assert.equal(info.migrations[16]!.version, 17);
      assert.equal(info.migrations[17]!.version, 18);
      assert.equal(info.migrations[18]!.version, 19);
      assert.equal(info.migrations[19]!.version, 20);
      assert.ok(info.tables.includes("delegation_batches"));

      const preParent = await store.getThread("th-pre14-parent");
      assert.equal(preParent?.isLead, false);
      assert.equal(preParent?.resolutionState, "open");
      assert.equal(preParent?.childOutcome, null);

      // Lead toggle on parent works, child rejection enforced
      const leadRes = await store.setThreadLead({
        threadId: "th-pre14-parent",
        isLead: true,
      });
      assert.equal(leadRes.thread.isLead, true);
      assert.equal(leadRes.event.kind, "thread_updated");

      await store.createThread({
        id: "th-m4a-child",
        title: "M4A Child",
        workspaceConnectionId: "ws-m4a",
        executionPolicy: preParent!.executionPolicy,
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "subthread",
        originRef: "th-pre14-parent",
        parentThreadId: "th-pre14-parent",
      });
      await assert.rejects(() =>
        store.setThreadLead({ threadId: "th-m4a-child", isLead: true }),
      );

      // Resolution lifecycle: open -> resolved (with outcome) -> reopened -> resolved
      const resolvedRes = await store.setThreadResolution({
        threadId: "th-m4a-child",
        resolutionState: "resolved",
        outcome: {
          summary: "Implemented API route and tests",
          artifacts: ["branch:oe/child-1", "commit:abc123"],
          decisions: ["Keep existing schema"],
          blockers: [],
          nextActions: ["Review PR"],
        },
      });
      assert.equal(resolvedRes.thread.resolutionState, "resolved");
      assert.equal(
        resolvedRes.thread.childOutcome?.summary,
        "Implemented API route and tests",
      );
      assert.deepEqual(resolvedRes.thread.childOutcome?.artifacts, [
        "branch:oe/child-1",
        "commit:abc123",
      ]);

      const reopenedRes = await store.setThreadResolution({
        threadId: "th-m4a-child",
        resolutionState: "reopened",
        outcome: {
          blockers: ["Needs integration test"],
        },
      });
      assert.equal(reopenedRes.thread.resolutionState, "reopened");
      assert.equal(reopenedRes.thread.childOutcome?.resolutionState, "reopened");
      assert.deepEqual(reopenedRes.thread.childOutcome?.blockers, [
        "Needs integration test",
      ]);
      // Preserves prior summary when partial update omits it
      assert.equal(
        reopenedRes.thread.childOutcome?.summary,
        "Implemented API route and tests",
      );

      // Delegation batch idempotency keyed by (parent_thread_id, workspace_connection_id, member_id, idempotency_key)
      const specs = [
        {
          clientRequestId: "c-req-1",
          title: "Child A",
          prompt: "Do A",
        },
        {
          clientRequestId: "c-req-2",
          title: "Child B",
          prompt: "Do B",
        },
      ];
      const b1 = await store.createOrGetDelegationBatch({
        parentThreadId: "th-pre14-parent",
        workspaceConnectionId: "ws-m4a",
        memberId: "mem-1",
        idempotencyKey: "batch-key-1",
        maxConcurrency: 3,
        childSpecs: specs,
      });
      assert.equal(b1.existing, false);
      assert.equal(b1.batch.status, "launching");
      assert.equal(b1.batch.maxConcurrency, 3);
      assert.equal(b1.batch.childSpecs.length, 2);
      assert.deepEqual(b1.batch.childThreadIds, []);

      const updatedBatch = await store.updateDelegationBatch({
        id: b1.batch.id,
        status: "partial",
        childThreadIds: ["th-m4a-child"],
      });
      assert.equal(updatedBatch.status, "partial");
      assert.deepEqual(updatedBatch.childThreadIds, ["th-m4a-child"]);

      // Replay with same key + same principal returns existing batch
      const replay = await store.createOrGetDelegationBatch({
        parentThreadId: "th-pre14-parent",
        workspaceConnectionId: "ws-m4a",
        memberId: "mem-1",
        idempotencyKey: "batch-key-1",
        maxConcurrency: 1,
        childSpecs: specs,
      });
      assert.equal(replay.existing, true);
      assert.equal(replay.batch.id, b1.batch.id);
      assert.equal(replay.batch.status, "partial");
      assert.deepEqual(replay.batch.childThreadIds, ["th-m4a-child"]);

      // Different memberId creates distinct batch
      const otherMemberBatch = await store.createOrGetDelegationBatch({
        parentThreadId: "th-pre14-parent",
        workspaceConnectionId: "ws-m4a",
        memberId: "mem-2",
        idempotencyKey: "batch-key-1",
        maxConcurrency: 2,
        childSpecs: specs,
      });
      assert.equal(otherMemberBatch.existing, false);
      assert.notEqual(otherMemberBatch.batch.id, b1.batch.id);

      const batches = await store.listDelegationBatches("th-pre14-parent");
      assert.equal(batches.length, 2);
    } finally {
      await store.close();
    }
  });

  it("applies Migration 15 backfill (folder-read access='ro', grant epochs, queued originating revision), exposes explicitRecords on ThreadSummary, omits invalid activeCheckout, and enforces specsHash + retargeting", async () => {
    const appDataDir = makeTempDir("oe-store-m15-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store1 = await ThreadStore.open({ dbPath });
    let parentRevId = "";
    try {
      const th = await store1.createThread({
        id: "th-m15-fr",
        title: "Pre-v15 folder-read",
        workspaceConnectionId: "ws-m15",
        originKind: "manual",
        originRef: null,
        executionPolicy: {
          capabilityProfile: "folder-read",
          localApprovalMode: "standard",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/tmp/m15-fr" },
        environmentRoots: [
          {
            role: "primary",
            access: "rw",
            resolvedRootPath: "/tmp/m15-fr",
          },
        ],
      });
      parentRevId = th.thread.activeEnvironmentRevisionId ?? "";
      assert.ok(parentRevId);

      // Attach primary, linked, and referenced records
      await store1.upsertThreadRecord({
        threadId: "th-m15-fr",
        workspaceId: "ws-m15",
        module: "crm",
        entity: "deal",
        recordId: "deal-p",
        label: "Primary Deal",
        linkRole: "primary",
      });
      await store1.upsertThreadRecord({
        threadId: "th-m15-fr",
        workspaceId: "ws-m15",
        module: "projects",
        entity: "task",
        recordId: "task-l",
        label: "Linked Task",
        linkRole: "linked",
      });
      await store1.upsertThreadRecord({
        threadId: "th-m15-fr",
        workspaceId: "ws-m15",
        module: "crm",
        entity: "company",
        recordId: "comp-r",
        label: "Auto Ref",
        linkRole: "referenced",
      });

      const listSummary = (
        await store1.listThreads({ workspaceConnectionId: "ws-m15" })
      ).find((t) => t.id === "th-m15-fr");
      assert.ok(listSummary);
      assert.deepEqual(
        listSummary.explicitRecords?.map((r) => `${r.linkRole}:${r.recordId}`),
        ["primary:deal-p", "linked:task-l"],
      );
    } finally {
      await store1.close();
    }

    // Simulate pre-v15 state: folder-read primary root was 'rw', queued row has NULL originating revision, session has NULL connection_generation
    const raw = new DatabaseSync(dbPath);
    const now = new Date().toISOString();
    raw.exec(`
      UPDATE thread_environment_roots SET access = 'rw' WHERE revision_id = '${parentRevId}' AND role = 'primary';
      ALTER TABLE provider_sessions DROP COLUMN connection_generation;
      ALTER TABLE provider_sessions DROP COLUMN grant_epoch;
      ALTER TABLE queued_inputs DROP COLUMN originating_environment_revision_id;
      ALTER TABLE delegation_batches DROP COLUMN specs_hash;
      ALTER TABLE delegation_batches DROP COLUMN per_child_status_json;
      DROP TABLE IF EXISTS principal_grant_epochs;
      DELETE FROM schema_migrations WHERE version = 15;
    `);
    raw
      .prepare(
        `INSERT INTO provider_sessions
         (id, thread_id, provider_id, provider_version, remote_session_id, model, effort, config_generation, environment_revision_id, capability_profile, environment_kind, cwd, status, created_at, updated_at)
         VALUES (?, ?, 'codex', '1.0', 'rem-old', NULL, NULL, 1, ?, 'folder-read', 'granted-folder', '/tmp/m15-fr', 'idle', ?, ?)`,
      )
      .run("ps-pre15", "th-m15-fr", parentRevId, now, now);
    raw
      .prepare(
        `INSERT INTO queued_inputs
         (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, provider_specified, model_specified, effort_specified, execution_policy_json, status, created_at, updated_at)
         VALUES (?, ?, 1, 'Pre-v15 queued', '[]', NULL, NULL, NULL, 0, 0, 0, NULL, 'queued', ?, ?)`,
      )
      .run("qi-pre15", "th-m15-fr", now, now);
    raw.close();

    const store2 = await ThreadStore.open({ dbPath });
    try {
      const info = await store2.getSchemaInfo();
      assert.equal(info.migrations.length, 20);
      assert.equal(info.migrations[14]!.version, 15);
      assert.equal(info.migrations[15]!.version, 16);
      assert.equal(info.migrations[16]!.version, 17);
      assert.equal(info.migrations[17]!.version, 18);
      assert.equal(info.migrations[18]!.version, 19);
      assert.equal(info.migrations[19]!.version, 20);

      const rev = await store2.getActiveEnvironmentRevision("th-m15-fr");
      assert.equal(rev?.roots[0]?.access, "ro");

      const snap = await store2.getThreadSnapshot("th-m15-fr");
      const ps = snap.providerSessions.find((s) => s.id === "ps-pre15");
      assert.equal(ps?.connectionGeneration, null);
      assert.equal(ps?.grantEpoch, 0);

      // Pre-v15 queued inputs retain NULL originating revision so explicit retargeting is required
      const qi = snap.queuedInputs.find((q) => q.id === "qi-pre15");
      assert.equal(qi?.originatingEnvironmentRevisionId, null);

      // Updating environment and retargeting queued input updates originatingEnvironmentRevisionId
      const upd = await store2.updateThreadEnvironment({
        threadId: "th-m15-fr",
        executionPolicy: snap.thread.executionPolicy,
        environmentKind: "workspace-only",
        environmentConfig: {},
        environmentRoots: [],
      });
      const newRevId = upd.thread.activeEnvironmentRevisionId;
      assert.notEqual(newRevId, parentRevId);
      const retargeted = await store2.retargetQueuedInput({
        threadId: "th-m15-fr",
        inputId: "qi-pre15",
      });
      assert.equal(retargeted.queuedInput.originatingEnvironmentRevisionId, newRevId);

      // listWorkspaceRepositories omits invalid checkouts from activeCheckout
      const reg = await store2.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        kind: "git",
        name: "repo-inv",
        shortTag: "ri",
        canonicalPath: "/tmp/repo-inv",
        grantRef: "/tmp",
        validationState: "valid",
      });
      await store2.updateLocalCheckoutValidation({
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        checkoutId: reg.checkout.id,
        validationState: "grant_revoked",
      });
      const listed = await store2.listWorkspaceRepositories("ws-m15", "mem-1");
      assert.equal(listed[0]?.activeCheckout, null);
      assert.equal(listed[0]?.checkouts[0]?.validationState, "grant_revoked");

      // grantEpoch + delegation batch specsHash conflict & incremental perChildStatus
      assert.equal((await store2.getGrantEpoch({ workspaceConnectionId: "ws-m15", memberId: "mem-1" })).grantEpoch, 0);
      assert.equal((await store2.bumpGrantEpoch({ workspaceConnectionId: "ws-m15", memberId: "mem-1" })).grantEpoch, 1);

      const batch1 = await store2.createOrGetDelegationBatch({
        parentThreadId: "th-m15-fr",
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        idempotencyKey: "k-m15",
        specsHash: "hash-v1",
        childSpecs: [{ clientRequestId: "c1", title: "C1", prompt: "go" }],
      });
      assert.equal(batch1.conflict, false);
      const batchConflict = await store2.createOrGetDelegationBatch({
        parentThreadId: "th-m15-fr",
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        idempotencyKey: "k-m15",
        specsHash: "hash-v2",
        childSpecs: [{ clientRequestId: "c1", title: "C1", prompt: "changed" }],
      });
      assert.equal(batchConflict.conflict, true);

      const patched = await store2.updateDelegationBatch({
        id: batch1.batch.id,
        addChildThreadId: "child-1",
        perChildStatusPatch: { c1: { status: "launched", threadId: "child-1" } },
      });
      assert.deepEqual(patched.childThreadIds, ["child-1"]);
      assert.equal(patched.perChildStatus?.["c1"]?.status, "launched");
      assert.equal((await store2.listLaunchingDelegationBatches()).length, 1);

      // Migration 16: removeLocalCheckout tombstones instead of deleting, preserving thread_environment_roots.checkout_id
      const thBound = await store2.createThread({
        id: "th-m16-bound",
        title: "Checkout bound",
        workspaceConnectionId: "ws-m15",
        originKind: "manual",
        originRef: null,
        executionPolicy: snap.thread.executionPolicy,
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/tmp/repo-inv", repositoryId: reg.repository.id },
        primaryRepositoryId: reg.repository.id,
        environmentRoots: [
          {
            repositoryId: reg.repository.id,
            checkoutId: reg.checkout.id,
            role: "primary",
            access: "rw",
            resolvedRootPath: "/tmp/repo-inv",
          },
        ],
      });
      await store2.removeLocalCheckout({
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        checkoutId: reg.checkout.id,
      });
      assert.equal(
        await store2.getLocalCheckout({
          workspaceConnectionId: "ws-m15",
          memberId: "mem-1",
          checkoutId: reg.checkout.id,
        }),
        null,
      );
      const revAfterRemove = await store2.getActiveEnvironmentRevision(thBound.thread.id);
      assert.equal(revAfterRemove?.roots[0]?.checkoutId, reg.checkout.id);
      // Re-registering same canonical path creates a NEW checkout ID
      const rereg = await store2.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        kind: "git",
        name: "repo-inv",
        shortTag: "ri",
        canonicalPath: "/tmp/repo-inv",
        grantRef: "/tmp",
        validationState: "valid",
      });
      assert.notEqual(rereg.checkout.id, reg.checkout.id);

      // Migration 17: durable principal_grant_pins CRUD
      await store2.upsertPrincipalGrantPin({
        principalKey: "ws-m15::mem-1",
        grantPath: "/tmp/repo-inv",
        pinnedRealPath: "/tmp/repo-inv",
        dev: 100,
        ino: 200,
        pinError: null,
      });
      const pins = await store2.listPrincipalGrantPins("ws-m15::mem-1");
      assert.equal(pins.length, 1);
      assert.equal(pins[0]?.dev, 100);
      assert.equal(pins[0]?.ino, 200);
      await store2.deletePrincipalGrantPin("ws-m15::mem-1", "/tmp/repo-inv");
      assert.equal((await store2.listPrincipalGrantPins("ws-m15::mem-1")).length, 0);

      // Migration 18: workspace_environments, project_default_environments, and environment_id bindings
      const createdEnv = await store2.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        name: "Full-stack dev",
        description: "Primary + cloud ref",
        runtimeKind: "git-worktree",
        primaryRepositoryId: rereg.repository.id,
        referenceRepositoryIds: ["repo-ref-1"],
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "accept-edits",
        workspaceAuthorityOverride: { external_effect: "deny" },
      });
      assert.equal(createdEnv.source, "custom");
      assert.equal(createdEnv.name, "Full-stack dev");
      assert.equal(createdEnv.maxLocalApprovalMode, "accept-edits");
      assert.deepEqual(createdEnv.workspaceAuthorityOverride, {
        external_effect: "deny",
      });

      // Strict principal isolation across members
      assert.equal(
        (await store2.listWorkspaceEnvironments("ws-m15", "mem-other")).length,
        0,
      );
      assert.equal(
        await store2.getWorkspaceEnvironment({
          workspaceConnectionId: "ws-m15",
          memberId: "mem-other",
          environmentId: createdEnv.id,
        }),
        null,
      );

      // Thread revision persists environment_id
      const thEnv = await store2.createThread({
        id: "th-m18-env",
        title: "Named env thread",
        workspaceConnectionId: "ws-m15",
        originKind: "manual",
        originRef: null,
        executionPolicy: snap.thread.executionPolicy,
        environmentKind: "granted-folder",
        environmentConfig: {
          cwd: "/tmp/repo-inv",
          repositoryId: rereg.repository.id,
          environmentId: createdEnv.id,
        },
        primaryRepositoryId: rereg.repository.id,
      });
      const revEnv = await store2.getActiveEnvironmentRevision(thEnv.thread.id);
      assert.equal(revEnv?.environmentId, createdEnv.id);

      // Project default environment CRUD
      const projDef = await store2.setProjectDefaultEnvironment({
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        projectRecordId: "proj-launch",
        environmentId: createdEnv.id,
      });
      assert.equal(projDef?.environmentId, createdEnv.id);
      assert.equal(
        (await store2.listProjectDefaultEnvironments("ws-m15", "mem-1")).length,
        1,
      );
      assert.equal(
        await store2.setProjectDefaultEnvironment({
          workspaceConnectionId: "ws-m15",
          memberId: "mem-1",
          projectRecordId: "proj-launch",
          environmentId: null,
        }),
        null,
      );
      assert.equal(
        (await store2.listProjectDefaultEnvironments("ws-m15", "mem-1")).length,
        0,
      );

      // Device execution grant persists optional environment_id
      const devGrant = await store2.upsertDeviceExecutionGrant({
        id: "dg-m18-1",
        workspaceId: "ws-m15",
        memberId: "mem-1",
        scheduleId: "sched-nightly",
        commandIdentity: "codex-cli",
        workingDir: "/tmp/repo-inv",
        configVersion: "v1",
        environmentId: createdEnv.id,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      assert.equal(devGrant.environmentId, createdEnv.id);
      const activeGrant = await store2.getActiveDeviceExecutionGrant({
        workspaceId: "ws-m15",
        memberId: "mem-1",
        scheduleId: "sched-nightly",
        commandIdentity: "codex-cli",
        workingDir: "/tmp/repo-inv",
        configVersion: "v1",
      });
      assert.equal(activeGrant?.environmentId, createdEnv.id);

      // Archive + clear on connection cleanup
      const archivedEnv = await store2.archiveWorkspaceEnvironment({
        workspaceConnectionId: "ws-m15",
        memberId: "mem-1",
        environmentId: createdEnv.id,
        archived: true,
      });
      assert.ok(archivedEnv?.archivedAt);
      assert.equal(
        (await store2.listWorkspaceEnvironments("ws-m15", "mem-1")).length,
        0,
      );
      assert.equal(
        (
          await store2.listWorkspaceEnvironments("ws-m15", "mem-1", {
            includeArchived: true,
          })
        ).length,
        1,
      );
      await store2.clearWorkspaceEnvironmentsForConnection("ws-m15");
      assert.equal(
        (
          await store2.listWorkspaceEnvironments("ws-m15", "mem-1", {
            includeArchived: true,
          })
        ).length,
        0,
      );
    } finally {
      await store2.close();
    }
  });

  it("Migration 19: upgrades idempotently, persists project_default_dismissals + draft linkedRecords/fromProjectDefault, cleans repo project defaults on archive, and resolves legacy vs env-bound grants", async () => {
    const dir = makeTempDir("oe-store-v19-");
    const dbPath = path.join(dir, "threads.db");

    // 1. Seed a DB and simulate pre-v19 state (partial & full rollback) to test idempotency
    const seedStore = await ThreadStore.open({ dbPath });
    try {
      await seedStore.setComposeDraft({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        connectionGeneration: 1,
        draftId: "draft-pre19",
        text: "Pre-v19 draft text",
        environmentKind: "workspace-only",
        localApprovalMode: "standard",
      });
    } finally {
      await seedStore.close();
    }

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS project_default_dismissals;
      ALTER TABLE compose_drafts DROP COLUMN linked_records_json;
      ALTER TABLE compose_drafts DROP COLUMN from_project_default;
      DELETE FROM schema_migrations WHERE version = 19;
    `);
    raw.close();

    const store = await ThreadStore.open({ dbPath });
    try {
      const info = await store.getSchemaInfo();
      assert.equal(info.migrations.length, 20);
      assert.equal(info.migrations[18]!.version, 19);
      assert.equal(info.migrations[19]!.version, 20);
      assert.ok(info.tables.includes("project_default_dismissals"));

      // Pre-existing draft hydrates cleanly with null/false defaults
      const preDraft = await store.getComposeDraft("ws-v19", "mem-1", 1);
      assert.equal(preDraft?.text, "Pre-v19 draft text");
      assert.equal(preDraft?.linkedRecords, null);
      assert.equal(preDraft?.fromProjectDefault, false);

      // Re-running migration 19 when columns already exist is idempotent
      await store.close();
      const rawPartial = new DatabaseSync(dbPath);
      rawPartial.exec("DELETE FROM schema_migrations WHERE version = 19;");
      rawPartial.close();
    } finally {
      await store.close().catch(() => {});
    }

    const store2 = await ThreadStore.open({ dbPath });
    try {
      // 2. project_default_dismissals CRUD, member isolation & connection clear purge
      const d1 = await store2.setProjectDefaultDismissal({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        projectRecordId: "proj-alpha",
        dismissed: true,
      });
      assert.equal(d1?.projectRecordId, "proj-alpha");
      assert.ok(d1?.dismissedAt);

      // Upsert updates timestamp without duplicating row
      const d1Updated = await store2.setProjectDefaultDismissal({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        projectRecordId: "proj-alpha",
        dismissed: true,
      });
      assert.equal(d1Updated?.projectRecordId, "proj-alpha");

      await store2.setProjectDefaultDismissal({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-2",
        projectRecordId: "proj-beta",
        dismissed: true,
      });

      const mem1Dismissals = await store2.listProjectDefaultDismissals(
        "ws-v19",
        "mem-1",
      );
      assert.deepEqual(
        mem1Dismissals.map((d) => d.projectRecordId),
        ["proj-alpha"],
      );
      assert.equal(
        (await store2.listProjectDefaultDismissals("ws-v19", "mem-2")).length,
        1,
      );

      // Clearing dismissal removes row
      const cleared = await store2.setProjectDefaultDismissal({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        projectRecordId: "proj-alpha",
        dismissed: false,
      });
      assert.equal(cleared, null);
      assert.equal(
        (await store2.listProjectDefaultDismissals("ws-v19", "mem-1")).length,
        0,
      );

      // Re-add dismissal for mem-1 and verify member-scoped clearWorkspaceEnvironmentsForConnection purges only mem-1
      await store2.setProjectDefaultDismissal({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        projectRecordId: "proj-gamma",
        dismissed: true,
      });
      await store2.clearWorkspaceEnvironmentsForConnection("ws-v19", "mem-1");
      assert.equal(
        (await store2.listProjectDefaultDismissals("ws-v19", "mem-1")).length,
        0,
      );
      assert.equal(
        (await store2.listProjectDefaultDismissals("ws-v19", "mem-2")).length,
        1,
      );
      await store2.clearWorkspaceEnvironmentsForConnection("ws-v19");
      assert.equal(
        (await store2.listProjectDefaultDismissals("ws-v19", "mem-2")).length,
        0,
      );

      // 3. compose_drafts linked_records_json & from_project_default persistence + attachment reset
      const savedDraft = await store2.setComposeDraft({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        connectionGeneration: 1,
        draftId: "draft-proj-1",
        text: "Draft in project",
        environmentKind: "granted-folder",
        folderPath: "/tmp/repo-a",
        localApprovalMode: "accept-edits",
        linkedRecords: [
          {
            module: "projects",
            entity: "project",
            recordId: "proj-alpha",
            label: "Alpha Launch",
            linkRole: "primary",
          },
        ],
        fromProjectDefault: true,
      });
      assert.equal(savedDraft.fromProjectDefault, true);
      assert.deepEqual(savedDraft.linkedRecords, [
        {
          module: "projects",
          entity: "project",
          recordId: "proj-alpha",
          label: "Alpha Launch",
          linkRole: "primary",
        },
      ]);

      // Preserved across partial setComposeDraft updates on same draftId
      const partialUpdate = await store2.setComposeDraft({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        connectionGeneration: 1,
        draftId: "draft-proj-1",
        text: "Edited draft text",
      });
      assert.equal(partialUpdate.fromProjectDefault, true);
      assert.equal(partialUpdate.linkedRecords?.length, 1);

      // Switching draftId via upsertComposeDraftAttachment resets linked_records_json and from_project_default
      const resetViaAttachment = await store2.upsertComposeDraftAttachment({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        connectionGeneration: 1,
        draftId: "draft-fresh-2",
        attachment: {
          id: "att-1",
          name: "spec.txt",
          path: "/tmp/spec.txt",
          mimeType: "text/plain",
          byteLen: 12,
        },
      });
      assert.equal(resetViaAttachment.linkedRecords, null);
      assert.equal(resetViaAttachment.fromProjectDefault, false);

      // 4. updateWorkspaceRepository({ archive: true }) cleans project_default_environments for 'repo:' || id
      //    while preserving device_execution_grants so PairedRunner fails closed
      const repoReg = await store2.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        kind: "git",
        name: "core-repo",
        shortTag: "core",
        canonicalPath: "/tmp/core-repo",
        grantRef: "/tmp",
        validationState: "valid",
      });
      const repoEnvId = `repo:${repoReg.repository.id}`;
      await store2.setProjectDefaultEnvironment({
        workspaceConnectionId: "ws-v19",
        memberId: "mem-1",
        projectRecordId: "proj-alpha",
        environmentId: repoEnvId,
      });
      await store2.upsertDeviceExecutionGrant({
        id: "dg-repo-arch",
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-repo",
        commandIdentity: "claude",
        workingDir: "/tmp/core-repo",
        configVersion: "1",
        environmentId: repoEnvId,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });

      await store2.updateWorkspaceRepository({
        workspaceConnectionId: "ws-v19",
        repositoryId: repoReg.repository.id,
        archive: true,
      });
      assert.equal(
        (await store2.listProjectDefaultEnvironments("ws-v19", "mem-1")).length,
        0,
      );
      // Omitted or empty memberId returns [] (fail-closed principal scoping)
      assert.deepEqual(await store2.listDeviceExecutionGrants("ws-v19"), []);
      assert.deepEqual(
        await store2.listDeviceExecutionGrants("ws-v19", ""),
        [],
      );
      const preservedGrants = await store2.listDeviceExecutionGrants(
        "ws-v19",
        "mem-1",
      );
      assert.equal(preservedGrants.length, 1);
      assert.equal(preservedGrants[0]?.status, "active");
      assert.equal(preservedGrants[0]?.environmentId, repoEnvId);

      // 5. Grant resolution: legacy environment_id IS NULL requires exact working_dir;
      //    environment_id IS NOT NULL matches across differing working_dir (preferring exact match)
      await store2.upsertDeviceExecutionGrant({
        id: "dg-legacy",
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-legacy",
        commandIdentity: "node",
        workingDir: "/tmp/legacy-dir",
        configVersion: "1",
        environmentId: null,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      assert.equal(
        await store2.findActiveDeviceExecutionGrant({
          workspaceId: "ws-v19",
          memberId: "mem-1",
          scheduleId: "sched-legacy",
          commandIdentity: "node",
          workingDir: "/tmp/other-dir",
          configVersion: "1",
        }),
        null,
      );
      assert.equal(
        (
          await store2.getActiveDeviceExecutionGrant({
            workspaceId: "ws-v19",
            memberId: "mem-1",
            scheduleId: "sched-legacy",
            commandIdentity: "node",
            workingDir: "/tmp/legacy-dir",
            configVersion: "1",
          })
        )?.id,
        "dg-legacy",
      );
      // Legacy grant has environment_id NULL so findActiveEnvironmentGrantForSchedule returns null
      assert.equal(
        await store2.findActiveEnvironmentGrantForSchedule({
          workspaceId: "ws-v19",
          memberId: "mem-1",
          scheduleId: "sched-legacy",
        }),
        null,
      );

      // Environment-bound grant matches even when workingDir is "" or a worktree/scratch dir
      await store2.upsertDeviceExecutionGrant({
        id: "dg-env-bound",
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-env",
        commandIdentity: "claude",
        workingDir: "",
        configVersion: "2",
        environmentId: "builtin:workspace-only",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      assert.equal(
        (
          await store2.findActiveDeviceExecutionGrant({
            workspaceId: "ws-v19",
            memberId: "mem-1",
            scheduleId: "sched-env",
            commandIdentity: "claude",
            workingDir: "/tmp/per-run-scratch",
            configVersion: "2",
          })
        )?.id,
        "dg-env-bound",
      );
      assert.equal(
        (
          await store2.findActiveEnvironmentGrantForSchedule({
            workspaceId: "ws-v19",
            memberId: "mem-1",
            scheduleId: "sched-env",
            configVersion: "2",
          })
        )?.id,
        "dg-env-bound",
      );
      assert.equal(
        await store2.findActiveEnvironmentGrantForSchedule({
          workspaceId: "ws-v19",
          memberId: "mem-1",
          scheduleId: "sched-env",
          configVersion: "99",
        }),
        null,
      );

      // invalidateDeviceExecutionGrants requires non-empty memberId (empty memberId leaves grants intact),
      // while invalidateDeviceExecutionGrantsForScheduleMutation invalidates across members on schedule edit
      await store2.upsertDeviceExecutionGrant({
        id: "dg-inv-1",
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-inv",
        commandIdentity: "claude",
        workingDir: "",
        configVersion: "1",
        environmentId: "builtin:workspace-only",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store2.upsertDeviceExecutionGrant({
        id: "dg-inv-2",
        workspaceId: "ws-v19",
        memberId: "mem-2",
        scheduleId: "sched-inv",
        commandIdentity: "claude",
        workingDir: "",
        configVersion: "1",
        environmentId: "builtin:workspace-only",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });

      const emptyInv = await store2.invalidateDeviceExecutionGrants(
        "ws-v19",
        "sched-inv",
        "",
      );
      assert.equal(emptyInv.invalidated, 0);
      assert.equal(
        (await store2.getDeviceExecutionGrant("dg-inv-1"))?.status,
        "active",
      );
      assert.equal(
        (await store2.getDeviceExecutionGrant("dg-inv-2"))?.status,
        "active",
      );

      const mem1Inv = await store2.invalidateDeviceExecutionGrants(
        "ws-v19",
        "sched-inv",
        "mem-1",
      );
      assert.equal(mem1Inv.invalidated, 1);
      assert.equal(
        (await store2.getDeviceExecutionGrant("dg-inv-1"))?.status,
        "invalidated",
      );
      assert.equal(
        (await store2.getDeviceExecutionGrant("dg-inv-2"))?.status,
        "active",
      );

      const schedMutInv =
        await store2.invalidateDeviceExecutionGrantsForScheduleMutation({
          workspaceId: "ws-v19",
          scheduleId: "sched-inv",
        });
      assert.equal(schedMutInv.invalidated, 1);
      assert.equal(
        (await store2.getDeviceExecutionGrant("dg-inv-2"))?.status,
        "invalidated",
      );

      // findAllActiveScheduleGrantsForConfig filters strictly by (workspaceId, memberId, scheduleId, status='active', optional configVersion)
      await store2.upsertDeviceExecutionGrant({
        id: "dg-cfg-1a",
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-multi-cfg",
        commandIdentity: "claude",
        workingDir: "/tmp/a",
        configVersion: "1",
        environmentId: "env-a",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store2.upsertDeviceExecutionGrant({
        id: "dg-cfg-1b",
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-multi-cfg",
        commandIdentity: "codex",
        workingDir: "/tmp/b",
        configVersion: "1",
        environmentId: "env-b",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store2.upsertDeviceExecutionGrant({
        id: "dg-cfg-v2",
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-multi-cfg",
        commandIdentity: "claude",
        workingDir: "/tmp/a",
        configVersion: "2",
        environmentId: "env-a",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store2.upsertDeviceExecutionGrant({
        id: "dg-cfg-revoked",
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-multi-cfg",
        commandIdentity: "gemini",
        workingDir: "/tmp/a",
        configVersion: "1",
        environmentId: "env-a",
        status: "revoked",
        grantedAt: new Date().toISOString(),
        invalidatedAt: new Date().toISOString(),
      });
      await store2.upsertDeviceExecutionGrant({
        id: "dg-cfg-other-mem",
        workspaceId: "ws-v19",
        memberId: "mem-2",
        scheduleId: "sched-multi-cfg",
        commandIdentity: "claude",
        workingDir: "/tmp/a",
        configVersion: "1",
        environmentId: "env-a",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });

      const v1Grants = await store2.findAllActiveScheduleGrantsForConfig({
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-multi-cfg",
        configVersion: "1",
      });
      assert.deepEqual(
        v1Grants.map((g) => g.id).sort(),
        ["dg-cfg-1a", "dg-cfg-1b"],
      );
      const allActiveForMem1 = await store2.findAllActiveScheduleGrantsForConfig({
        workspaceId: "ws-v19",
        memberId: "mem-1",
        scheduleId: "sched-multi-cfg",
      });
      assert.deepEqual(
        allActiveForMem1.map((g) => g.id).sort(),
        ["dg-cfg-1a", "dg-cfg-1b", "dg-cfg-v2"],
      );
    } finally {
      await store2.close();
    }
  });

  it("Migration 20: widens thread_environment_roots roles, backfills writable_repository_ids_json, round-trips multi-writable drafts, and persists managed worktree bundles & exclusions", async () => {
    const appDataDir = makeTempDir("oe-v20-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });
    try {
      const info = await store.getSchemaInfo();
      assert.equal(info.migrations.length, 20);
      assert.ok(info.tables.includes("managed_worktree_bundles"));
      assert.ok(info.tables.includes("managed_worktree_members"));
      assert.ok(info.tables.includes("parent_folder_exclusions"));

      const r1 = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-v20",
        memberId: "mem-1",
        kind: "git",
        name: "core",
        shortTag: "core",
        canonicalPath: "/tmp/stack/core",
        grantRef: "/tmp/stack",
        autoDiscovered: true,
      });
      const r2 = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-v20",
        memberId: "mem-1",
        kind: "git",
        name: "cloud",
        shortTag: "cloud",
        canonicalPath: "/tmp/stack/cloud",
        grantRef: "/tmp/stack",
        autoDiscovered: false,
      });
      assert.equal(r1.checkout.autoDiscovered, true);
      assert.equal(r2.checkout.autoDiscovered, false);

      // Re-upserting an explicitly user-registered checkout as autoDiscovered preserves autoDiscovered=false
      const r2Again = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-v20",
        memberId: "mem-1",
        kind: "git",
        name: "cloud",
        shortTag: "cloud",
        canonicalPath: "/tmp/stack/cloud",
        grantRef: "/tmp/stack",
        autoDiscovered: true,
      });
      assert.equal(r2Again.checkout.autoDiscovered, false);

      // Multi-writable workspace_environments persistence
      const env = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-v20",
        memberId: "mem-1",
        name: "Full stack",
        runtimeKind: "git-worktree",
        primaryRepositoryId: r1.repository.id,
        writableRepositoryIds: [r1.repository.id, r2.repository.id],
      });
      assert.deepEqual(env.writableRepositoryIds, [
        r1.repository.id,
        r2.repository.id,
      ]);

      // Draft environmentSelection round-trips writableRepositoryIds and baseRefsByRepositoryId
      await store.setComposeDraft({
        workspaceConnectionId: "ws-v20",
        memberId: "mem-1",
        connectionGeneration: 1,
        draftId: "draft-v20",
        text: "Multi-repo test",
        environmentKind: "git-worktree",
        environmentSelection: {
          mode: "repos",
          environmentId: env.id,
          primaryRepositoryId: r1.repository.id,
          writableRepositoryIds: [r1.repository.id, r2.repository.id],
          worktree: true,
          baseRefsByRepositoryId: { [r1.repository.id]: "main", [r2.repository.id]: "master" },
          referenceRepositoryIds: [],
        },
      });
      const restoredDraft = await store.getComposeDraft("ws-v20", "mem-1", 1);
      assert.deepEqual(restoredDraft?.environmentSelection?.writableRepositoryIds, [
        r1.repository.id,
        r2.repository.id,
      ]);
      assert.deepEqual(restoredDraft?.environmentSelection?.baseRefsByRepositoryId, {
        [r1.repository.id]: "main",
        [r2.repository.id]: "master",
      });

      // Thread creation with primary + writable + nested roots & managed worktree bundle
      const created = await store.createThread({
        id: "th-v20",
        title: "Multi-repo",
        workspaceConnectionId: "ws-v20",
        executionPolicy: {
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "deny",
          },
          capabilityProfile: "code-execution",
          localApprovalMode: "standard",
        },
        environmentKind: "git-worktree",
        environmentConfig: { cwd: "/tmp/bundles/th-v20/wb-1" },
        originKind: "user",
        originRef: null,
        primaryRepositoryId: r1.repository.id,
        environmentRoots: [
          {
            repositoryId: r1.repository.id,
            checkoutId: r1.checkout.id,
            role: "primary",
            access: "rw",
            resolvedRootPath: "/tmp/bundles/th-v20/wb-1/core",
            repoRootPath: "/tmp/stack/core",
            worktreePath: "/tmp/bundles/th-v20/wb-1/core",
            managedWorktree: true,
          },
          {
            repositoryId: r2.repository.id,
            checkoutId: r2.checkout.id,
            role: "writable",
            access: "rw",
            resolvedRootPath: "/tmp/bundles/th-v20/wb-1/cloud",
            repoRootPath: "/tmp/stack/cloud",
            worktreePath: "/tmp/bundles/th-v20/wb-1/cloud",
            managedWorktree: true,
          },
        ],
      });
      assert.equal(created.thread.environmentRoots?.length, 2);
      assert.equal(created.thread.environmentRoots?.[0]?.role, "primary");
      assert.equal(created.thread.environmentRoots?.[1]?.role, "writable");

      const bundle = await store.createManagedWorktreeBundle({
        id: "wb-1",
        threadId: "th-v20",
        workspaceConnectionId: "ws-v20",
        memberId: "mem-1",
        bundleDir: "/tmp/bundles/th-v20/wb-1",
        members: [
          {
            id: "wbm-1",
            repositoryId: r1.repository.id,
            checkoutId: r1.checkout.id,
            memberDirName: "core",
            repoRootPath: "/tmp/stack/core",
            worktreePath: "/tmp/bundles/th-v20/wb-1/core",
            branchName: "oe/test-123456",
            branchCreatedByBundle: true,
            baseCommitSha: "abc1234",
          },
        ],
      });
      assert.equal(bundle.status, "provisioning");
      assert.equal(bundle.members.length, 1);

      // Exclusions CRUD + tombstone check
      await store.addParentFolderExclusion({
        workspaceConnectionId: "ws-v20",
        memberId: "mem-1",
        parentCanonicalPath: "/tmp/stack",
        childCanonicalPath: "/tmp/stack/ignored",
      });
      const excl = await store.listParentFolderExclusions({
        workspaceConnectionId: "ws-v20",
        memberId: "mem-1",
        parentCanonicalPath: "/tmp/stack",
      });
      assert.equal(excl.length, 1);
      assert.equal(excl[0]!.childCanonicalPath, "/tmp/stack/ignored");
    } finally {
      await store.close();
    }
  });
});
