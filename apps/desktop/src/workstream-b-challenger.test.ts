import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ScheduledJob } from "@owneverything/contracts";
import { AutomationsView } from "./components/AutomationsView.tsx";
import type { ThreadRpcOptions } from "./ipc.ts";
import {
  createCockpitStore,
  deriveAutomationCommandSpecs,
  type CockpitTransport,
} from "./store/cockpitStore.ts";
import type {
  DeviceExecutionGrant,
  LocalModeStatus,
  WorkspaceEnvironment,
  WorkspaceRepositoryWithCheckout,
  WorkspaceSummary,
} from "./types.ts";

function makeMockTransport(
  onRpc: (
    method: string,
    params: Record<string, unknown>,
    onEvent?: (ev: unknown) => void,
    options?: ThreadRpcOptions,
  ) => Promise<unknown>,
): CockpitTransport {
  const localStatus: LocalModeStatus = {
    mode: "paired",
    initialized: false,
    pgRunning: false,
    pgPort: null,
    localOrigin: null,
    mcpUrl: null,
    nodeRunning: false,
    hasLocalKeys: false,
    dataDir: "/tmp/oe-wb-test",
  };
  return {
    isTauri: () => true,
    threadRpc: (method, params = {}, onEvent, options) =>
      onRpc(
        method,
        params,
        onEvent as ((ev: unknown) => void) | undefined,
        options,
      ) as Promise<never>,
    listWorkspaces: async (): Promise<WorkspaceSummary[]> => [],
    pairWorkspace: async (input) => ({
      id: "ws_1",
      name: input.name,
      baseUrl: input.baseUrl,
      hasToken: true,
      connected: true,
      lastSyncAt: null,
      lastError: null,
    }),
    unpairWorkspace: async () => {},
    openWorkspaceWindow: async () => {},
    openLocalWorkspaceWindow: async () => {},
    openExternalUrl: async () => {},
    listGrantedFolders: async () => [],
    addGrantedFolder: async (p) => [p],
    removeGrantedFolder: async () => [],
    probeClis: async () => [],
    setProviderOverrides: async (o) => o,
    listApprovals: async () => [],
    resolveApproval: async () => ({}),
    listAutomations: async () => [],
    listRuns: async () => [],
    getLocalModeStatus: async () => localStatus,
    startLocalMode: async () => localStatus,
    stopLocalMode: async () => localStatus,
    pickDirectory: async () => null,
    getNotificationPrefs: async () => ({
      prefs: {
        enabled: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
        notifyWhenFocused: false,
      },
      keepRunningInTray: true,
    }),
    setNotificationPrefs: async (prefs, keepRunningInTray = true) => ({
      prefs,
      keepRunningInTray,
    }),
    setAttentionBadge: async () => {},
    listByokCredentials: async () => [],
    setByokCredential: async (providerId, apiKey) => ({
      providerId,
      configured: true,
      keyHint: `...${apiKey.slice(-4)}`,
    }),
    deleteByokCredential: async () => {},
  };
}

