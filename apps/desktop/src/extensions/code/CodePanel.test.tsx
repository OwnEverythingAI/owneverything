import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { hasCodePanelCapability, type ThreadSummary } from "../../types.ts";
import {
  CodePanel,
  buildChangeSetKey,
  mergeGitFiles,
  type CodePanelChangeSet,
} from "./CodePanel.tsx";

function makeThread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "th_code_1",
    title: "Refactor auth",
    workspaceConnectionId: "ws_1",
    archivedAt: null,
    pinned: false,
    section: "default",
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
    scheduleId: null,
    scheduleRunId: null,
    agentRunId: null,
    threadKey: null,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "idle",
    activeTurnId: null,
    providerId: "codex",
    model: null,
    lastSeq: 1,
    lastReadSeq: 1,
    unreadCount: 0,
    pendingInteractionCount: 0,
    queuedInputCount: 0,
    ...overrides,
  };
}

describe("CodePanel & ADR 0092 / ADR 0101 capability gate", () => {
  it("stays strictly hidden/unmounted on workspace-only, 0-primary, and non-git granted-folder threads, while mounting read-only on git-backed folder-read and read-write on folder-write", () => {
    const hiddenCases: ThreadSummary[] = [
      makeThread({
        executionPolicy: {
          ...makeThread().executionPolicy,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
      }),
      makeThread({
        executionPolicy: {
          ...makeThread().executionPolicy,
          capabilityProfile: "folder-read",
        },
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "", zeroPrimary: true, isGitRepo: false },
      }),
      makeThread({
        executionPolicy: {
          ...makeThread().executionPolicy,
          capabilityProfile: "code-execution",
        },
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/plain-folder", isGitRepo: false },
      }),
    ];

    for (const t of hiddenCases) {
      assert.equal(hasCodePanelCapability(t), false);
      const html = renderToStaticMarkup(<CodePanel thread={t} />);
      assert.equal(html, "");
    }

    // ADR 0101 §5: Git-backed direct checkouts mount CodePanel in folder-read (read-only) and folder-write
    const folderReadGit = makeThread({
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "folder-read",
      },
      environmentKind: "granted-folder",
      environmentConfig: { cwd: "/repo", isGitRepo: true },
    });
    assert.equal(hasCodePanelCapability(folderReadGit), true);
    const readOnlyHtml = renderToStaticMarkup(
      <CodePanel
        thread={folderReadGit}
        gitStatus={{
          isGitRepo: true,
          repoRoot: "/repo",
          worktreePath: null,
          branch: "main",
          headSha: "1234567abcdef",
          isDetached: false,
          isWorktree: false,
          files: [
            {
              path: "src/app.ts",
              indexStatus: " ",
              worktreeStatus: "M",
              staged: false,
              unstaged: true,
              untracked: false,
              additions: 1,
              deletions: 0,
            },
          ],
          truncated: false,
        }}
        onStageFile={async () => {}}
        onRevertFile={async () => {}}
      />,
    );
    assert.match(readOnlyHtml, /src\/app\.ts/);
    assert.doesNotMatch(readOnlyHtml, />Stage</);
    assert.doesNotMatch(readOnlyHtml, />Revert/);

    const folderWriteGit = makeThread({
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "folder-write",
      },
      environmentKind: "granted-folder",
      environmentConfig: { cwd: "/repo", isGitRepo: true },
    });
    assert.equal(hasCodePanelCapability(folderWriteGit), true);

    // Parent folder with nested Git roots also exposes Changes under Standard (folder-read)
    const parentFolderWithNested = makeThread({
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "folder-read",
      },
      environmentKind: "granted-folder",
      environmentConfig: { cwd: "/workspace", isGitRepo: false },
      environmentRoots: [
        {
          id: "root-parent",
          revisionId: "rev-1",
          threadId: "th_code_1",
          repositoryId: "repo-parent",
          checkoutId: "chk-parent",
          role: "primary",
          access: "ro",
          resolvedRootPath: "/workspace",
          repoRootPath: null,
          worktreePath: null,
          worktreeBranch: null,
          baseRef: null,
          managedWorktree: false,
          worktreeRemovedAt: null,
        },
        {
          id: "root-nested-a",
          revisionId: "rev-1",
          threadId: "th_code_1",
          repositoryId: "repo-a",
          checkoutId: "chk-a",
          role: "nested",
          access: "ro",
          resolvedRootPath: "/workspace/repo-a",
          repoRootPath: "/workspace/repo-a",
          worktreePath: null,
          worktreeBranch: null,
          baseRef: null,
          managedWorktree: false,
          worktreeRemovedAt: null,
          parentRootRepositoryId: "repo-parent",
        },
      ],
    });
    assert.equal(hasCodePanelCapability(parentFolderWithNested), true);
  });

  it("mounts on code-execution git-worktree and git-backed granted-folder threads with diff hunks, binary notice, and worktree/stage/revert controls", () => {
    const gitRepoThread = makeThread({
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
      environmentKind: "granted-folder",
      environmentConfig: { cwd: "/repo", isGitRepo: true, branch: "main" },
    });
    assert.equal(hasCodePanelCapability(gitRepoThread), true);

    const worktreeThread = makeThread({
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
      environmentKind: "git-worktree",
      environmentConfig: { cwd: "/wt/th_code_1", branch: "oe/th_code_1" },
    });
    assert.equal(hasCodePanelCapability(worktreeThread), true);

    const html = renderToStaticMarkup(
      <CodePanel
        thread={worktreeThread}
        gitStatus={{
          isGitRepo: true,
          repoRoot: "/repo",
          worktreePath: "/wt/th_code_1",
          branch: "oe/th_code_1",
          headSha: "1234567abcdef",
          isDetached: false,
          isWorktree: true,
          truncated: false,
          files: [
            {
              path: "src/app.ts",
              indexStatus: " ",
              worktreeStatus: "M",
              staged: false,
              unstaged: true,
              untracked: false,
              additions: 1,
              deletions: 1,
            },
            {
              path: "assets/logo.png",
              indexStatus: "A",
              worktreeStatus: " ",
              staged: true,
              unstaged: false,
              untracked: false,
              additions: 0,
              deletions: 0,
            },
          ],
        }}
        gitDiff={{
          branch: "oe/th_code_1",
          worktreePath: "/wt/th_code_1",
          truncated: false,
          totalBytes: 120,
          files: [
            {
              path: "src/app.ts",
              additions: 1,
              deletions: 1,
              hunks: [
                {
                  header: "@@ -1,1 +1,1 @@",
                  oldStart: 1,
                  oldLines: 1,
                  newStart: 1,
                  newLines: 1,
                  lines: [
                    {
                      kind: "del",
                      content: "oldLine()",
                      oldLine: 1,
                      newLine: null,
                    },
                    {
                      kind: "add",
                      content: "newLine()",
                      oldLine: null,
                      newLine: 1,
                    },
                  ],
                },
              ],
            },
            {
              path: "assets/logo.png",
              additions: 0,
              deletions: 0,
              binary: true,
              hunks: [],
            },
          ],
        }}
        onRefresh={() => {}}
        onStageFile={async () => {}}
        onUnstageFile={async () => {}}
        onRevertFile={async () => {}}
        onInspectWorktree={async () => ({
          owned: true,
          exists: true,
          repoRoot: "/repo",
          worktreePath: "/wt/th_code_1",
          branchName: "oe/th_code_1",
          dirtyCount: 1,
          untrackedCount: 0,
          unmergedCommitCount: 0,
          safeToRemove: false,
          warnings: ["Worktree has uncommitted changes"],
        })}
        onRemoveWorktree={async () => {}}
      />,
    );

    assert.match(html, /data-extension="code-panel"/);
    assert.match(html, /oe\/th_code_1/);
    assert.match(html, /1234567/);
    assert.match(html, /Worktree…/);
    assert.match(html, /class="diff"/);
    assert.match(html, /class="hk"/);
    assert.match(html, /class="pd"/);
    assert.match(html, /class="pa"/);
    assert.match(html, /class="sg"/);
    assert.match(html, /oldLine\(\)/);
    assert.match(html, /newLine\(\)/);
    assert.match(html, /Binary file/);
    assert.match(html, /Stage/);
    assert.match(html, /Revert…/);

    const fallbackHtml = renderToStaticMarkup(
      <CodePanel
        thread={makeThread({
          executionPolicy: {
            ...makeThread().executionPolicy,
            capabilityProfile: "code-execution",
          },
          environmentKind: "git-worktree",
          environmentConfig: {
            cwd: "/wt/th_code_2",
            branchName: "feat/branch-name",
            diffs: [
              {
                path: "README.md",
                additions: 1,
                deletions: 0,
                hunks: ["@@ -1,1 +1,2 @@", " title", "+new note"],
              },
            ],
          },
        })}
      />,
    );
    assert.match(fallbackHtml, /feat\/branch-name/);
    assert.match(fallbackHtml, /new note/);

    const amMerged = mergeGitFiles(
      gitRepoThread,
      {
        isGitRepo: true,
        repoRoot: "/repo",
        worktreePath: "/repo",
        branch: "main",
        headSha: "1234567",
        isDetached: false,
        isWorktree: false,
        truncated: false,
        files: [
          {
            path: "src/new.ts",
            indexStatus: "A",
            worktreeStatus: "M",
            staged: true,
            unstaged: true,
            untracked: false,
            additions: 1,
            deletions: 0,
          },
        ],
      },
      null,
    );
    assert.equal(amMerged[0]?.isBrandNewStaged, true);

    const merged = mergeGitFiles(gitRepoThread, null, null);
    assert.deepEqual(merged, []);
  });

  it("mounts on 0-primary parent via child changeSets keyed by ${authoringThreadId}:${repositoryId}, renders .rsw pills and .via Peek banner", () => {
    const parentLead = makeThread({
      id: "th_lead",
      title: "Migrate OAuth across repos",
      isLead: true,
      environmentKind: "workspace-only",
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "business",
      },
    });
    const childA = makeThread({
      id: "th_child_a",
      parentThreadId: "th_lead",
      title: "Update core OAuth client",
      environmentKind: "git-worktree",
      environmentConfig: { cwd: "/wt/a", branch: "wt/oauth-core" },
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
    });
    const childB = makeThread({
      id: "th_child_b",
      parentThreadId: "th_lead",
      title: "Add OAuth integration test",
      environmentKind: "git-worktree",
      environmentConfig: { cwd: "/wt/b", branch: "wt/oauth-test" },
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
    });

    const keyA = buildChangeSetKey(childA.id, "repo_oe");
    const keyB = buildChangeSetKey(childB.id, "repo_oe");
    assert.notEqual(
      keyA,
      keyB,
      "Two child threads touching the same repository must remain distinct by authoringThreadId",
    );

    const changeSets: CodePanelChangeSet[] = [
      {
        key: keyA,
        authoringThread: childA,
        repositoryId: "repo_oe",
        repositoryName: "owneverything",
        gitStatus: {
          isGitRepo: true,
          repoRoot: "/repos/oe",
          worktreePath: "/wt/a",
          branch: "wt/oauth-core",
          headSha: "aaaa111",
          isDetached: false,
          isWorktree: true,
          truncated: false,
          files: [
            {
              path: "src/oauth.ts",
              indexStatus: " ",
              worktreeStatus: "M",
              staged: false,
              unstaged: true,
              untracked: false,
              additions: 12,
              deletions: 3,
            },
          ],
        },
        gitDiff: null,
      },
      {
        key: keyB,
        authoringThread: childB,
        repositoryId: "repo_oe",
        repositoryName: "owneverything",
        gitStatus: {
          isGitRepo: true,
          repoRoot: "/repos/oe",
          worktreePath: "/wt/b",
          branch: "wt/oauth-test",
          headSha: "bbbb222",
          isDetached: false,
          isWorktree: true,
          truncated: false,
          files: [
            {
              path: "tests/oauth.test.ts",
              indexStatus: "?",
              worktreeStatus: "?",
              staged: false,
              unstaged: false,
              untracked: true,
              additions: 24,
              deletions: 0,
            },
            {
              path: "tests/helpers.ts",
              indexStatus: " ",
              worktreeStatus: "M",
              staged: false,
              unstaged: true,
              untracked: false,
              additions: 5,
              deletions: 1,
            },
          ],
        },
        gitDiff: null,
      },
    ];

    const htmlA = renderToStaticMarkup(
      <CodePanel
        thread={parentLead}
        changeSets={changeSets}
        selectedChangeKey={keyA}
        onOpenPeek={() => {}}
      />,
    );
    assert.match(htmlA, /data-extension="code-panel"/);
    assert.match(htmlA, /class="rsw"/);
    assert.match(htmlA, /owneverything · Update core OAuth client/);
    assert.match(htmlA, /owneverything · Add OAuth integration test/);
    assert.match(htmlA, /class="n">3</);
    assert.match(htmlA, /wt\/oauth-core/);
    assert.match(htmlA, /class="via"/);
    assert.match(htmlA, /via subthread ↳/);
    assert.match(htmlA, /Update core OAuth client/);
    assert.match(htmlA, /src\/oauth\.ts/);
    assert.doesNotMatch(htmlA, /tests\/oauth\.test\.ts/);

    const htmlB = renderToStaticMarkup(
      <CodePanel
        thread={parentLead}
        changeSets={changeSets}
        selectedChangeKey={keyB}
        onOpenPeek={() => {}}
      />,
    );
    assert.match(htmlB, /wt\/oauth-test/);
    assert.match(htmlB, /Add OAuth integration test/);
    assert.match(htmlB, /tests\/oauth\.test\.ts/);
    assert.doesNotMatch(htmlB, /src\/oauth\.ts/);
  });

  it("renders GitHub PR/CI badge when connected + syncEnabled and hides it when disconnected, sync disabled, or in Local Mode", () => {
    const wtThread = makeThread({
      id: "th_gh_pr",
      environmentKind: "git-worktree",
      environmentConfig: {
        cwd: "/wt/th_gh_pr",
        branch: "oe/usage-metering",
        repositoryId: "wrep_cloud",
      },
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
    });

    const prMap = {
      [buildChangeSetKey("th_gh_pr", "wrep_cloud")]: [
        {
          repositoryId: "gh_repo_cloud",
          repositoryFullName: "OwnEverythingAI/owneverything-cloud",
          number: 214,
          title: "Usage metering",
          state: "open" as const,
          draft: true,
          headRef: "oe/usage-metering",
          headSha: "4be1f07",
          url: "https://github.com/OwnEverythingAI/owneverything-cloud/pull/214",
          checksConclusion: "success",
          syncedAt: "2026-12-19T00:00:00.000Z",
        },
      ],
    };

    const connectedStatus = {
      workspaceConnectionId: "ws_1",
      available: true,
      mode: "connected" as const,
      connected: true,
      syncEnabled: true,
      installation: {
        id: "inst_1",
        githubInstallationId: "777001",
        accountLogin: "OwnEverythingAI",
        accountType: "Organization" as const,
        repositorySelection: "selected" as const,
        suspendedAt: null,
        version: 1,
      },
      repositories: [
        {
          id: "gh_repo_cloud",
          owner: "OwnEverythingAI",
          name: "owneverything-cloud",
          fullName: "OwnEverythingAI/owneverything-cloud",
          enabled: true,
          autoLink: true,
          installationId: "inst_1",
          externalId: "1002",
          version: 1,
          matchedLocalRepositoryId: "wrep_cloud",
          matchedLocalCheckoutPath: "/repos/cloud",
          cloneUrlHttps: "https://github.com/OwnEverythingAI/owneverything-cloud.git",
        },
      ],
      message: null,
    };

    const connectedHtml = renderToStaticMarkup(
      <CodePanel
        thread={wtThread}
        githubAppStatus={connectedStatus}
        githubPrsByThreadRepo={prMap}
        onSyncThreadGitHubPr={async () => {}}
        onOpenExternalUrl={() => {}}
      />,
    );
    assert.match(connectedHtml, /PR #214 · draft/);
    assert.match(connectedHtml, /checks passing/);
    assert.match(connectedHtml, /class="badge ok"/);
    assert.match(connectedHtml, /Sync PR/);

    const failedCheckHtml = renderToStaticMarkup(
      <CodePanel
        thread={wtThread}
        githubAppStatus={connectedStatus}
        githubPrsByThreadRepo={{
          [buildChangeSetKey("th_gh_pr", "wrep_cloud")]: [
            {
              ...prMap[buildChangeSetKey("th_gh_pr", "wrep_cloud")]![0]!,
              draft: false,
              checksConclusion: "failure",
            },
          ],
        }}
      />,
    );
    assert.match(failedCheckHtml, /PR #214 · open/);
    assert.match(failedCheckHtml, /checks failure/);
    assert.match(failedCheckHtml, /class="badge warn"/);

    const syncDisabledHtml = renderToStaticMarkup(
      <CodePanel
        thread={wtThread}
        githubAppStatus={{ ...connectedStatus, syncEnabled: false }}
        githubPrsByThreadRepo={prMap}
      />,
    );
    assert.doesNotMatch(syncDisabledHtml, /PR #214/);

    const disconnectedHtml = renderToStaticMarkup(
      <CodePanel
        thread={wtThread}
        githubAppStatus={{
          ...connectedStatus,
          mode: "disconnected",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
        }}
        githubPrsByThreadRepo={prMap}
      />,
    );
    assert.doesNotMatch(disconnectedHtml, /PR #214/);

    const localModeHtml = renderToStaticMarkup(
      <CodePanel
        thread={wtThread}
        githubAppStatus={{
          workspaceConnectionId: "local",
          available: false,
          mode: "local",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message: "Local mode",
        }}
        githubPrsByThreadRepo={prMap}
      />,
    );
    assert.doesNotMatch(localModeHtml, /PR #214/);

    // Root-scoped empty PR cache is authoritative (never leaks clone A's PRs into clone B)
    // and mismatched branch PRs do not fall back onto another branch.
    const multiCloneThread = makeThread({
      id: "th_clones",
      activeEnvironmentRevisionId: "rev_clones_1",
      executionPolicy: {
        ...makeThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
      environmentKind: "granted-folder",
      environmentConfig: { cwd: "/clone-b", isGitRepo: true, repositoryId: "wrep_shared" },
      environmentRoots: [
        {
          id: "root_clone_b",
          revisionId: "rev_clones_1",
          threadId: "th_clones",
          repositoryId: "wrep_shared",
          checkoutId: "chk_b",
          role: "primary",
          access: "rw",
          resolvedRootPath: "/clone-b",
          repoRootPath: "/clone-b",
          worktreePath: null,
          worktreeBranch: "feat/clone-b",
          baseRef: null,
          managedWorktree: false,
          worktreeRemovedAt: null,
        },
      ],
    });
    const cloneBEmptyHtml = renderToStaticMarkup(
      <CodePanel
        thread={multiCloneThread}
        gitStatus={{
          isGitRepo: true,
          repoRoot: "/clone-b",
          worktreePath: null,
          branch: "feat/clone-b",
          headSha: "abcdef1234567",
          isDetached: false,
          isWorktree: false,
          truncated: false,
          files: [],
        }}
        githubAppStatus={connectedStatus}
        githubPrsByThreadRepo={{
          "th_clones:rev_clones_1:root_clone_b": [],
          "th_clones:wrep_shared": prMap["th_code_1:wrep_1"]!,
        }}
      />,
    );
    assert.doesNotMatch(cloneBEmptyHtml, /PR #214/);

    const wrongBranchHtml = renderToStaticMarkup(
      <CodePanel
        thread={multiCloneThread}
        gitStatus={{
          isGitRepo: true,
          repoRoot: "/clone-b",
          worktreePath: null,
          branch: "feat/other-branch",
          headSha: "abcdef1234567",
          isDetached: false,
          isWorktree: false,
          truncated: false,
          files: [],
        }}
        githubAppStatus={connectedStatus}
        githubPrsByThreadRepo={{
          "th_clones:rev_clones_1:root_clone_b": prMap["th_code_1:wrep_1"]!,
        }}
      />,
    );
    assert.doesNotMatch(wrongBranchHtml, /PR #214/);
  });
});
