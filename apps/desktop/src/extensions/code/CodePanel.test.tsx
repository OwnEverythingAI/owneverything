import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { hasCodePanelCapability, type ThreadSummary } from "../../types.ts";
import { CodePanel, mergeGitFiles } from "./CodePanel.tsx";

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

describe("CodePanel & ADR 0092 capability gate", () => {
  it("stays strictly hidden/unmounted on workspace-only, folder-read, folder-write, and non-git granted-folder threads", () => {
    const cases: ThreadSummary[] = [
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
        environmentConfig: { cwd: "/repo", isGitRepo: true },
      }),
      makeThread({
        executionPolicy: {
          ...makeThread().executionPolicy,
          capabilityProfile: "folder-write",
        },
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/repo", isGitRepo: true },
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

    for (const t of cases) {
      assert.equal(hasCodePanelCapability(t), false);
      const html = renderToStaticMarkup(<CodePanel thread={t} />);
      assert.equal(html, "");
    }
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
});