describe("Workstream B Challenger Regressions (UI & Store)", () => {
  it("AutomationsView does not show Authorized on this Mac for a multi-step pipeline when only 1 of 2 step grants is active", () => {
    const repoOe: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_oe",
        workspaceConnectionId: "ws_1",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      activeCheckout: {
        id: "chk_oe",
        repositoryId: "repo_oe",
        workspaceConnectionId: "ws_1",
        memberId: "mem_1",
        canonicalPath: "/repos/owneverything",
        grantRef: "/repos",
        isPrimaryCheckout: true,
        validationState: "valid",
        detectedRemoteUrl: null,
        currentBranch: "main",
        headSha: null,
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      checkouts: [],
    };
    const envRepo: WorkspaceEnvironment = {
      id: "repo:repo_oe",
      workspaceConnectionId: "ws_1",
      memberId: "mem_1",
      source: "repo",
      name: "owneverything",
      description: "Git worktree",
      runtimeKind: "git-worktree",
      primaryRepositoryId: "repo_oe",
      referenceRepositoryIds: [],
      defaultLocalApprovalMode: "standard",
      maxLocalApprovalMode: "full-access",
      workspaceAuthorityOverride: null,
      archivedAt: null,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    const pipelineSched: ScheduledJob = {
      id: "sched_partial",
      name: "Two-Step Pipeline",
      enabled: true,
      pausedAt: null,
      pausedReason: null,
      scheduleKind: "cron",
      cronExpression: "0 9 * * *",
      timeZone: "UTC",
      runAt: null,
      mode: "script",
      executionTarget: "paired_desktop",
      ownerUserId: "u1",
      agentId: null,
      threadMode: "fresh",
      threadKey: null,
      prompt: "",
      scriptConfig: {
        workingDir: "/repos/owneverything",
        timeoutMs: 60_000,
        steps: [
          { title: "Step 1 CLI", kind: "cli", spec: { preset: "claude" } },
          {
            title: "Step 2 Script",
            kind: "script",
            spec: { scriptPath: "/repos/owneverything/verify.mjs" },
          },
        ],
      },
      nextRunAt: "Tomorrow 09:00",
      lastRunAt: null,
      lastOutcome: null,
      responsibleMemberId: "u1",
      version: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    // Only the CLI step grant exists; the script step grant is missing!
    const partialGrant: DeviceExecutionGrant = {
      id: "dg_partial_cli",
      workspaceId: "ws_1",
      memberId: "mem_1",
      scheduleId: "sched_partial",
      commandIdentity: "claude",
      workingDir: "/repos/owneverything",
      configVersion: "1",
      environmentId: "repo:repo_oe",
      status: "active",
      grantedAt: "2026-12-20T00:00:00.000Z",
      invalidatedAt: null,
    };

    const html = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar",
        subNavIndex: 0,
        automations: [
          {
            workspaceId: "ws_1",
            workspaceName: "Northstar",
            schedule: pipelineSched,
            threadId: null,
          },
        ],
        runs: [],
        operationsByKey: {},
        workspaceEnvironments: [envRepo],
        workspaceRepositories: [repoOe],
        deviceGrants: [partialGrant],
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );

    assert.doesNotMatch(
      html,
      /Authorized on this Mac/,
      "Pipeline missing a grant for step 2 must not report Authorized on this Mac",
    );
    assert.match(html, /Needs one-time authorization/);
  });

  it("authorizeAutomationEnvironment preserves step-level workingDir for relative scriptPath in pipeline steps", async () => {
    const grantCalls: Array<Record<string, unknown>> = [];
    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        if (method === "deviceGrant.grant") {
          grantCalls.push(params);
          return {
            grant: {
              id: `dg_${grantCalls.length}`,
              workspaceId: String(params["workspaceId"]),
              memberId: String(params["memberId"]),
              scheduleId: String(params["scheduleId"]),
              commandIdentity: String(params["commandIdentity"]),
              workingDir: String(params["workingDir"]),
              environmentId: params["environmentId"] ?? null,
              configVersion: String(params["configVersion"]),
              status: "active",
              grantedAt: "2026-12-22T00:00:00.000Z",
              invalidatedAt: null,
            },
          };
        }
        if (method === "deviceGrant.list") return { grants: [] };
        if (method === "env.list") return { environments: [] };
        return {};
      }),
    );

    try {
      const pipelineSchedule: ScheduledJob = {
        id: "sched_step_wd",
        name: "Step WorkingDir Pipeline",
        enabled: true,
        pausedAt: null,
        pausedReason: null,
        scheduleKind: "cron",
        cronExpression: "0 * * * *",
        timeZone: "UTC",
        runAt: null,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: "u1",
        agentId: null,
        threadMode: "fresh",
        threadKey: null,
        prompt: "",
        scriptConfig: {
          timeoutMs: 60_000,
          steps: [
            {
              title: "Subpackage Script",
              kind: "script",
              spec: {
                scriptPath: "scripts/build.mjs",
                workingDir: "/repos/owneverything/packages/subpkg",
              },
            },
          ],
        },
        nextRunAt: null,
        lastRunAt: null,
        lastOutcome: null,
        responsibleMemberId: "u1",
        version: 2,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      };

      const specs = deriveAutomationCommandSpecs(pipelineSchedule, {});
      assert.equal(specs.length, 1);

      await store.authorizeAutomationEnvironment({
        workspaceId: "ws_1",
        memberId: "mem_1",
        schedule: pipelineSchedule,
        environmentId: "repo:repo_oe",
      });

      assert.equal(grantCalls.length, 1);
      assert.equal(
        grantCalls[0]?.["workingDir"],
        "/repos/owneverything/packages/subpkg",
        "Step-specific workingDir must be passed to deviceGrant.grant so relative scriptPath resolves accurately",
      );
    } finally {
      store._disposeTimers();
    }
  });
});
