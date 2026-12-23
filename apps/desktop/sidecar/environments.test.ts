import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EnvironmentValidationError,
  applyEnvironmentAuthorityOverride,
  assertLocalApprovalWithinEnvironmentCeiling,
  assertThreadSelectionCompatibleWithEnvironment,
  buildAutoRepoEnvironment,
  buildBuiltinWorkspaceOnlyEnvironment,
  buildDraftSelectionForEnvironment,
  clampUnattendedApprovalMode,
  compareEffectiveEnvironmentAuthority,
  extractRepoIdFromAutoEnvironmentId,
  isAutoRepoEnvironmentId,
  isAutomationSupportedEnvironment,
  isBuiltinEnvironmentId,
  makeAutoRepoEnvironmentId,
  synthesizeWorkspaceEnvironments,
  validateWorkspaceAuthorityOverride,
  validateWorkspaceEnvironmentInput,
} from "./environments.ts";
import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  type WorkspaceAuthority,
  type WorkspaceRepository,
  type WorkspaceRepositoryWithCheckout,
} from "./types.ts";

function makeRepo(overrides: Partial<WorkspaceRepository> = {}): WorkspaceRepository {
  return {
    id: overrides.id ?? "repo_oe",
    workspaceConnectionId: overrides.workspaceConnectionId ?? "ws_1",
    kind: overrides.kind ?? "git",
    name: overrides.name ?? "owneverything",
    shortTag: overrides.shortTag ?? "oe",
    normalizedRemoteUrl: overrides.normalizedRemoteUrl ?? null,
    scmHost: overrides.scmHost ?? null,
    externalRepoFullName: overrides.externalRepoFullName ?? null,
    externalRepoId: overrides.externalRepoId ?? null,
    archivedAt: overrides.archivedAt ?? null,
    createdAt: overrides.createdAt ?? "2026-12-20T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-20T00:00:00.000Z",
  };
}

function makeRepoEntry(repo: WorkspaceRepository): WorkspaceRepositoryWithCheckout {
  return {
    repository: repo,
    checkouts: [],
    activeCheckout: null,
  };
}

