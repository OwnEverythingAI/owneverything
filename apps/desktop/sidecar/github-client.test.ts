import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DisconnectGitHubInstallation,
  DiscoverGitHubInstallationRepositories,
  SelectGitHubInstallationRepositories,
  SetGitHubInstallationSync,
  SyncGitHubPullRequests,
} from "@owneverything/contracts";
import { DesktopGitHubClient, type ThreadGitContext } from "./github-client.ts";
import { SidecarRpcError } from "./thread-host.ts";
import type { WorkspaceRepositoryWithCheckout } from "./types.ts";
import { WorkspaceActionError } from "./workspace-client.ts";

function makeLocalRepo(
  id: string,
  fullName: string,
  canonicalPath: string,
  extra?: Partial<WorkspaceRepositoryWithCheckout["repository"]>,
): WorkspaceRepositoryWithCheckout {
  const name = fullName.split("/")[1] ?? fullName;
  return {
    repository: {
      id,
      workspaceConnectionId: "ws_1",
      kind: "git",
      name,
      shortTag: name.slice(0, 4),
      normalizedRemoteUrl: `github.com/${fullName.toLowerCase()}`,
      scmHost: "github.com",
      externalRepoFullName: fullName.toLowerCase(),
      externalRepoId: null,
      archivedAt: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      ...extra,
    },
    checkouts: [
      {
        id: `chk_${id}`,
        repositoryId: id,
        workspaceConnectionId: "ws_1",
        memberId: "mem_1",
        canonicalPath,
        grantRef: "/Users/dev/Code",
        isPrimaryCheckout: true,
        validationState: "valid",
        detectedRemoteUrl: `github.com/${fullName.toLowerCase()}`,
        currentBranch: "main",
        headSha: "abc123",
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: "2026-12-19T00:00:00.000Z",
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
    activeCheckout: {
      id: `chk_${id}`,
      repositoryId: id,
      workspaceConnectionId: "ws_1",
      memberId: "mem_1",
      canonicalPath,
      grantRef: "/Users/dev/Code",
      isPrimaryCheckout: true,
      validationState: "valid",
      detectedRemoteUrl: `github.com/${fullName.toLowerCase()}`,
      currentBranch: "main",
      headSha: "abc123",
      dirtyFileCount: 0,
      activeWorktreeCount: 0,
      lastInspectedAt: "2026-12-19T00:00:00.000Z",
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    },
  };
}

describe("DesktopGitHubClient", () => {
  it("returns available: false, mode: 'local' honestly in Local Mode without calling any server action", async () => {
    let actionCalls = 0;
    const client = new DesktopGitHubClient({
      getConnection: () => ({
        id: "local",
        kind: "local",
        baseUrl: "http://127.0.0.1:4321",
        status: "connected",
        memberRole: "owner",
      }),
      getClient: () => ({
        origin: "http://127.0.0.1:4321",
        callAction: async <T>(): Promise<T> => {
          actionCalls += 1;
          return [] as T;
        },
      }),
    });

    const status = await client.getStatus({ workspaceConnectionId: "local" });
    assert.equal(status.available, false);
    assert.equal(status.mode, "local");
    assert.equal(status.connected, false);
    assert.equal(status.syncEnabled, false);
    assert.equal(status.installation, null);
    assert.deepEqual(status.repositories, []);
    assert.match(status.message ?? "", /Local folders and Git work without it/i);
    assert.equal(actionCalls, 0);

    await assert.rejects(
      () => client.connectStart({ workspaceConnectionId: "local" }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === "INVALID_ENVIRONMENT",
    );

    const syncRes = await client.syncThreadPr({
      workspaceConnectionId: "local",
      threadId: "th_local",
    });
    assert.equal(syncRes.available, false);
    assert.equal(syncRes.syncedCount, 0);
    assert.deepEqual(syncRes.pullRequests, []);
    assert.equal(actionCalls, 0);
  });

  it("returns mode: 'module_disabled' when github module is disabled via enabledApps or unsupported action error", async () => {
    let enabledApps: readonly string[] | null = ["projects", "documents"];
    let shouldThrow404 = false;

    const client = new DesktopGitHubClient({
      getConnection: () => ({
        id: "ws_1",
        kind: "paired",
        baseUrl: "https://hq.owneverything.ai",
        status: "connected",
        memberRole: "owner",
      }),
      getEnabledApps: () => enabledApps,
      getClient: () => ({
        origin: "https://hq.owneverything.ai",
        callAction: async <T>(): Promise<T> => {
          if (shouldThrow404) {
            throw new WorkspaceActionError(
              404,
              "Unknown action github.installation.list",
              "UNKNOWN_ACTION",
            );
          }
          return [] as T;
        },
      }),
    });

    const disabledByApps = await client.getStatus({
      workspaceConnectionId: "ws_1",
    });
    assert.equal(disabledByApps.available, false);
    assert.equal(disabledByApps.mode, "module_disabled");
    assert.equal(disabledByApps.connected, false);

    enabledApps = null;
    shouldThrow404 = true;
    const disabledByAction = await client.getStatus({
      workspaceConnectionId: "ws_1",
    });
    assert.equal(disabledByAction.available, false);
    assert.equal(disabledByAction.mode, "module_disabled");
    assert.equal(disabledByAction.connected, false);
  });

  it("returns mode: 'offline' when workspace is disconnected or missing", async () => {
    const client = new DesktopGitHubClient({
      getConnection: (wsId) =>
        wsId === "ws_off"
          ? {
              id: "ws_off",
              kind: "paired",
              baseUrl: "https://hq.owneverything.ai",
              status: "offline",
              memberRole: "owner",
            }
          : null,
      getClient: () => null,
    });

    const offlineStatus = await client.getStatus({
      workspaceConnectionId: "ws_off",
    });
    assert.equal(offlineStatus.available, false);
    assert.equal(offlineStatus.mode, "offline");
    assert.equal(offlineStatus.connected, false);

    const missingStatus = await client.getStatus({
      workspaceConnectionId: "ws_missing",
    });
    assert.equal(missingStatus.available, false);
    assert.equal(missingStatus.mode, "offline");
  });

  it("matches local checkouts, builds safe browser connect URL, selects repos, toggles sync, syncs thread PRs, and disconnects", async () => {
    const calls: Array<{
      action: string;
      input: unknown;
      idempotencyKey?: string | undefined;
    }> = [];

    let connected = false;
    let instVersion = 1;
    let enabledSet = new Set<string>(["1001"]);
    const localRepos = [
      makeLocalRepo(
        "wrep_oe",
        "OwnEverythingAI/owneverything",
        "/Users/dev/Code/owneverything",
      ),
      makeLocalRepo(
        "wrep_cloud",
        "OwnEverythingAI/owneverything-cloud",
        "/Users/dev/Code/owneverything-cloud",
        { externalRepoId: "1002", externalRepoFullName: null, normalizedRemoteUrl: null },
      ),
    ];

    const threadContext: ThreadGitContext = {
      workspaceConnectionId: "ws_1",
      repositoryId: "wrep_oe",
      externalRepoFullName: "owneverythingai/owneverything",
      headRef: "feat/m5b-github",
    };

    const client = new DesktopGitHubClient({
      getConnection: () => ({
        id: "ws_1",
        kind: "paired",
        baseUrl: "https://hq.owneverything.ai/",
        status: "connected",
        memberRole: "owner",
      }),
      getEnabledApps: () => ["projects", "github"],
      listLocalRepositories: async () => localRepos,
      getThreadGitContext: async () => threadContext,
      now: () => "2026-12-19T19:00:00.000Z",
      getClient: () => ({
        origin: "https://hq.owneverything.ai",
        callAction: async <T>(
          action: string,
          input: unknown,
          idempotencyKey?: string,
        ): Promise<T> => {
          calls.push({ action, input, idempotencyKey });
          if (action === "github.installation.list") {
            return (
              connected
                ? [
                    {
                      id: "inst_uuid_1",
                      githubInstallationId: "777001",
                      accountLogin: "OwnEverythingAI",
                      accountType: "Organization",
                      repositorySelection: "selected",
                      suspendedAt: null,
                      createdAt: "2026-12-19T00:00:00.000Z",
                      updatedAt: "2026-12-19T00:00:00.000Z",
                      version: instVersion,
                    },
                  ]
                : []
            ) as T;
          }
          if (action === "github.repository.list") {
            return (
              connected
                ? [
                    {
                      id: "gh_repo_1",
                      owner: "OwnEverythingAI",
                      name: "owneverything",
                      hookId: null,
                      enabled: enabledSet.has("1001"),
                      autoLink: true,
                      installationId: "inst_uuid_1",
                      externalId: "1001",
                      version: 1,
                    },
                    {
                      id: "gh_repo_2",
                      owner: "OwnEverythingAI",
                      name: "owneverything-cloud",
                      hookId: null,
                      enabled: enabledSet.has("1002"),
                      autoLink: true,
                      installationId: "inst_uuid_1",
                      externalId: "1002",
                      version: 1,
                    },
                    {
                      id: "gh_repo_3",
                      owner: "OwnEverythingAI",
                      name: "owneverything-infra",
                      hookId: null,
                      enabled: enabledSet.has("1003"),
                      autoLink: true,
                      installationId: "inst_uuid_1",
                      externalId: "1003",
                      version: 1,
                    },
                  ]
                : []
            ) as T;
          }
          if (action === "github.installation.selectRepositories") {
            const inp = input as { externalIds?: string[] };
            enabledSet = new Set(inp.externalIds ?? []);
            instVersion += 1;
            return { installation: {}, repositories: [] } as T;
          }
          if (action === "github.installation.syncPrs") {
            return {
              repositoryId: "gh_repo_1",
              headRef: "feat/m5b-github",
              syncedCount: 1,
              pullRequests: [
                {
                  number: 214,
                  title: "Add GitHub App desktop client",
                  state: "open",
                  draft: true,
                  headRef: "feat/m5b-github",
                  headSha: "a".repeat(40),
                  url: "https://github.com/OwnEverythingAI/owneverything/pull/214",
                  checksConclusion: "success",
                },
              ],
            } as T;
          }
          if (action === "github.installation.disconnect") {
            connected = false;
            return { id: "inst_uuid_1", version: instVersion + 1 } as T;
          }
          if (action === "github.installation.setSync") {
            const inp = input as { syncPrsEnabled?: boolean };
            return {
              id: "inst_uuid_1",
              syncPrsEnabled: inp.syncPrsEnabled ?? true,
            } as T;
          }
          throw new Error(`Unexpected action ${action}`);
        },
      }),
    });

    // 1. Disconnected status
    const disconnected = await client.getStatus({ workspaceConnectionId: "ws_1" });
    assert.equal(disconnected.available, true);
    assert.equal(disconnected.mode, "disconnected");
    assert.equal(disconnected.connected, false);
    assert.equal(disconnected.installation, null);

    // 2. connectStart builds safe URL and strips unsafe returnTo
    const connectSafe = await client.connectStart({
      workspaceConnectionId: "ws_1",
      returnTo: "//evil.example.com/phish",
    });
    assert.equal(
      connectSafe.connectUrl,
      "https://hq.owneverything.ai/api/github/app/start",
    );
    assert.equal(connectSafe.returnTo, "/github?view=repositories");

    const connectCustom = await client.connectStart({
      workspaceConnectionId: "ws_1",
      returnTo: "/github?view=pull_request",
    });
    assert.equal(
      connectCustom.connectUrl,
      "https://hq.owneverything.ai/api/github/app/start?returnTo=%2Fgithub%3Fview%3Dpull_request",
    );

    // 3. Connected status matches local checkouts cleanly
    connected = true;
    const status = await client.getStatus({ workspaceConnectionId: "ws_1" });
    assert.equal(status.available, true);
    assert.equal(status.mode, "connected");
    assert.equal(status.connected, true);
    assert.equal(status.syncEnabled, true);
    assert.equal(status.installation?.accountLogin, "OwnEverythingAI");
    assert.equal(status.repositories.length, 3);
    assert.equal(status.repositories[0]?.matchedLocalRepositoryId, "wrep_oe");
    assert.equal(
      status.repositories[0]?.matchedLocalCheckoutPath,
      "/Users/dev/Code/owneverything",
    );
    assert.equal(status.repositories[1]?.matchedLocalRepositoryId, "wrep_cloud");
    assert.equal(status.repositories[2]?.matchedLocalRepositoryId, null);
    assert.equal(
      status.repositories[2]?.cloneUrlHttps,
      "https://github.com/OwnEverythingAI/owneverything-infra.git",
    );
    // Ensure no secret/token fields appear anywhere in serialized output
    const serialized = JSON.stringify(status);
    assert.equal(/private_key|privateKey|accessToken|installationToken/i.test(serialized), false);

    // 4. selectRepos updates selection and refreshes
    const selected = await client.selectRepos({
      workspaceConnectionId: "ws_1",
      installationId: "inst_uuid_1",
      expectedVersion: 1,
      repositorySelection: "selected",
      externalIds: ["1001", "1003"],
    });
    assert.equal(selected.installation?.version, 2);
    assert.equal(selected.repositories[0]?.enabled, true);
    assert.equal(selected.repositories[1]?.enabled, false);
    assert.equal(selected.repositories[2]?.enabled, true);

    // 5. syncThreadPr resolves local wrep_oe -> gh_repo_1 and returns PR badge
    const prSync = await client.syncThreadPr({
      workspaceConnectionId: "ws_1",
      threadId: "th_1",
    });
    assert.equal(prSync.available, true);
    assert.equal(prSync.repositoryId, "gh_repo_1");
    assert.equal(prSync.headRef, "feat/m5b-github");
    assert.equal(prSync.syncedCount, 1);
    assert.equal(prSync.pullRequests[0]?.number, 214);
    assert.equal(prSync.pullRequests[0]?.checksConclusion, "success");

    // 6. Disabling sync suppresses server syncPrs calls
    const syncOff = await client.setSync({
      workspaceConnectionId: "ws_1",
      syncEnabled: false,
    });
    assert.equal(syncOff.syncEnabled, false);
    const callCountBefore = calls.length;
    const skippedSync = await client.syncThreadPr({
      workspaceConnectionId: "ws_1",
      threadId: "th_1",
    });
    assert.equal(skippedSync.syncedCount, 0);
    assert.deepEqual(skippedSync.pullRequests, []);
    assert.match(skippedSync.message ?? "", /turned off/i);
    assert.equal(
      calls.slice(callCountBefore).some((c) => c.action === "github.installation.syncPrs"),
      false,
    );

    // 7. Disconnect clears installation and returns disconnected state
    const afterDisconnect = await client.disconnect({
      workspaceConnectionId: "ws_1",
      installationId: "inst_uuid_1",
      expectedVersion: 2,
    });
    assert.equal(afterDisconnect.connected, false);
    assert.equal(afterDisconnect.mode, "disconnected");
    assert.equal(afterDisconnect.installation, null);
  });

  it("routes github.* NDJSON commands through sidecar/index.ts end-to-end", async () => {
    const appDataDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "oe-m5b-idx-")),
    );
    const activeSockets = new Set<Socket>();
    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as { action?: string };
          const reply = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          if (body.action === "workspace.member.whoami") {
            reply({
              memberId: "mem-m5b",
              role: "owner",
              organizationId: "org-m5b",
              tokenId: "tok-m5b",
            });
            return;
          }
          if (body.action === "github.installation.list") {
            reply([
              {
                id: "11111111-1111-4111-8111-111111111111",
                githubInstallationId: "99001",
                accountLogin: "AcmeOrg",
                accountType: "Organization",
                repositorySelection: "selected",
                suspendedAt: null,
                createdAt: "2026-12-19T00:00:00.000Z",
                updatedAt: "2026-12-19T00:00:00.000Z",
                version: 1,
              },
            ]);
            return;
          }
          if (body.action === "github.repository.list") {
            reply([
              {
                id: "22222222-2222-4222-8222-222222222222",
                owner: "AcmeOrg",
                name: "demo",
                hookId: null,
                enabled: true,
                autoLink: true,
                installationId: "11111111-1111-4111-8111-111111111111",
                externalId: "555",
                version: 1,
              },
            ]);
            return;
          }
          reply({});
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      activeSockets.add(s);
      s.on("close", () => activeSockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const indexPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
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
    const waitUntil = async (pred: () => boolean) => {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > 5000) {
          throw new Error("Timed out waiting for sidecar response");
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));
      const initRes = await sendRpc("init-1", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir,
        workspaces: [
          {
            id: "ws-m5b",
            name: "M5B WS",
            baseUrl,
            token: "oe_user_m5b",
          },
        ],
      });
      assert.equal(initRes["ok"], true);

      const statusRes = await sendRpc("gh-1", "github.status", {
        workspaceConnectionId: "ws-m5b",
      });
      assert.equal(statusRes["ok"], true);
      const statusPayload = statusRes["result"] as {
        connected: boolean;
        installation: { accountLogin: string | null } | null;
        repositories: Array<{ fullName: string }>;
      };
      assert.equal(statusPayload.connected, true);
      assert.equal(statusPayload.installation?.accountLogin, "AcmeOrg");
      assert.equal(statusPayload.repositories[0]?.fullName, "AcmeOrg/demo");

      const connectRes = await sendRpc("gh-2", "github.connectStart", {
        workspaceConnectionId: "ws-m5b",
      });
      assert.equal(connectRes["ok"], true);
      assert.equal(
        (connectRes["result"] as { connectUrl: string }).connectUrl,
        `${baseUrl}/api/github/app/start`,
      );

      const syncOffRes = await sendRpc("gh-3", "github.setSync", {
        workspaceConnectionId: "ws-m5b",
        syncEnabled: false,
      });
      assert.equal(syncOffRes["ok"], true);
      assert.equal(
        (syncOffRes["result"] as { syncEnabled: boolean }).syncEnabled,
        false,
      );

      await sendRpc("sd-1", "shutdown", {});
    } finally {
      child.kill("SIGKILL");
      for (const s of activeSockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(appDataDir, { recursive: true, force: true });
    }
  });

  it("Astra #13 & Re-audit #4/#5: enforces scmHost github.com matching, rejects workspace mismatch in syncThreadPr, validates outgoing payloads against @owneverything/contracts Zod schemas, merges discover, and sends delta selectRepos", async () => {
    const instId = "11111111-1111-4111-8111-111111111111";
    const repoId = "22222222-2222-4222-8222-222222222222";
    const calls: Array<{ action: string; input: unknown }> = [];
    const gitlabRepo = makeLocalRepo(
      "wrep_gl",
      "OwnEverythingAI/owneverything",
      "/Users/dev/Code/gl-oe",
      { scmHost: "gitlab.com", normalizedRemoteUrl: "gitlab.com/owneverythingai/owneverything" },
    );
    const githubRepo = makeLocalRepo(
      "wrep_gh",
      "OwnEverythingAI/owneverything",
      "/Users/dev/Code/gh-oe",
      { scmHost: "github.com" },
    );
    const localExtraRepo = makeLocalRepo(
      "wrep_extra",
      "OwnEverythingAI/extra-repo",
      "/Users/dev/Code/extra-repo",
      { scmHost: "github.com" },
    );
    let instSyncPrsEnabled = false;
    let instVersion = 1;
    const client = new DesktopGitHubClient({
      getConnection: () => ({
        id: "ws_1",
        kind: "paired",
        baseUrl: "https://hq.owneverything.ai",
        status: "connected",
        memberRole: "owner",
      }),
      listLocalRepositories: async () => [gitlabRepo, githubRepo, localExtraRepo],
      getThreadGitContext: async (threadId, workspaceConnectionId) => {
        if (threadId === "th_wrong_ws" && workspaceConnectionId === "ws_1") {
          throw new WorkspaceActionError(
            403,
            "Thread does not belong to workspace",
            "PRINCIPAL_MISMATCH",
          );
        }
        return {
          workspaceConnectionId: "ws_1",
          repositoryId: "wrep_gl",
          externalRepoFullName: "owneverythingai/owneverything",
          headRef: "feat/x",
          scmHost: "gitlab.com",
        };
      },
      getClient: () => ({
        origin: "https://hq.owneverything.ai",
        callAction: async <T>(action: string, input: unknown): Promise<T> => {
          calls.push({ action, input });
          if (action === "github.installation.list") {
            return [
              {
                id: instId,
                githubInstallationId: "123",
                accountLogin: "OwnEverythingAI",
                accountType: "Organization",
                repositorySelection: "selected",
                syncPrsEnabled: instSyncPrsEnabled,
                suspendedAt: null,
                createdAt: "2026-12-19T00:00:00.000Z",
                updatedAt: "2026-12-19T00:00:00.000Z",
                version: instVersion,
              },
            ] as T;
          }
          if (action === "github.installation.setSync") {
            const parsed = SetGitHubInstallationSync.parse(input);
            instSyncPrsEnabled = parsed.syncPrsEnabled;
            instVersion += 1;
            return { id: instId, syncPrsEnabled: instSyncPrsEnabled, version: instVersion } as T;
          }
          if (action === "github.repository.list") {
            return [
              {
                id: repoId,
                owner: "OwnEverythingAI",
                name: "owneverything",
                hookId: null,
                enabled: true,
                autoLink: true,
                installationId: instId,
                externalId: "99",
                version: 1,
              },
            ] as T;
          }
          if (action === "github.installation.discover") {
            DiscoverGitHubInstallationRepositories.parse(input);
            return {
              installationId: instId,
              repositories: [
                {
                  externalId: "99",
                  owner: "OwnEverythingAI",
                  name: "owneverything",
                  fullName: "OwnEverythingAI/owneverything",
                  defaultBranch: "main",
                  isPrivate: true,
                  cloneUrlHttps: "https://github.com/OwnEverythingAI/owneverything.git",
                },
                {
                  externalId: "100",
                  owner: "OwnEverythingAI",
                  name: "extra-repo",
                  fullName: "OwnEverythingAI/extra-repo",
                  defaultBranch: "main",
                  isPrivate: false,
                  cloneUrlHttps: "https://github.com/OwnEverythingAI/extra-repo.git",
                },
              ],
              nextCursor: "2",
              totalCount: 2,
            } as T;
          }
          if (action === "github.installation.selectRepositories") {
            SelectGitHubInstallationRepositories.parse(input);
            instVersion += 1;
            return { installation: { id: instId, version: instVersion }, repositories: [] } as T;
          }
          if (action === "github.installation.syncPrs") {
            SyncGitHubPullRequests.parse(input);
            return { repositoryId: repoId, headRef: "feat/x", pullRequests: [], syncedCount: 0 } as T;
          }
          if (action === "github.installation.disconnect") {
            DisconnectGitHubInstallation.parse(input);
            return { id: instId, version: instVersion + 1 } as T;
          }
          return {} as T;
        },
      }),
    });

    const status = await client.getStatus({ workspaceConnectionId: "ws_1" });
    assert.equal(status.syncEnabled, false);
    assert.equal(status.repositories[0]?.matchedLocalRepositoryId, "wrep_gh");

    await assert.rejects(
      () => client.syncThreadPr({ workspaceConnectionId: "ws_1", threadId: "th_wrong_ws" }),
      (err: unknown) => err instanceof WorkspaceActionError && err.code === "PRINCIPAL_MISMATCH",
    );

    const afterSync = await client.setSync({ workspaceConnectionId: "ws_1", syncEnabled: true });
    assert.equal(afterSync.syncEnabled, true);
    const setSyncCall = calls.find((c) => c.action === "github.installation.setSync");
    assert.ok(setSyncCall);
    assert.equal((setSyncCall.input as Record<string, unknown>)["syncPrsEnabled"], true);

    const glPr = await client.syncThreadPr({ workspaceConnectionId: "ws_1", threadId: "th_gl" });
    assert.equal(glPr.syncedCount, 0);
    assert.match(glPr.message ?? "", /github\.com/i);

    const disc = await client.discover({
      workspaceConnectionId: "ws_1",
      cursor: "1",
      limit: 50,
    });
    assert.equal(disc.available, true);
    assert.equal(disc.nextCursor, "2");
    assert.equal(disc.totalCount, 2);
    assert.equal(disc.discoveredRepositories?.length, 2);
    const extraItem = disc.repositories.find((r) => r.externalId === "100");
    assert.equal(extraItem?.enabled, false);
    assert.equal(extraItem?.matchedLocalRepositoryId, "wrep_extra");

    await client.selectRepos({
      workspaceConnectionId: "ws_1",
      addRepositoryIds: ["100"],
    });
    const selectCall = calls.find(
      (c) => c.action === "github.installation.selectRepositories",
    );
    assert.ok(selectCall);
    assert.deepEqual(
      (selectCall.input as Record<string, unknown>)["addRepositoryIds"],
      ["100"],
    );
    assert.equal(
      (selectCall.input as Record<string, unknown>)["externalIds"],
      undefined,
    );

    await client.disconnect({
      workspaceConnectionId: "ws_1",
      installationId: instId,
      expectedVersion: instVersion,
    });
  });

  it("Astra P2: scopes getStatus and discover repositories strictly to activeInstallation.id in multi-installation workspaces", async () => {
    const instActive = "11111111-1111-4111-8111-111111111111";
    const instOther = "99999999-9999-4999-8999-999999999999";
    const client = new DesktopGitHubClient({
      getConnection: () => ({
        id: "ws_multi",
        kind: "paired",
        baseUrl: "https://hq.owneverything.ai",
        status: "connected",
        memberRole: "owner",
      }),
      getClient: () => ({
        origin: "https://hq.owneverything.ai",
        callAction: async <T>(action: string): Promise<T> => {
          if (action === "github.installation.list") {
            return [
              {
                id: instOther,
                githubInstallationId: "200",
                accountLogin: "SuspendedOrg",
                accountType: "Organization",
                repositorySelection: "selected",
                syncPrsEnabled: true,
                suspendedAt: "2026-12-19T00:00:00.000Z",
                createdAt: "2026-12-19T00:00:00.000Z",
                updatedAt: "2026-12-19T00:00:00.000Z",
                version: 1,
              },
              {
                id: instActive,
                githubInstallationId: "100",
                accountLogin: "ActiveOrg",
                accountType: "Organization",
                repositorySelection: "selected",
                syncPrsEnabled: true,
                suspendedAt: null,
                createdAt: "2026-12-19T00:00:00.000Z",
                updatedAt: "2026-12-19T00:00:00.000Z",
                version: 1,
              },
            ] as T;
          }
          if (action === "github.repository.list") {
            return [
              {
                id: "33333333-3333-4333-8333-333333333333",
                owner: "ActiveOrg",
                name: "app-one",
                hookId: null,
                enabled: true,
                autoLink: true,
                installationId: instActive,
                externalId: "11",
                version: 1,
              },
              {
                id: "44444444-4444-4444-8444-444444444444",
                owner: "SuspendedOrg",
                name: "foreign-repo",
                hookId: null,
                enabled: true,
                autoLink: true,
                installationId: instOther,
                externalId: "22",
                version: 1,
              },
            ] as T;
          }
          if (action === "github.installation.discover") {
            return {
              installationId: instActive,
              repositories: [
                {
                  externalId: "12",
                  owner: "ActiveOrg",
                  name: "app-two",
                  fullName: "ActiveOrg/app-two",
                  defaultBranch: "main",
                  isPrivate: false,
                  cloneUrlHttps: "https://github.com/ActiveOrg/app-two.git",
                },
              ],
              nextCursor: null,
              totalCount: 1,
            } as T;
          }
          return {} as T;
        },
      }),
    });

    const st = await client.getStatus({ workspaceConnectionId: "ws_multi" });
    assert.equal(st.installation?.id, instActive);
    assert.deepEqual(
      st.repositories.map((r) => r.fullName),
      ["ActiveOrg/app-one"],
    );

    const disc = await client.discover({ workspaceConnectionId: "ws_multi" });
    assert.deepEqual(
      disc.repositories.map((r) => r.fullName),
      ["ActiveOrg/app-one", "ActiveOrg/app-two"],
    );
  });

  it("Astra P2: discover fails closed with CONFLICT when active installation changes mid-flight", async () => {
    const instFirst = "11111111-1111-4111-8111-111111111111";
    const instSecond = "22222222-2222-4222-8222-222222222222";
    let listCallCount = 0;

    const client = new DesktopGitHubClient({
      getConnection: () => ({
        id: "ws_race",
        kind: "paired",
        baseUrl: "https://hq.owneverything.ai",
        status: "connected",
        memberRole: "owner",
      }),
      getClient: () => ({
        origin: "https://hq.owneverything.ai",
        callAction: async <T>(action: string): Promise<T> => {
          if (action === "github.installation.list") {
            listCallCount += 1;
            const currentId = listCallCount <= 1 ? instFirst : instSecond;
            return [
              {
                id: currentId,
                githubInstallationId: "100",
                accountLogin: listCallCount <= 1 ? "FirstOrg" : "SecondOrg",
                accountType: "Organization",
                repositorySelection: "selected",
                syncPrsEnabled: true,
                suspendedAt: null,
                createdAt: "2026-12-19T00:00:00.000Z",
                updatedAt: "2026-12-19T00:00:00.000Z",
                version: 1,
              },
            ] as T;
          }
          if (action === "github.repository.list") {
            return [] as T;
          }
          if (action === "github.installation.discover") {
            return {
              installationId: instFirst,
              repositories: [],
              nextCursor: null,
              totalCount: 0,
            } as T;
          }
          return {} as T;
        },
      }),
    });

    await assert.rejects(
      () => client.discover({ workspaceConnectionId: "ws_race" }),
      (err: unknown) => err instanceof SidecarRpcError && err.code === "CONFLICT",
    );
  });

  it("Astra P2 edge case: discover fails closed if post-discover github.installation.list revalidation rejects", async () => {
    const instId = "11111111-1111-4111-8111-111111111111";
    let listCalls = 0;
    const client = new DesktopGitHubClient({
      getConnection: () => ({
        id: "ws_post_err",
        kind: "paired",
        baseUrl: "https://hq.owneverything.ai",
        status: "connected",
        memberRole: "owner",
      }),
      getClient: () => ({
        origin: "https://hq.owneverything.ai",
        callAction: async <T>(action: string): Promise<T> => {
          if (action === "github.installation.list") {
            listCalls += 1;
            if (listCalls >= 2) {
              throw new Error("Upstream revalidation network failure");
            }
            return [
              {
                id: instId,
                githubInstallationId: "100",
                accountLogin: "Org",
                accountType: "Organization",
                repositorySelection: "selected",
                syncPrsEnabled: true,
                suspendedAt: null,
                createdAt: "2026-12-19T00:00:00.000Z",
                updatedAt: "2026-12-19T00:00:00.000Z",
                version: 1,
              },
            ] as T;
          }
          if (action === "github.repository.list") {
            return [] as T;
          }
          if (action === "github.installation.discover") {
            return {
              installationId: instId,
              repositories: [],
              nextCursor: null,
              totalCount: 0,
            } as T;
          }
          return {} as T;
        },
      }),
    });

    await assert.rejects(
      () => client.discover({ workspaceConnectionId: "ws_post_err" }),
      /Upstream revalidation network failure/,
    );
  });

  it("ADR 0101: separates local rootId/repositoryId from external githubRepositoryId without false PRINCIPAL_MISMATCH", async () => {
    const instId = "11111111-1111-4111-8111-111111111111";
    const externalRepoId = "22222222-2222-4222-8222-222222222222";
    const observedCtxCalls: Array<{
      threadId: string;
      wsId: string;
      options: unknown;
    }> = [];

    const client = new DesktopGitHubClient({
      getConnection: () => ({
        id: "ws_1",
        kind: "paired",
        baseUrl: "https://hq.owneverything.ai",
        status: "connected",
        memberRole: "owner",
      }),
      listLocalRepositories: async () => [
        {
          repository: {
            id: "wrep_local_a",
            workspaceConnectionId: "ws_1",
            kind: "git",
            name: "repo-a",
            shortTag: "repo-a",
            normalizedRemoteUrl: "github.com/acme/repo-a",
            scmHost: "github.com",
            externalRepoId: "9001",
            externalRepoFullName: "acme/repo-a",
            archivedAt: null,
            createdAt: "2026-12-23T00:00:00.000Z",
            updatedAt: "2026-12-23T00:00:00.000Z",
          },
          checkouts: [],
          activeCheckout: null,
        },
      ],
      getThreadGitContext: (threadId, wsId, options) => {
        observedCtxCalls.push({ threadId, wsId, options });
        return {
          workspaceConnectionId: wsId,
          rootId: "root_a",
          repositoryId: "wrep_local_a",
          scmHost: "github.com",
          externalRepoFullName: "acme/repo-a",
          headRef: "feat/multi-repo",
        };
      },
      getClient: () => ({
        origin: "https://hq.owneverything.ai",
        callAction: async <T>(action: string): Promise<T> => {
          if (action === "github.installation.list") {
            return [
              {
                id: instId,
                githubInstallationId: "100",
                accountLogin: "acme",
                accountType: "Organization",
                repositorySelection: "selected",
                syncPrsEnabled: true,
                suspendedAt: null,
                createdAt: "2026-12-23T00:00:00.000Z",
                updatedAt: "2026-12-23T00:00:00.000Z",
                version: 1,
              },
            ] as T;
          }
          if (action === "github.repository.list") {
            return [
              {
                id: externalRepoId,
                owner: "acme",
                name: "repo-a",
                hookId: null,
                enabled: true,
                autoLink: true,
                installationId: instId,
                externalId: "9001",
                version: 1,
              },
            ] as T;
          }
          if (action === "github.installation.syncPrs") {
            return {
              repositoryId: externalRepoId,
              headRef: "feat/multi-repo",
              syncedCount: 1,
              pullRequests: [
                {
                  number: 42,
                  title: "Add multi-repo support",
                  state: "open",
                  draft: false,
                  headRef: "feat/multi-repo",
                  headSha: "abcdef1234567",
                  url: "https://github.com/acme/repo-a/pull/42",
                  checksConclusion: "success",
                },
              ],
            } as T;
          }
          return {} as T;
        },
      }),
    });

    // Separate local rootId/repositoryId + external githubRepositoryId succeeds cleanly
    const res = await client.syncThreadPr({
      workspaceConnectionId: "ws_1",
      threadId: "th_multi",
      environmentRevisionId: "rev_2",
      rootId: "root_a",
      repositoryId: "wrep_local_a",
      githubRepositoryId: externalRepoId,
      headRef: "feat/multi-repo",
    });
    assert.equal(res.syncedCount, 1);
    assert.equal(res.pullRequests[0]?.number, 42);
    assert.deepEqual(observedCtxCalls[0]?.options, {
      environmentRevisionId: "rev_2",
      rootId: "root_a",
      repositoryId: "wrep_local_a",
    });

    // Legacy caller passing externalRepoId as repositoryId also succeeds without false PRINCIPAL_MISMATCH
    const legacyRes = await client.syncThreadPr({
      workspaceConnectionId: "ws_1",
      threadId: "th_multi",
      repositoryId: externalRepoId,
      headRef: "feat/multi-repo",
    });
    assert.equal(legacyRes.syncedCount, 1);

    // Truly mismatched unrelated repositoryId still throws PRINCIPAL_MISMATCH
    await assert.rejects(
      () =>
        client.syncThreadPr({
          workspaceConnectionId: "ws_1",
          threadId: "th_multi",
          repositoryId: "wrep_unrelated_other",
        }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === "PRINCIPAL_MISMATCH",
    );

    // Reversed GitHub repository ordering never picks an unrelated earlier repo,
    // and conflicting explicit githubRepositoryId is rejected.
    const ghRepoAId = "00000000-0000-4000-8000-000000000101";
    const ghRepoBId = "00000000-0000-4000-8000-000000000102";
    const syncedTargets: string[] = [];
    const buildOrderedClient = (reversed: boolean) => {
      const repos = [
        {
          id: ghRepoAId,
          fullName: "acme/repo-a",
          owner: "acme",
          name: "repo-a",
          defaultBranch: "main",
          private: true,
          hookId: null,
          enabled: true,
          autoLink: true,
          installationId: instId,
          externalId: "9001",
          version: 1,
        },
        {
          id: ghRepoBId,
          fullName: "acme/repo-b",
          owner: "acme",
          name: "repo-b",
          defaultBranch: "main",
          private: true,
          hookId: null,
          enabled: true,
          autoLink: true,
          installationId: instId,
          externalId: "9002",
          version: 1,
        },
      ];
      return new DesktopGitHubClient({
        getConnection: () => ({
          id: "ws_1",
          kind: "paired",
          baseUrl: "https://hq.owneverything.ai",
          status: "connected",
          memberRole: "owner",
        }),
        getEnabledApps: () => ["github"],
        listLocalRepositories: async () => [
          makeLocalRepo("wrep_local_a", "acme/repo-a", "/tmp/ws/repo-a"),
          makeLocalRepo("wrep_local_b", "acme/repo-b", "/tmp/ws/repo-b"),
        ],
        getThreadGitContext: async () => ({
          workspaceConnectionId: "ws_1",
          rootId: "root_a",
          repositoryId: "wrep_local_a",
          scmHost: "github.com",
          externalRepoFullName: "acme/repo-a",
          headRef: "feat/branch-a",
        }),
        getClient: () => ({
          origin: "https://hq.owneverything.ai",
          callAction: async <T>(action: string, input: unknown): Promise<T> => {
            if (action === "github.installation.list") {
              return [
                {
                  id: instId,
                  githubInstallationId: "900",
                  accountLogin: "acme",
                  accountType: "Organization",
                  repositorySelection: "selected",
                  syncPrsEnabled: true,
                  suspendedAt: null,
                  createdAt: "2026-12-23T00:00:00.000Z",
                  updatedAt: "2026-12-23T00:00:00.000Z",
                  version: 1,
                },
              ] as T;
            }
            if (action === "github.repository.list") {
              return (reversed ? [...repos].reverse() : repos) as T;
            }
            if (action === "github.installation.syncPrs") {
              const rec = input as { repositoryId: string };
              syncedTargets.push(rec.repositoryId);
              return {
                repositoryId: rec.repositoryId,
                headRef: "feat/branch-a",
                syncedCount: 1,
                pullRequests: [],
              } as T;
            }
            return {} as T;
          },
        }),
      });
    };

    const clientForward = buildOrderedClient(false);
    const clientReversed = buildOrderedClient(true);
    await clientForward.syncThreadPr({
      workspaceConnectionId: "ws_1",
      threadId: "th_order",
      rootId: "root_a",
      repositoryId: "wrep_local_a",
      headRef: "feat/branch-a",
    });
    await clientReversed.syncThreadPr({
      workspaceConnectionId: "ws_1",
      threadId: "th_order",
      rootId: "root_a",
      repositoryId: "wrep_local_a",
      headRef: "feat/branch-a",
    });
    assert.deepEqual(syncedTargets, [ghRepoAId, ghRepoAId]);

    // Conflicting explicit githubRepositoryId pointing to repo B is rejected
    const conflictRes = await clientReversed.syncThreadPr({
      workspaceConnectionId: "ws_1",
      threadId: "th_order",
      rootId: "root_a",
      repositoryId: "wrep_local_a",
      githubRepositoryId: ghRepoBId,
      headRef: "feat/branch-a",
    });
    assert.equal(conflictRes.syncedCount, 0);
    assert.match(conflictRes.message ?? "", /does not match/i);
    assert.deepEqual(syncedTargets, [ghRepoAId, ghRepoAId]);
  });
});
