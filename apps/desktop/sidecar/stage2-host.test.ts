import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import { ByokApiDriver } from "./providers/byok-driver.ts";
import { FakeDriver } from "./providers/fake-driver.ts";
import { SessionPool } from "./providers/session-pool.ts";
import { ThreadStore } from "./store/thread-store.ts";
import {
  SidecarRpcError,
  ThreadHost,
  assertSafeThreadId,
  clampExecutionPolicy,
} from "./thread-host.ts";
import type { ProviderDriver } from "./providers/types.ts";
import type { ThreadEvent } from "./types.ts";
import { WorkspaceConnectionRegistry } from "./workspace-connection.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Stage 2 ThreadHost: escalation gate, draft staging, createAndSend, defaults & revocation", () => {
  it("enforces unified escalation gate, POLICY_DENIED on turn approval escalation, session reset on downgrade, and workspace confirm floor under full-access", async () => {
    const appDataDir = makeTempDir("oe-s2-gate-");
    const grantedDir = path.join(appDataDir, "granted-proj");
    fs.mkdirSync(grantedDir, { recursive: true });
    fs.writeFileSync(path.join(grantedDir, "README.md"), "hello\n");

    let upstreamCalls = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/api/desktop/actions/describe") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              name: "crm.deal.update",
              riskTier: "external_effect",
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
          const rpc = JSON.parse(bodyText) as {
            id: unknown;
            method: string;
          };
          if (rpc.method === "tools/list") {
            res.writeHead(200, { "content-type": "application/json" });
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
          upstreamCalls += 1;
          res.writeHead(200, { "content-type": "application/json" });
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
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            member: { id: "mem-s2", role: "owner" },
            installationId: "inst-s2",
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (server.address() as { port: number }).port;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-s2",
      name: "Stage2 WS",
      baseUrl: `http://127.0.0.1:${port}`,
      token: "oe_user_s2_token",
      installationId: "inst-s2",
      memberId: "mem-s2",
    });

    const events: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: {
        onThreadEvent: (e) => events.push(e),
      },
    });
    await gateway.start();

    let closeCalls = 0;
    const baseFake = new FakeDriver({
      id: "fake",
      toolInvoker: async (ctx) => {
        const resp = await fetch(ctx.gatewayUrl!, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ctx.gatewayToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ctx.toolCallId,
            method: "tools/call",
            params: {
              name: "ext_slack_post",
              arguments: {
                retryKey: ctx.retryKey,
                input: { text: "hello" },
              },
            },
          }),
        });
        const body = (await resp.json()) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        const text = body.result?.content?.[0]?.text ?? "";
        return body.result?.isError
          ? { status: "denied", riskTier: "external_effect", error: text }
          : { status: "succeeded", riskTier: "external_effect", output: text };
      },
    });
    const wrappedFake: ProviderDriver = {
      capabilities: baseFake.capabilities,
      probe: (r, o) => baseFake.probe(r, o),
      startOrResumeSession: async (p, emit) => {
        const h = await baseFake.startOrResumeSession(p, emit);
        return {
          ...h,
          close: async () => {
            closeCalls += 1;
            await h.close();
          },
        };
      },
    };
    const byokDriver = new ByokApiDriver();
    const sessionPool = new SessionPool({ maxWarmProcesses: 8 });
    const host = new ThreadHost({
      store,
      appDataDir,
      connectionRegistry: registry,
      gateway,
      sessionPool,
      drivers: [wrappedFake, byokDriver],
      defaultProviderId: "fake",
      grantedFolders: [grantedDir],
      clampCallerPolicy: true,
      hooks: {
        onThreadEvent: (e) => events.push(e),
      },
    });

    try {
      // 1. clampExecutionPolicy preserves & clamps localApprovalMode
      const cWrite = clampExecutionPolicy(
        {
          capabilityProfile: "folder-write",
          localApprovalMode: "full-access",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "allow",
            destructive: "allow",
            admin: "allow",
          },
        },
        "folder-write",
      );
      assert.equal(cWrite.localApprovalMode, "standard");
      assert.equal(cWrite.workspaceAuthority.external_effect, "confirm");
      assert.equal(
        clampExecutionPolicy(
          {
            capabilityProfile: "code-execution",
            localApprovalMode: "full-access",
            workspaceAuthority: cWrite.workspaceAuthority,
          },
          "code-execution",
        ).localApprovalMode,
        "full-access",
      );

      // 2. Unified creation gate rejects non-business without confirmEscalation
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "ws-s2",
            capabilityProfile: "folder-read",
            environmentKind: "granted-folder",
            environmentConfig: { cwd: grantedDir },
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );
      await assert.rejects(
        () =>
          host.createAndSend({
            clientRequestId: "req-unconf-1",
            workspaceConnectionId: "ws-s2",
            text: "Should fail",
            environmentKind: "granted-folder",
            localApprovalMode: "full-access",
            environmentConfig: { cwd: grantedDir },
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );

      // 3. byok rejects folder-write / accept-edits
      await assert.rejects(
        () =>
          host.createAndSend({
            clientRequestId: "req-byok-bad",
            workspaceConnectionId: "ws-s2",
            providerId: "byok",
            text: "No folder for byok",
            environmentKind: "granted-folder",
            localApprovalMode: "accept-edits",
            environmentConfig: { cwd: grantedDir },
            confirmEscalation: true,
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "UNSUPPORTED_PROFILE",
      );

      // 4. Create full-access granted-folder thread via createAndSend and verify workspace confirm floor STILL prompts!
      const created = await host.createAndSend({
        clientRequestId: "req-fa-1",
        workspaceConnectionId: "ws-s2",
        text: "[tool:actions_run] Mutate CRM under full-access",
        environmentKind: "granted-folder",
        localApprovalMode: "full-access",
        environmentConfig: { cwd: grantedDir },
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "full-access",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            // Forged allow MUST be clamped back to confirm!
            external_effect: "allow",
            destructive: "allow",
            admin: "allow",
          },
        },
        confirmEscalation: true,
      });
      assert.equal(created.idempotentHit, false);
      assert.equal(
        created.thread.executionPolicy.workspaceAuthority.external_effect,
        "confirm",
      );
      assert.equal(created.thread.executionPolicy.localApprovalMode, "full-access");

      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === created.thread.id &&
            e.kind === "interaction_requested",
        ),
      );
      assert.equal(
        upstreamCalls,
        0,
        "Workspace external_effect must still require desktop_confirmation even under full-access",
      );
      const inter = events.find(
        (
          e,
        ): e is Extract<ThreadEvent, { kind: "interaction_requested" }> =>
          e.threadId === created.thread.id &&
          e.kind === "interaction_requested",
      )!;
      await host.resolveInteraction({
        threadId: created.thread.id,
        interactionId: inter.payload.interactionId,
        decision: "approve",
      });
      await waitUntil(() =>
        events.some(
          (e) =>
            e.threadId === created.thread.id && e.kind === "turn_completed",
        ),
      );
      assert.equal(upstreamCalls, 1);

      // 5. Downgrading localApprovalMode via updateEnvironment closes active session & retires remoteSessionId
      const closeBefore = closeCalls;
      const downgraded = await host.updateEnvironment({
        threadId: created.thread.id,
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        localApprovalMode: "standard",
        environmentConfig: { cwd: grantedDir },
      });
      assert.equal(
        downgraded.thread.executionPolicy.localApprovalMode,
        "standard",
      );
      assert.ok(closeCalls > closeBefore);
      assert.equal(
        downgraded.snapshot.providerSessions.every(
          (s) => s.status === "closed" && s.remoteSessionId === null,
        ),
        true,
      );

      // 6. sendTurn and enqueueFollowUp reject localApprovalMode > thread's localApprovalMode with POLICY_DENIED
      await assert.rejects(
        () =>
          host.sendTurn({
            threadId: created.thread.id,
            text: "Try elevating on turn",
            localApprovalMode: "accept-edits",
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "POLICY_DENIED",
      );
      await assert.rejects(
        () =>
          host.enqueueFollowUp({
            threadId: created.thread.id,
            text: "Try elevating on follow-up",
            localApprovalMode: "full-access",
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "POLICY_DENIED",
      );

      // Re-elevating localApprovalMode via updateEnvironment requires confirmEscalation: true
      await assert.rejects(
        () =>
          host.updateEnvironment({
            threadId: created.thread.id,
            capabilityProfile: "code-execution",
            environmentKind: "granted-folder",
            localApprovalMode: "accept-edits",
            environmentConfig: { cwd: grantedDir },
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError &&
          err.code === "ESCALATION_CONFIRMATION_REQUIRED",
      );
    } finally {
      await host.close();
      await sessionPool.close();
      await gateway.close();
      await store.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("isolates _drafts, syncs compose_drafts, reaps orphans on boot, promotes on createAndSend, compensates on failure, and purges on revocation", async () => {
    const appDataDir = makeTempDir("oe-s2-drafts-");
    const repoDir = path.join(appDataDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, "init", "-b", "main");
    runGit(repoDir, "config", "user.email", "dev@example.com");
    runGit(repoDir, "config", "user.name", "Dev");
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
    runGit(repoDir, "add", "app.ts");
    runGit(repoDir, "commit", "-m", "init");

    const draftServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          member: { id: "mem-alice", role: "owner" },
          installationId: "inst-d",
        }),
      );
    });
    await new Promise<void>((r) => draftServer.listen(0, "127.0.0.1", () => r()));
    const draftPort = (draftServer.address() as { port: number }).port;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-draft",
      name: "Draft WS",
      baseUrl: `http://127.0.0.1:${draftPort}`,
      token: "oe_user_draft",
      installationId: "inst-d",
      memberId: "mem-alice",
    });

    const driver = new FakeDriver({ id: "fake", chunkDelayMs: 5 });
    const host = new ThreadHost({
      store,
      appDataDir,
      connectionRegistry: registry,
      drivers: [driver],
      defaultProviderId: "fake",
      grantedFolders: [repoDir],
      clampCallerPolicy: true,
    });

    try {
      // 1. Stage draft attachment -> isolated in _drafts & persisted in compose_drafts
      const staged = await host.stageDraftAttachment({
        workspaceConnectionId: "ws-draft",
        draftId: "draft-1",
        name: "notes.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("hello draft world", "utf8").toString("base64"),
      });
      assert.ok(staged.attachment.path!.includes(`${path.sep}_drafts${path.sep}`));
      assert.equal(fs.existsSync(staged.attachment.path!), true);
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(staged.attachment.path!).mode & 0o777, 0o600);
      }

      const draftRead = await host.getComposeDraft("ws-draft");
      assert.equal(draftRead.draft?.attachments.length, 1);
      assert.equal(draftRead.draft?.attachments[0]!.id, staged.attachment.id);

      // 2. Orphan draft directory reaped on reconcileOnBoot while active draft stays intact
      const orphanDir = path.join(
        appDataDir,
        "scratch",
        "_drafts",
        "ws-draft",
        "deadbeef12345678",
        "orphan-draft",
      );
      fs.mkdirSync(orphanDir, { recursive: true });
      fs.writeFileSync(path.join(orphanDir, "junk.txt"), "stale");
      await host.reconcileOnBoot();
      assert.equal(fs.existsSync(orphanDir), false);
      assert.equal(fs.existsSync(staged.attachment.path!), true);

      // 3. createAndSend rejects attachments missing draftId or escaping draft dir
      await assert.rejects(
        () =>
          host.createAndSend({
            clientRequestId: "req-no-draftid",
            workspaceConnectionId: "ws-draft",
            text: "Missing draftId",
            attachments: [staged.attachment],
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ATTACHMENT",
      );
      await assert.rejects(
        () =>
          host.createAndSend({
            clientRequestId: "req-wrong-draft",
            workspaceConnectionId: "ws-draft",
            draftId: "other-draft",
            text: "Escaping draft dir",
            attachments: [staged.attachment],
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ATTACHMENT",
      );

      // 4. Failure compensation: SQLite error during createThreadAndAcceptTurn removes worktree & promoted .attachments, preserves _drafts
      const wtDirBefore = fs.existsSync(path.join(appDataDir, "worktrees"))
        ? fs.readdirSync(path.join(appDataDir, "worktrees"))
        : [];
      const origCreateTx = store.createThreadAndAcceptTurn.bind(store);
      store.createThreadAndAcceptTurn = async () => {
        throw new Error("Simulated SQLite write failure");
      };
      await assert.rejects(
        () =>
          host.createAndSend({
            clientRequestId: "req-comp-1",
            workspaceConnectionId: "ws-draft",
            draftId: "draft-1",
            text: "Should compensate cleanly",
            attachments: [staged.attachment],
            environmentKind: "git-worktree",
            localApprovalMode: "accept-edits",
            environmentConfig: { cwd: repoDir },
            confirmEscalation: true,
          }),
        /Simulated SQLite write failure/,
      );
      store.createThreadAndAcceptTurn = origCreateTx;
      const wtDirAfter = fs.existsSync(path.join(appDataDir, "worktrees"))
        ? fs.readdirSync(path.join(appDataDir, "worktrees"))
        : [];
      assert.deepEqual(
        wtDirAfter,
        wtDirBefore,
        "Worktree created before failed SQLite commit must be rolled back",
      );
      assert.equal(
        fs.existsSync(staged.attachment.path!),
        true,
        "Original staged draft file must remain intact after SQLite failure",
      );

      // 5. Successful createAndSend promotes attachment, creates worktree, cleans _drafts & compose_drafts, and deduplicates clientRequestId
      const okRes = await host.createAndSend({
        clientRequestId: "req-ok-1",
        workspaceConnectionId: "ws-draft",
        draftId: "draft-1",
        text: "# Fix the login bug\nDetails here.",
        attachments: [staged.attachment],
        environmentKind: "git-worktree",
        localApprovalMode: "accept-edits",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      assert.equal(okRes.idempotentHit, false);
      assert.equal(okRes.thread.title, "Fix the login bug");
      assert.equal(okRes.thread.environmentKind, "git-worktree");
      assert.equal(okRes.thread.hasTurns, true);
      assert.equal(fs.existsSync(staged.attachment.path!), false);
      assert.equal((await host.getComposeDraft("ws-draft")).draft, null);

      const promotedAtt = okRes.snapshot.messages[0]!.attachments[0]!;
      assert.ok(promotedAtt.path!.includes(`${path.sep}.attachments${path.sep}`));
      assert.equal(fs.readFileSync(promotedAtt.path!, "utf8"), "hello draft world");

      const retryRes = await host.createAndSend({
        clientRequestId: "req-ok-1",
        workspaceConnectionId: "ws-draft",
        draftId: "draft-1",
        text: "# Fix the login bug\nDetails here.",
        attachments: [staged.attachment],
        environmentKind: "git-worktree",
        localApprovalMode: "accept-edits",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      assert.equal(retryRes.idempotentHit, true);
      assert.equal(retryRes.thread.id, okRes.thread.id);

      // Wait for active turn completion before cleanup
      await waitUntil(
        async () => (await host.getThreadSnapshot(okRes.thread.id)).turns[0]!.status === "completed",
      );

      // 6. Stage a fresh draft + defaults, then revoke workspace connection -> deterministic disk & SQLite purge
      const staged2 = await host.stageDraftAttachment({
        workspaceConnectionId: "ws-draft",
        draftId: "draft-2",
        name: "revoked.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("secret", "utf8").toString("base64"),
      });
      await host.setComposerDefaults({
        workspaceConnectionId: "ws-draft",
        providerId: "fake",
        environmentKind: "granted-folder",
        folderPath: repoDir,
        autoAcceptEditsOptIn: true,
        localApprovalMode: "accept-edits",
      });
      await registry.syncPairedWorkspaces([]); // triggers revocation on ws-draft
      await waitUntil(() => !fs.existsSync(staged2.attachment.path!));
      assert.equal(await store.getComposeDraft("ws-draft", "mem-alice"), null);
      assert.equal(await store.getComposerDefaults("ws-draft", "mem-alice"), null);
    } finally {
      await host.close();
      await store.close();
      await new Promise<void>((r) => draftServer.close(() => r()));
    }
  });

  it("revalidates remembered defaults against grantedFolders, prevents full-access/automation leakage, and prunes only empty workspace-only legacy threads", async () => {
    const appDataDir = makeTempDir("oe-s2-defaults-");
    const folderA = path.join(appDataDir, "folder-a");
    fs.mkdirSync(folderA, { recursive: true });

    const defServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          member: { id: "mem-def", role: "owner" },
          installationId: "inst-def",
        }),
      );
    });
    await new Promise<void>((r) => defServer.listen(0, "127.0.0.1", () => r()));
    const defPort = (defServer.address() as { port: number }).port;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-def",
      name: "Defaults WS",
      baseUrl: `http://127.0.0.1:${defPort}`,
      token: "oe_user_def",
      installationId: "inst-def",
      memberId: "mem-def",
    });

    const driver = new FakeDriver({ id: "fake", chunkDelayMs: 5 });
    const host = new ThreadHost({
      store,
      appDataDir,
      connectionRegistry: registry,
      drivers: [driver],
      defaultProviderId: "fake",
      grantedFolders: [folderA],
      clampCallerPolicy: true,
    });

    try {
      // 1. Save remembered defaults with accept-edits opt-in -> never stores full-access
      const setRes = await host.setComposerDefaults({
        workspaceConnectionId: "ws-def",
        providerId: "fake",
        model: "fake-1",
        effort: "high",
        environmentKind: "granted-folder",
        folderPath: folderA,
        preferWorktree: true,
        localApprovalMode: "full-access",
        autoAcceptEditsOptIn: true,
      });
      assert.equal(setRes.defaults.localApprovalMode, "standard");

      const setAccept = await host.setComposerDefaults({
        workspaceConnectionId: "ws-def",
        environmentKind: "granted-folder",
        folderPath: folderA,
        localApprovalMode: "accept-edits",
        autoAcceptEditsOptIn: true,
      });
      assert.equal(setAccept.defaults.localApprovalMode, "accept-edits");

      // Partial defaults.set (e.g. changing only providerId/model) MUST preserve accept-edits
      const partialUpdate = await host.setComposerDefaults({
        workspaceConnectionId: "ws-def",
        providerId: "fake",
        model: "fake-2",
      });
      assert.equal(partialUpdate.defaults.model, "fake-2");
      assert.equal(partialUpdate.defaults.localApprovalMode, "accept-edits");
      assert.equal(partialUpdate.defaults.autoAcceptEditsOptIn, true);

      // 2. Revoking folderA falls defaults.get back to workspace-only with folderStaleReason
      host.setGrantedFolders([]);
      const staleDef = await host.getComposerDefaults("ws-def");
      assert.equal(staleDef.defaults.environmentKind, "workspace-only");
      assert.equal(staleDef.defaults.folderPath, null);
      assert.equal(staleDef.defaults.localApprovalMode, "standard");
      assert.ok(staleDef.defaults.folderStaleReason && staleDef.defaults.folderStaleReason.length > 0);

      // 3. Automation threads NEVER inherit workspace_composer_defaults
      const autoThread = await host.ensureAutomationThread({
        threadId: "th-auto-iso",
        title: "Automation Task",
        workspaceConnectionId: "ws-def",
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
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "automation",
        originRef: "sched-1",
        scheduleId: "sched-1",
      });
      assert.equal(autoThread.thread.environmentKind, "workspace-only");
      assert.equal(autoThread.thread.executionPolicy.capabilityProfile, "business");

      // 4. Safe startup pruning of legacy empty workspace-only threads
      host.setGrantedFolders([folderA]);
      const emptyTarget = await host.createThread({
        id: "th-legacy-empty",
        workspaceConnectionId: "ws-def",
      });
      const withDraft = await host.createThread({
        id: "th-legacy-draft",
        workspaceConnectionId: "ws-def",
      });
      await host.setDraft({
        threadId: withDraft.thread.id,
        draftText: "unsent user note",
      });
      const withAtt = await host.createThread({
        id: "th-legacy-att",
        workspaceConnectionId: "ws-def",
      });
      await host.saveAttachment({
        threadId: withAtt.thread.id,
        name: "keep.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("keep", "utf8").toString("base64"),
      });
      const folderThread = await host.createThread({
        id: "th-legacy-folder",
        workspaceConnectionId: "ws-def",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: folderA },
        confirmEscalation: true,
      });

      const pruned = await host.pruneEmptyLegacyThreads();
      assert.deepEqual(pruned, [emptyTarget.thread.id]);
      assert.equal(await store.getThread(emptyTarget.thread.id), null);
      assert.ok(await store.getThread(withDraft.thread.id));
      assert.ok(await store.getThread(withAtt.thread.id));
      assert.ok(await store.getThread(folderThread.thread.id));

      // 5. Connection generation bump invalidates remembered defaults
      await registry.connectPaired({
        id: "ws-def",
        name: "Defaults WS",
        baseUrl: `http://127.0.0.1:${defPort}`,
        token: "oe_user_def_rotated",
        installationId: "inst-def",
        memberId: "mem-def",
      });
      const postBumpDef = await host.getComposerDefaults("ws-def");
      assert.equal(postBumpDef.defaults.connectionGeneration, 2);
      assert.equal(postBumpDef.defaults.providerId, null);
    } finally {
      await host.close();
      await store.close();
      await new Promise<void>((r) => defServer.close(() => r()));
    }
  });

  it("wires thread.createAndSend, draft.*, and defaults.* over sidecar NDJSON RPC", async () => {
    const appDataDir = makeTempDir("oe-s2-ndjson-");
    const wsServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          member: { id: "mem-nd", role: "owner" },
          installationId: "inst-nd",
        }),
      );
    });
    await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", () => r()));
    const wsPort = (wsServer.address() as { port: number }).port;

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
      const init = await sendRpc("init", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir,
        workspaces: [
          {
            id: "ws-nd",
            name: "ND WS",
            baseUrl: `http://127.0.0.1:${wsPort}`,
            token: "oe_user_nd",
          },
        ],
      });
      assert.equal(init["ok"], true);

      const staged = await sendRpc("da1", "draft.attachment.save", {
        workspaceConnectionId: "ws-nd",
        draftId: "draft-nd-1",
        name: "hello.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("ndjson draft", "utf8").toString("base64"),
      });
      assert.equal(staged["ok"], true);
      const savedAtt = (
        staged["result"] as {
          draftId: string;
          attachment: { id: string; path: string };
        }
      ).attachment;

      const setDef = await sendRpc("def1", "defaults.set", {
        workspaceConnectionId: "ws-nd",
        providerId: "fake",
        environmentKind: "workspace-only",
      });
      assert.equal(setDef["ok"], true);

      const getDef = await sendRpc("def2", "defaults.get", {
        workspaceConnectionId: "ws-nd",
      });
      assert.equal(getDef["ok"], true);

      const sent = await sendRpc("cs1", "thread.createAndSend", {
        clientRequestId: "req-nd-1",
        workspaceConnectionId: "ws-nd",
        draftId: "draft-nd-1",
        text: "Hello over createAndSend RPC",
        attachments: [savedAtt],
        providerId: "fake",
        environmentKind: "workspace-only",
      });
      assert.equal(sent["ok"], true);
      const csResult = sent["result"] as {
        thread: { id: string; title: string; hasTurns: boolean };
        sendResult: { turnId: string };
        idempotentHit: boolean;
      };
      assert.equal(csResult.thread.title, "Hello over createAndSend RPC");
      assert.equal(csResult.thread.hasTurns, true);
      assert.equal(csResult.idempotentHit, false);

      assert.throws(
        () => assertSafeThreadId("_drafts"),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_PATH_SEGMENT",
      );

      // Caller-supplied thread.create `id` is stripped by sidecar/index.ts
      const createRes = await sendRpc("tc-strip", "thread.create", {
        id: "_drafts",
        workspaceConnectionId: "ws-nd",
        title: "Ignore id",
      });
      assert.equal(createRes["ok"], true);
      const createdThread = (
        createRes["result"] as { thread: { id: string } }
      ).thread;
      assert.ok(createdThread.id.startsWith("th-"));

      const afterGetDraft = await sendRpc("dg1", "draft.get", {
        workspaceConnectionId: "ws-nd",
      });
      assert.equal(afterGetDraft["ok"], true);
      assert.equal(
        (afterGetDraft["result"] as { draft: unknown }).draft,
        null,
      );
    } finally {
      child.stdin.end();
      await waitUntil(() => child.exitCode !== null, 3_000).catch(() => {
        child.kill("SIGKILL");
      });
      await new Promise<void>((r) => wsServer.close(() => r()));
    }
  });
});