describe("ADR 0098 named workspace environments helpers", () => {
  it("synthesizes builtin business-only first, then custom, then sorted auto-repo environments", () => {
    const repoGit = makeRepo({ id: "repo_b", name: "zeta-repo", kind: "git" });
    const repoFolder = makeRepo({
      id: "repo_a",
      name: "alpha-docs",
      kind: "folder",
    });
    const repoArchived = makeRepo({
      id: "repo_arch",
      name: "archived-repo",
      archivedAt: "2026-12-20T01:00:00.000Z",
    });
    const customActive = {
      id: "env_custom_1",
      workspaceConnectionId: "ws_1",
      memberId: "mem_1",
      source: "custom" as const,
      name: "Full-stack dev",
      description: "Primary + reference",
      runtimeKind: "git-worktree" as const,
      primaryRepositoryId: "repo_b",
      referenceRepositoryIds: ["repo_a"],
      defaultLocalApprovalMode: "standard" as const,
      maxLocalApprovalMode: "accept-edits" as const,
      workspaceAuthorityOverride: null,
      archivedAt: null,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };

    const list = synthesizeWorkspaceEnvironments({
      workspaceConnectionId: "ws_1",
      memberId: "mem_1",
      customEnvironments: [customActive],
      repositories: [
        makeRepoEntry(repoGit),
        makeRepoEntry(repoFolder),
        makeRepoEntry(repoArchived),
      ],
    });

    assert.deepEqual(
      list.map((e) => e.id),
      [
        BUILTIN_WORKSPACE_ONLY_ENV_ID,
        "env_custom_1",
        "repo:repo_a",
        "repo:repo_b",
      ],
    );
    assert.equal(list[0]?.source, "builtin");
    assert.equal(list[0]?.runtimeKind, "scratch");
    assert.equal(list[0]?.maxLocalApprovalMode, "standard");
    assert.equal(list[2]?.runtimeKind, "local-folder");
    assert.equal(list[3]?.runtimeKind, "git-worktree");

    assert.equal(isBuiltinEnvironmentId(BUILTIN_WORKSPACE_ONLY_ENV_ID), true);
    assert.equal(isAutoRepoEnvironmentId(makeAutoRepoEnvironmentId("repo_a")), true);
    assert.equal(extractRepoIdFromAutoEnvironmentId("repo:repo_a"), "repo_a");
    assert.equal(extractRepoIdFromAutoEnvironmentId("env_custom_1"), null);
  });

  it("validates environment inputs and enforces ADR 0096 / 0098 invariants", () => {
    const repoGit = makeRepo({ id: "repo_git", name: "core", kind: "git" });
    const repoCloud = makeRepo({ id: "repo_cloud", name: "cloud", kind: "git" });
    const repoFolder = makeRepo({
      id: "repo_docs",
      name: "docs",
      kind: "folder",
    });
    const activeRepositories = new Map<string, WorkspaceRepository>([
      [repoGit.id, repoGit],
      [repoCloud.id, repoCloud],
      [repoFolder.id, repoFolder],
    ]);

    // Valid multi-repo git-worktree environment deduplicates refs
    const valid = validateWorkspaceEnvironmentInput({
      name: "  Core + Cloud  ",
      description: "  Backend work  ",
      runtimeKind: "git-worktree",
      primaryRepositoryId: "repo_git",
      referenceRepositoryIds: ["repo_cloud", "repo_cloud", "repo_docs"],
      defaultLocalApprovalMode: "accept-edits",
      maxLocalApprovalMode: "accept-edits",
      workspaceAuthorityOverride: { external_effect: "deny" },
      activeRepositories,
    });
    assert.equal(valid.name, "Core + Cloud");
    assert.equal(valid.description, "Backend work");
    assert.deepEqual(valid.referenceRepositoryIds, ["repo_cloud", "repo_docs"]);
    assert.equal(valid.defaultLocalApprovalMode, "accept-edits");
    assert.equal(valid.maxLocalApprovalMode, "accept-edits");

    // Valid 0-primary read-only inspection environment defaults both modes to standard
    const readOnlyEnv = validateWorkspaceEnvironmentInput({
      name: "Read-only architecture",
      runtimeKind: "local-folder",
      primaryRepositoryId: null,
      referenceRepositoryIds: ["repo_git", "repo_cloud"],
      activeRepositories,
    });
    assert.equal(readOnlyEnv.primaryRepositoryId, null);
    assert.equal(readOnlyEnv.defaultLocalApprovalMode, "standard");
    assert.equal(readOnlyEnv.maxLocalApprovalMode, "standard");

    // Rejects full-access as defaultLocalApprovalMode
    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Unsafe default",
          runtimeKind: "git-worktree",
          primaryRepositoryId: "repo_git",
          defaultLocalApprovalMode: "full-access",
          activeRepositories,
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ENVIRONMENT",
    );

    // Rejects defaultLocalApprovalMode > maxLocalApprovalMode
    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Bad ceiling",
          runtimeKind: "git-worktree",
          primaryRepositoryId: "repo_git",
          defaultLocalApprovalMode: "accept-edits",
          maxLocalApprovalMode: "standard",
          activeRepositories,
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ENVIRONMENT",
    );

    // Rejects git-worktree on plain non-Git folder
    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Folder worktree",
          runtimeKind: "git-worktree",
          primaryRepositoryId: "repo_docs",
          activeRepositories,
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "NOT_A_GIT_REPO",
    );

    // Rejects primary also attached as reference
    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Overlap",
          runtimeKind: "git-worktree",
          primaryRepositoryId: "repo_git",
          referenceRepositoryIds: ["repo_git"],
          activeRepositories,
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ENVIRONMENT",
    );

    // Rejects 0-primary with maxLocalApprovalMode above standard
    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Bad RO",
          runtimeKind: "local-folder",
          primaryRepositoryId: null,
          referenceRepositoryIds: ["repo_git"],
          maxLocalApprovalMode: "accept-edits",
          activeRepositories,
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ENVIRONMENT",
    );

    // Rejects scratch with attached repos
    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Bad scratch",
          runtimeKind: "scratch",
          referenceRepositoryIds: ["repo_git"],
          activeRepositories,
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ENVIRONMENT",
    );

    // Rejects unknown repository IDs
    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Missing repo",
          runtimeKind: "local-folder",
          primaryRepositoryId: "repo_missing",
          activeRepositories,
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError && err.code === "NOT_FOUND",
    );
  });

  it("enforces local approval ceilings, authority tightening, and selection compatibility", () => {
    const builtin = buildBuiltinWorkspaceOnlyEnvironment({
      workspaceConnectionId: "ws_1",
      memberId: "mem_1",
    });
    assert.doesNotThrow(() =>
      assertLocalApprovalWithinEnvironmentCeiling(builtin, "standard"),
    );
    assert.throws(
      () => assertLocalApprovalWithinEnvironmentCeiling(builtin, "accept-edits"),
      (err: unknown) =>
        err instanceof EnvironmentValidationError && err.code === "POLICY_DENIED",
    );

    const baseAuthority: WorkspaceAuthority = {
      read: "allow",
      internal_write: "allow",
      external_effect: "confirm",
      destructive: "confirm",
      admin: "deny",
    };
    const tightened = applyEnvironmentAuthorityOverride(baseAuthority, {
      external_effect: "deny",
      admin: "allow", // Must NEVER loosen a stricter base tier
    });
    assert.equal(tightened.external_effect, "deny");
    assert.equal(tightened.admin, "deny");
    assert.equal(tightened.read, "allow");

    const repoEnv = buildAutoRepoEnvironment({
      entry: makeRepoEntry(makeRepo({ id: "repo_oe", kind: "git" })),
      memberId: "mem_1",
    });
    assert.deepEqual(buildDraftSelectionForEnvironment(repoEnv), {
      mode: "repos",
      environmentId: "repo:repo_oe",
      primaryRepositoryId: "repo_oe",
      writableRepositoryIds: ["repo_oe"],
      worktree: true,
      referenceRepositoryIds: [],
    });

    assert.doesNotThrow(() =>
      assertThreadSelectionCompatibleWithEnvironment({
        env: repoEnv,
        environmentKind: "granted-folder",
        primaryRepositoryId: "repo_oe",
        referenceRepositoryIds: [],
      }),
    );
    assert.throws(
      () =>
        assertThreadSelectionCompatibleWithEnvironment({
          env: repoEnv,
          environmentKind: "git-worktree",
          primaryRepositoryId: "repo_other",
          referenceRepositoryIds: [],
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ENVIRONMENT",
    );
  });

  it("caps unattended approval mode at accept-edits and enforces strict-only workspaceAuthorityOverride", () => {
    assert.equal(clampUnattendedApprovalMode("full-access"), "accept-edits");
    assert.equal(clampUnattendedApprovalMode("accept-edits"), "accept-edits");
    assert.equal(clampUnattendedApprovalMode("standard"), "standard");

    const strictBase: WorkspaceAuthority = {
      read: "allow",
      internal_write: "confirm",
      external_effect: "deny",
      destructive: "deny",
      admin: "deny",
    };

    // Attempting to loosen any tier via workspaceAuthorityOverride must be ignored
    const tightened = applyEnvironmentAuthorityOverride(strictBase, {
      read: "confirm",
      internal_write: "allow",
      external_effect: "allow",
      destructive: "confirm",
      admin: "allow",
    });
    assert.deepEqual(tightened, {
      read: "confirm",
      internal_write: "confirm",
      external_effect: "deny",
      destructive: "deny",
      admin: "deny",
    });

    // Null/empty override preserves base
    assert.deepEqual(applyEnvironmentAuthorityOverride(strictBase, null), strictBase);
    assert.equal(validateWorkspaceAuthorityOverride({}), null);
    assert.deepEqual(
      validateWorkspaceAuthorityOverride({
        internal_write: "confirm",
        external_effect: "deny",
      }),
      { internal_write: "confirm", external_effect: "deny" },
    );

    assert.throws(
      () => validateWorkspaceAuthorityOverride({ unknown_tier: "deny" }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ARGUMENT",
    );
    assert.throws(
      () => validateWorkspaceAuthorityOverride({ read: "invalid_decision" }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ARGUMENT",
    );
  });

  it("supports multi-writable environments, parent-folder worktrees, automation fail-closed gate, and canonical authority diffs (ADR 0101)", () => {
    const repoA = makeRepo({ id: "repo_a", kind: "git", name: "a" });
    const repoB = makeRepo({ id: "repo_b", kind: "git", name: "b" });
    const parentFolder = makeRepo({ id: "repo_parent", kind: "folder", name: "stack" });
    const emptyFolder = makeRepo({ id: "repo_empty", kind: "folder", name: "notes" });
    const activeRepositories = new Map([
      [repoA.id, repoA],
      [repoB.id, repoB],
      [parentFolder.id, parentFolder],
      [emptyFolder.id, emptyFolder],
    ]);
    const folderNestedGitRepoCounts = new Map([
      [parentFolder.id, 3],
      [emptyFolder.id, 0],
    ]);

    const multi = validateWorkspaceEnvironmentInput({
      name: "Full stack",
      runtimeKind: "git-worktree",
      writableRepositoryIds: [repoA.id, repoB.id],
      activeRepositories,
      folderNestedGitRepoCounts,
    });
    assert.equal(multi.primaryRepositoryId, repoA.id);
    assert.deepEqual(multi.writableRepositoryIds, [repoA.id, repoB.id]);

    const parentWt = validateWorkspaceEnvironmentInput({
      name: "Parent stack",
      runtimeKind: "git-worktree",
      writableRepositoryIds: [parentFolder.id],
      activeRepositories,
      folderNestedGitRepoCounts,
    });
    assert.deepEqual(parentWt.writableRepositoryIds, [parentFolder.id]);

    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Empty wt",
          runtimeKind: "git-worktree",
          writableRepositoryIds: [emptyFolder.id],
          activeRepositories,
          folderNestedGitRepoCounts,
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError && err.code === "NOT_A_GIT_REPO",
    );

    const multiEnv = {
      id: "env_multi",
      workspaceConnectionId: "ws_1",
      memberId: "mem_1",
      source: "custom" as const,
      name: "Full stack",
      description: null,
      runtimeKind: "git-worktree" as const,
      primaryRepositoryId: repoA.id,
      writableRepositoryIds: [repoA.id, repoB.id],
      referenceRepositoryIds: [],
      defaultLocalApprovalMode: "standard" as const,
      maxLocalApprovalMode: "accept-edits" as const,
      archivedAt: null,
      createdAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:00.000Z",
    };
    assert.equal(
      isAutomationSupportedEnvironment(multiEnv, activeRepositories).supported,
      false,
    );
    const parentWtEnv = {
      ...multiEnv,
      id: "env_parent_wt",
      primaryRepositoryId: parentFolder.id,
      writableRepositoryIds: [parentFolder.id],
    };
    assert.equal(
      isAutomationSupportedEnvironment(parentWtEnv, activeRepositories).supported,
      false,
    );
    const singleEnv = {
      ...multiEnv,
      id: "env_single",
      writableRepositoryIds: [repoA.id],
    };
    assert.equal(
      isAutomationSupportedEnvironment(singleEnv, activeRepositories).supported,
      true,
    );

    const diff = compareEffectiveEnvironmentAuthority(
      {
        environmentKind: "granted-folder",
        capabilityProfile: "folder-write",
        localApprovalMode: "accept-edits",
        writablePaths: ["/tmp/a"],
        referencePaths: [],
      },
      {
        environmentKind: "granted-folder",
        capabilityProfile: "folder-write",
        localApprovalMode: "accept-edits",
        writablePaths: ["/tmp/a", "/tmp/b"],
        referencePaths: [],
      },
    );
    assert.equal(diff.isEscalation, true);
    assert.ok(diff.reasons.some((r) => r.includes("/tmp/b")));

    // Primary is normalized to index 0 of writableRepositoryIds
    const normalizedOrder = validateWorkspaceEnvironmentInput({
      name: "Ordered stack",
      runtimeKind: "git-worktree",
      primaryRepositoryId: repoB.id,
      writableRepositoryIds: [repoA.id, repoB.id],
      activeRepositories,
    });
    assert.deepEqual(normalizedOrder.writableRepositoryIds, [repoB.id, repoA.id]);

    // Overlapping parent folder + child repo paths are rejected on save
    assert.throws(
      () =>
        validateWorkspaceEnvironmentInput({
          name: "Overlap",
          runtimeKind: "local-folder",
          writableRepositoryIds: [parentFolder.id, repoA.id],
          activeRepositories,
          activeRepositoryPaths: new Map([
            [parentFolder.id, ["/workspace"]],
            [repoA.id, ["/workspace/repo-a"]],
          ]),
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ENVIRONMENT",
    );

    // Automation gate fails closed when writable repository is unknown/missing
    const unknownRepoEnv = {
      ...singleEnv,
      primaryRepositoryId: "repo_deleted_missing",
      writableRepositoryIds: ["repo_deleted_missing"],
    };
    assert.equal(
      isAutomationSupportedEnvironment(unknownRepoEnv, activeRepositories)
        .supported,
      false,
    );

    // Custom git-worktree environment cannot silently downgrade to direct checkout
    assert.throws(
      () =>
        assertThreadSelectionCompatibleWithEnvironment({
          env: singleEnv,
          environmentKind: "granted-folder",
          primaryRepositoryId: repoA.id,
          writableRepositoryIds: [repoA.id],
          referenceRepositoryIds: [],
        }),
      (err: unknown) =>
        err instanceof EnvironmentValidationError &&
        err.code === "INVALID_ENVIRONMENT",
    );
  });
});
