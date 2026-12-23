import { isPathContainedWithin } from "./policy.ts";
import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  LOCAL_APPROVAL_MODE_RANK,
  getEnvironmentWritableRepositoryIds,
  type CapabilityProfile,
  type DraftEnvironmentSelection,
  type EnvironmentKind,
  type EnvironmentRuntimeKind,
  type LocalApprovalMode,
  type RiskTier,
  type TierDecision,
  type WorkspaceAuthority,
  type WorkspaceAuthorityPolicy,
  type WorkspaceEnvironment,
  type WorkspaceRepository,
  type WorkspaceRepositoryWithCheckout,
} from "./types.ts";

export const REPO_ENV_ID_PREFIX = "repo:";
export const MAX_ENVIRONMENT_NAME_LEN = 80;
export const MAX_ENVIRONMENT_DESCRIPTION_LEN = 300;
export const MAX_ENVIRONMENT_WRITABLE_REPOS = 10;
export const MAX_ENVIRONMENT_REFERENCE_REPOS = 20;

const VALID_RUNTIME_KINDS = new Set<EnvironmentRuntimeKind>([
  "scratch",
  "local-folder",
  "git-worktree",
]);

const VALID_DEFAULT_APPROVAL_MODES = new Set<"standard" | "accept-edits">([
  "standard",
  "accept-edits",
]);

const VALID_LOCAL_APPROVAL_MODES = new Set<LocalApprovalMode>([
  "standard",
  "accept-edits",
  "full-access",
]);

const VALID_RISK_TIERS = new Set<RiskTier>([
  "read",
  "internal_write",
  "external_effect",
  "destructive",
  "admin",
]);

const VALID_TIER_DECISIONS = new Set<TierDecision>([
  "allow",
  "confirm",
  "deny",
]);

const BUILTIN_EPOCH = "1970-01-01T00:00:00.000Z";

export class EnvironmentValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EnvironmentValidationError";
    this.code = code;
  }
}

export function isBuiltinEnvironmentId(environmentId: string): boolean {
  return (
    environmentId === BUILTIN_WORKSPACE_ONLY_ENV_ID ||
    environmentId.startsWith("builtin:")
  );
}

export function isAutoRepoEnvironmentId(environmentId: string): boolean {
  return (
    environmentId.startsWith(REPO_ENV_ID_PREFIX) &&
    environmentId.length > REPO_ENV_ID_PREFIX.length
  );
}

export function makeAutoRepoEnvironmentId(repositoryId: string): string {
  return `${REPO_ENV_ID_PREFIX}${repositoryId}`;
}

export function extractRepoIdFromAutoEnvironmentId(
  environmentId: string,
): string | null {
  if (!isAutoRepoEnvironmentId(environmentId)) return null;
  return environmentId.slice(REPO_ENV_ID_PREFIX.length);
}

export function buildBuiltinWorkspaceOnlyEnvironment(params: {
  readonly workspaceConnectionId: string;
  readonly memberId: string;
}): WorkspaceEnvironment {
  return {
    id: BUILTIN_WORKSPACE_ONLY_ENV_ID,
    workspaceConnectionId: params.workspaceConnectionId,
    memberId: params.memberId,
    source: "builtin",
    name: "Business data only",
    description: "OwnEverything data only — no local files or commands",
    runtimeKind: "scratch",
    primaryRepositoryId: null,
    writableRepositoryIds: [],
    referenceRepositoryIds: [],
    defaultLocalApprovalMode: "standard",
    maxLocalApprovalMode: "standard",
    workspaceAuthorityOverride: null,
    archivedAt: null,
    createdAt: BUILTIN_EPOCH,
    updatedAt: BUILTIN_EPOCH,
  };
}

export function buildAutoRepoEnvironment(params: {
  readonly entry: WorkspaceRepositoryWithCheckout;
  readonly memberId: string;
}): WorkspaceEnvironment {
  const { repository } = params.entry;
  const isGit = repository.kind === "git";
  const nestedCount = params.entry.nestedRepositoryIds?.length ?? 0;
  return {
    id: makeAutoRepoEnvironmentId(repository.id),
    workspaceConnectionId: repository.workspaceConnectionId,
    memberId: params.memberId,
    source: "repo",
    name: repository.name,
    description: isGit
      ? "Isolated Git worktree for this repository"
      : nestedCount > 0
        ? `Multi-repo folder (${nestedCount} Git ${nestedCount === 1 ? "repo" : "repos"})`
        : "Local folder checkout",
    runtimeKind: isGit ? "git-worktree" : "local-folder",
    primaryRepositoryId: repository.id,
    writableRepositoryIds: [repository.id],
    referenceRepositoryIds: [],
    defaultLocalApprovalMode: "standard",
    maxLocalApprovalMode: "full-access",
    workspaceAuthorityOverride: null,
    archivedAt: repository.archivedAt,
    createdAt: repository.createdAt,
    updatedAt: repository.updatedAt,
  };
}

export function synthesizeWorkspaceEnvironments(params: {
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly customEnvironments: readonly WorkspaceEnvironment[];
  readonly repositories: readonly WorkspaceRepositoryWithCheckout[];
  readonly includeArchived?: boolean;
}): WorkspaceEnvironment[] {
  const includeArchived = Boolean(params.includeArchived);
  const builtin = buildBuiltinWorkspaceOnlyEnvironment({
    workspaceConnectionId: params.workspaceConnectionId,
    memberId: params.memberId,
  });
  const custom = params.customEnvironments.filter(
    (env) => includeArchived || env.archivedAt === null,
  );
  const autoRepos = params.repositories
    .filter((entry) => includeArchived || entry.repository.archivedAt === null)
    .map((entry) =>
      buildAutoRepoEnvironment({
        entry,
        memberId: params.memberId,
      }),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  return [builtin, ...custom, ...autoRepos];
}

export interface ValidatedWorkspaceEnvironmentInput {
  readonly name: string;
  readonly description: string | null;
  readonly runtimeKind: EnvironmentRuntimeKind;
  readonly primaryRepositoryId: string | null;
  readonly writableRepositoryIds: readonly string[];
  readonly referenceRepositoryIds: readonly string[];
  readonly defaultLocalApprovalMode: "standard" | "accept-edits";
  readonly maxLocalApprovalMode: LocalApprovalMode;
  readonly workspaceAuthorityOverride: WorkspaceAuthorityPolicy | null;
}

export function validateWorkspaceAuthorityOverride(
  raw: unknown,
): WorkspaceAuthorityPolicy | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new EnvironmentValidationError(
      "INVALID_ARGUMENT",
      "workspaceAuthorityOverride must be an object or null",
    );
  }
  const obj = raw as Record<string, unknown>;
  const cleaned: Partial<Record<RiskTier, TierDecision>> = {};
  let hasKeys = false;
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (!VALID_RISK_TIERS.has(key as RiskTier)) {
      throw new EnvironmentValidationError(
        "INVALID_ARGUMENT",
        `Unknown workspaceAuthorityOverride risk tier '${key}'`,
      );
    }
    if (
      typeof value !== "string" ||
      !VALID_TIER_DECISIONS.has(value as TierDecision)
    ) {
      throw new EnvironmentValidationError(
        "INVALID_ARGUMENT",
        `Invalid workspaceAuthorityOverride decision '${String(value)}' for tier '${key}'`,
      );
    }
    cleaned[key as RiskTier] = value as TierDecision;
    hasKeys = true;
  }
  return hasKeys ? cleaned : null;
}

export function validateWorkspaceEnvironmentInput(params: {
  readonly name: unknown;
  readonly description?: unknown;
  readonly runtimeKind: unknown;
  readonly primaryRepositoryId?: unknown;
  readonly writableRepositoryIds?: unknown;
  readonly referenceRepositoryIds?: unknown;
  readonly defaultLocalApprovalMode?: unknown;
  readonly maxLocalApprovalMode?: unknown;
  readonly workspaceAuthorityOverride?: unknown;
  readonly activeRepositories: ReadonlyMap<string, WorkspaceRepository>;
  readonly activeRepositoryPaths?: ReadonlyMap<string, readonly string[]>;
  readonly folderNestedGitRepoCounts?: ReadonlyMap<string, number>;
}): ValidatedWorkspaceEnvironmentInput {
  if (typeof params.name !== "string") {
    throw new EnvironmentValidationError(
      "INVALID_ARGUMENT",
      "Environment name is required",
    );
  }
  const name = params.name.trim();
  if (name.length === 0 || name.length > MAX_ENVIRONMENT_NAME_LEN) {
    throw new EnvironmentValidationError(
      "INVALID_ARGUMENT",
      `Environment name must be between 1 and ${MAX_ENVIRONMENT_NAME_LEN} characters`,
    );
  }

  let description: string | null = null;
  if (params.description !== undefined && params.description !== null) {
    if (typeof params.description !== "string") {
      throw new EnvironmentValidationError(
        "INVALID_ARGUMENT",
        "Environment description must be a string or null",
      );
    }
    const trimmed = params.description.trim();
    if (trimmed.length > MAX_ENVIRONMENT_DESCRIPTION_LEN) {
      throw new EnvironmentValidationError(
        "INVALID_ARGUMENT",
        `Environment description must be at most ${MAX_ENVIRONMENT_DESCRIPTION_LEN} characters`,
      );
    }
    description = trimmed.length > 0 ? trimmed : null;
  }

  if (
    typeof params.runtimeKind !== "string" ||
    !VALID_RUNTIME_KINDS.has(params.runtimeKind as EnvironmentRuntimeKind)
  ) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Unsupported runtimeKind '${String(params.runtimeKind)}'`,
    );
  }
  const runtimeKind = params.runtimeKind as EnvironmentRuntimeKind;

  let primaryRepositoryId: string | null = null;
  if (
    params.primaryRepositoryId !== undefined &&
    params.primaryRepositoryId !== null
  ) {
    if (typeof params.primaryRepositoryId !== "string") {
      throw new EnvironmentValidationError(
        "INVALID_ARGUMENT",
        "primaryRepositoryId must be a string or null",
      );
    }
    const trimmed = params.primaryRepositoryId.trim();
    primaryRepositoryId = trimmed.length > 0 ? trimmed : null;
  }

  let writableRepositoryIds: string[] = [];
  if (
    params.writableRepositoryIds !== undefined &&
    params.writableRepositoryIds !== null
  ) {
    if (!Array.isArray(params.writableRepositoryIds)) {
      throw new EnvironmentValidationError(
        "INVALID_ARGUMENT",
        "writableRepositoryIds must be an array of repository IDs",
      );
    }
    const seenWritable = new Set<string>();
    for (const rawId of params.writableRepositoryIds) {
      if (typeof rawId !== "string") {
        throw new EnvironmentValidationError(
          "INVALID_ARGUMENT",
          "writableRepositoryIds must contain only strings",
        );
      }
      const trimmed = rawId.trim();
      if (!trimmed || seenWritable.has(trimmed)) continue;
      seenWritable.add(trimmed);
      writableRepositoryIds.push(trimmed);
    }
    if (primaryRepositoryId !== null) {
      if (!seenWritable.has(primaryRepositoryId)) {
        throw new EnvironmentValidationError(
          "INVALID_ENVIRONMENT",
          "primaryRepositoryId must be included in writableRepositoryIds",
        );
      }
      if (writableRepositoryIds[0] !== primaryRepositoryId) {
        const idx = writableRepositoryIds.indexOf(primaryRepositoryId);
        writableRepositoryIds.splice(idx, 1);
        writableRepositoryIds.unshift(primaryRepositoryId);
      }
    } else if (writableRepositoryIds.length > 0) {
      primaryRepositoryId = writableRepositoryIds[0]!;
    }
  } else if (primaryRepositoryId !== null) {
    writableRepositoryIds = [primaryRepositoryId];
  }

  if (writableRepositoryIds.length > MAX_ENVIRONMENT_WRITABLE_REPOS) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Environment cannot attach more than ${MAX_ENVIRONMENT_WRITABLE_REPOS} writable repositories`,
    );
  }
  const writableSet = new Set(writableRepositoryIds);

  const referenceRepositoryIds: string[] = [];
  if (
    params.referenceRepositoryIds !== undefined &&
    params.referenceRepositoryIds !== null
  ) {
    if (!Array.isArray(params.referenceRepositoryIds)) {
      throw new EnvironmentValidationError(
        "INVALID_ARGUMENT",
        "referenceRepositoryIds must be an array of repository IDs",
      );
    }
    const seen = new Set<string>();
    for (const rawId of params.referenceRepositoryIds) {
      if (typeof rawId !== "string") {
        throw new EnvironmentValidationError(
          "INVALID_ARGUMENT",
          "referenceRepositoryIds must contain only strings",
        );
      }
      const trimmed = rawId.trim();
      if (!trimmed) continue;
      if (writableSet.has(trimmed)) {
        throw new EnvironmentValidationError(
          "INVALID_ENVIRONMENT",
          "Primary or writable repository cannot also be attached as a reference repository",
        );
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        referenceRepositoryIds.push(trimmed);
      }
    }
  }
  if (referenceRepositoryIds.length > MAX_ENVIRONMENT_REFERENCE_REPOS) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Environment cannot attach more than ${MAX_ENVIRONMENT_REFERENCE_REPOS} reference repositories`,
    );
  }

  const workspaceAuthorityOverride = validateWorkspaceAuthorityOverride(
    params.workspaceAuthorityOverride,
  );

  if (runtimeKind === "scratch") {
    if (writableRepositoryIds.length > 0 || referenceRepositoryIds.length > 0) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "Scratch environments cannot attach primary, writable, or reference repositories",
      );
    }
  } else if (runtimeKind === "git-worktree") {
    if (writableRepositoryIds.length === 0) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "Git worktree environments require at least one writable Git repository or multi-repo folder",
      );
    }
    let totalGitTargets = 0;
    for (const repoId of writableRepositoryIds) {
      const repo = params.activeRepositories.get(repoId);
      if (!repo || repo.archivedAt !== null) {
        throw new EnvironmentValidationError(
          "NOT_FOUND",
          `Writable repository '${repoId}' was not found in this workspace`,
        );
      }
      if (repo.kind === "git") {
        totalGitTargets += 1;
      } else {
        const nestedCount = params.folderNestedGitRepoCounts?.get(repoId) ?? 0;
        if (nestedCount <= 0) {
          throw new EnvironmentValidationError(
            "NOT_A_GIT_REPO",
            `Primary repository '${repo.name}' is not a Git repository`,
          );
        }
        totalGitTargets += nestedCount;
      }
    }
    if (totalGitTargets > MAX_ENVIRONMENT_WRITABLE_REPOS) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        `Git worktree environments support at most ${MAX_ENVIRONMENT_WRITABLE_REPOS} repositories after parent-folder expansion (found ${totalGitTargets})`,
      );
    }
  } else {
    // local-folder
    if (writableRepositoryIds.length === 0 && referenceRepositoryIds.length === 0) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "Local folder environments require a writable repository or at least one reference repository",
      );
    }
    for (const repoId of writableRepositoryIds) {
      const repo = params.activeRepositories.get(repoId);
      if (!repo || repo.archivedAt !== null) {
        throw new EnvironmentValidationError(
          "NOT_FOUND",
          `Writable repository '${repoId}' was not found in this workspace`,
        );
      }
    }
  }

  for (const refId of referenceRepositoryIds) {
    const refRepo = params.activeRepositories.get(refId);
    if (!refRepo || refRepo.archivedAt !== null) {
      throw new EnvironmentValidationError(
        "NOT_FOUND",
        `Reference repository '${refId}' was not found in this workspace`,
      );
    }
  }

  // Reject overlapping paths (e.g. a parent folder combined with one of its own child repos)
  // at save time so users cannot save an environment that will always fail at use time.
  if (params.activeRepositoryPaths && runtimeKind !== "scratch") {
    const writablePathEntries: Array<{ readonly repoId: string; readonly p: string }> = [];
    for (const wid of writableRepositoryIds) {
      for (const p of params.activeRepositoryPaths.get(wid) ?? []) {
        writablePathEntries.push({ repoId: wid, p });
      }
    }
    for (let i = 0; i < writablePathEntries.length; i += 1) {
      for (let j = i + 1; j < writablePathEntries.length; j += 1) {
        const a = writablePathEntries[i]!;
        const b = writablePathEntries[j]!;
        if (a.repoId === b.repoId) continue;
        if (
          a.p === b.p ||
          isPathContainedWithin(a.p, b.p) ||
          isPathContainedWithin(b.p, a.p)
        ) {
          throw new EnvironmentValidationError(
            "INVALID_ENVIRONMENT",
            "Writable repositories cannot overlap on disk (for example, attaching both a parent folder and one of its nested child repositories)",
          );
        }
      }
    }
    for (const refId of referenceRepositoryIds) {
      for (const refPath of params.activeRepositoryPaths.get(refId) ?? []) {
        for (const w of writablePathEntries) {
          if (
            refPath === w.p ||
            isPathContainedWithin(refPath, w.p) ||
            isPathContainedWithin(w.p, refPath)
          ) {
            throw new EnvironmentValidationError(
              "INVALID_ENVIRONMENT",
              "Reference repositories cannot overlap writable repositories or folders on disk",
            );
          }
        }
      }
    }
  }

  const isReadOnlyOnly =
    runtimeKind === "scratch" ||
    (runtimeKind === "local-folder" && writableRepositoryIds.length === 0);

  let defaultLocalApprovalMode: "standard" | "accept-edits" = "standard";
  if (
    params.defaultLocalApprovalMode !== undefined &&
    params.defaultLocalApprovalMode !== null
  ) {
    if (
      typeof params.defaultLocalApprovalMode !== "string" ||
      !VALID_DEFAULT_APPROVAL_MODES.has(
        params.defaultLocalApprovalMode as "standard" | "accept-edits",
      )
    ) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "defaultLocalApprovalMode must be 'standard' or 'accept-edits' (never 'full-access')",
      );
    }
    defaultLocalApprovalMode = params.defaultLocalApprovalMode as
      | "standard"
      | "accept-edits";
  }

  let maxLocalApprovalMode: LocalApprovalMode = isReadOnlyOnly
    ? "standard"
    : "full-access";
  if (
    params.maxLocalApprovalMode !== undefined &&
    params.maxLocalApprovalMode !== null
  ) {
    if (
      typeof params.maxLocalApprovalMode !== "string" ||
      !VALID_LOCAL_APPROVAL_MODES.has(
        params.maxLocalApprovalMode as LocalApprovalMode,
      )
    ) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        `Invalid maxLocalApprovalMode '${String(params.maxLocalApprovalMode)}'`,
      );
    }
    maxLocalApprovalMode = params.maxLocalApprovalMode as LocalApprovalMode;
  }

  if (isReadOnlyOnly) {
    if (defaultLocalApprovalMode !== "standard") {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "Read-only and scratch environments require defaultLocalApprovalMode 'standard'",
      );
    }
    if (maxLocalApprovalMode !== "standard") {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "Read-only and scratch environments require maxLocalApprovalMode 'standard'",
      );
    }
  }

  if (
    LOCAL_APPROVAL_MODE_RANK[defaultLocalApprovalMode] >
    LOCAL_APPROVAL_MODE_RANK[maxLocalApprovalMode]
  ) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `defaultLocalApprovalMode '${defaultLocalApprovalMode}' exceeds maxLocalApprovalMode '${maxLocalApprovalMode}'`,
    );
  }

  return {
    name,
    description,
    runtimeKind,
    primaryRepositoryId,
    writableRepositoryIds,
    referenceRepositoryIds,
    defaultLocalApprovalMode,
    maxLocalApprovalMode,
    workspaceAuthorityOverride,
  };
}

/**
 * ADR 0101 §6: Unattended scheduled automations remain strictly single-primary,
 * read-only, or business-data-only. Multi-writable and parent-folder worktree
 * environments fail closed so unattended runs never silently run against only
 * the first repository or expand write consent.
 */
export function isAutomationSupportedEnvironment(
  env: WorkspaceEnvironment,
  activeRepositories?: ReadonlyMap<string, WorkspaceRepository>,
): { readonly supported: true } | { readonly supported: false; readonly reason: string } {
  const writableIds = getEnvironmentWritableRepositoryIds(env);
  if (writableIds.length > 1) {
    return {
      supported: false,
      reason: `Environment '${env.name}' has ${writableIds.length} writable repositories. Unattended automations only support single-repository, read-only, or business-data-only environments.`,
    };
  }
  if (env.runtimeKind === "git-worktree" && writableIds.length === 1) {
    if (activeRepositories) {
      const repo = activeRepositories.get(writableIds[0]!);
      if (!repo) {
        return {
          supported: false,
          reason: `Environment '${env.name}' references an unavailable repository ('${writableIds[0]!}'). Unattended automations fail closed when repository metadata cannot be verified.`,
        };
      }
      if (repo.kind === "folder") {
        return {
          supported: false,
          reason: `Environment '${env.name}' uses coordinated multi-repo worktrees for folder '${repo.name}'. Unattended automations only support single-repository, read-only, or business-data-only environments.`,
        };
      }
    }
  }
  return { supported: true };
}

const CAPABILITY_PROFILE_RANK: Readonly<Record<CapabilityProfile, number>> = {
  business: 0,
  "folder-read": 1,
  "folder-write": 2,
  "code-execution": 3,
};

export interface EffectiveAuthoritySnapshot {
  readonly environmentKind: EnvironmentKind;
  readonly capabilityProfile: CapabilityProfile;
  readonly localApprovalMode: LocalApprovalMode;
  readonly writablePaths: readonly string[];
  readonly referencePaths: readonly string[];
}

/**
 * Canonical effective-authority diff (ADR 0101 §1.2).
 * Returns true if `next` widens local execution authority compared to `current`
 * in ANY dimension: newly writable paths, reference->writable promotions,
 * newly attached reference paths, broader capability profile, broader approval
 * mode, or switching from workspace-only / worktree isolation to direct checkouts.
 */
export function compareEffectiveEnvironmentAuthority(
  current: EffectiveAuthoritySnapshot,
  next: EffectiveAuthoritySnapshot,
): {
  readonly isEscalation: boolean;
  readonly reasons: readonly string[];
} {
  const reasons: string[] = [];
  if (
    CAPABILITY_PROFILE_RANK[next.capabilityProfile] >
    CAPABILITY_PROFILE_RANK[current.capabilityProfile]
  ) {
    reasons.push(
      `capability profile widened (${current.capabilityProfile} -> ${next.capabilityProfile})`,
    );
  }
  if (
    LOCAL_APPROVAL_MODE_RANK[next.localApprovalMode] >
    LOCAL_APPROVAL_MODE_RANK[current.localApprovalMode]
  ) {
    reasons.push(
      `approval mode widened (${current.localApprovalMode} -> ${next.localApprovalMode})`,
    );
  }
  if (
    current.environmentKind === "workspace-only" &&
    next.environmentKind !== "workspace-only"
  ) {
    reasons.push("local filesystem attached");
  }
  if (
    current.environmentKind === "git-worktree" &&
    next.environmentKind === "granted-folder" &&
    next.writablePaths.length > 0
  ) {
    reasons.push("switched from isolated worktree to direct checkout");
  }
  const currentWritable = new Set(current.writablePaths);
  const currentRef = new Set(current.referencePaths);
  for (const p of next.writablePaths) {
    if (!currentWritable.has(p)) {
      reasons.push(
        currentRef.has(p)
          ? `promoted read-only repository to writable (${p})`
          : `added writable path (${p})`,
      );
    }
  }
  for (const p of next.referencePaths) {
    if (!currentRef.has(p) && !currentWritable.has(p)) {
      reasons.push(`added reference path (${p})`);
    }
  }
  return {
    isEscalation: reasons.length > 0,
    reasons,
  };
}

export function clampUnattendedApprovalMode(
  maxMode: LocalApprovalMode,
): "standard" | "accept-edits" {
  return maxMode === "standard" ? "standard" : "accept-edits";
}

export function assertLocalApprovalWithinEnvironmentCeiling(
  env: WorkspaceEnvironment,
  requestedMode: LocalApprovalMode | undefined,
): void {
  const effective = requestedMode ?? "standard";
  if (
    LOCAL_APPROVAL_MODE_RANK[effective] >
    LOCAL_APPROVAL_MODE_RANK[env.maxLocalApprovalMode]
  ) {
    throw new EnvironmentValidationError(
      "POLICY_DENIED",
      `Local approval mode '${effective}' exceeds environment '${env.name}' ceiling '${env.maxLocalApprovalMode}'`,
    );
  }
}

const STRICTNESS_RANK: Readonly<Record<TierDecision, number>> = {
  allow: 0,
  confirm: 1,
  deny: 2,
};

export function applyEnvironmentAuthorityOverride(
  base: WorkspaceAuthority,
  override: WorkspaceAuthorityPolicy | null | undefined,
): WorkspaceAuthority {
  if (!override) return base;
  const tighten = (
    current: TierDecision,
    candidate: TierDecision | undefined,
  ): TierDecision => {
    if (!candidate) return current;
    return (STRICTNESS_RANK[candidate] ?? 0) >= (STRICTNESS_RANK[current] ?? 0)
      ? candidate
      : current;
  };
  return {
    read: tighten(base.read, override.read),
    internal_write: tighten(base.internal_write, override.internal_write),
    external_effect: tighten(base.external_effect, override.external_effect),
    destructive: tighten(base.destructive, override.destructive),
    admin: tighten(base.admin, override.admin),
  };
}

export function assertThreadSelectionCompatibleWithEnvironment(params: {
  readonly env: WorkspaceEnvironment;
  readonly environmentKind: EnvironmentKind;
  readonly primaryRepositoryId: string | null;
  readonly writableRepositoryIds?: readonly string[];
  readonly referenceRepositoryIds: readonly string[];
}): void {
  const { env, environmentKind, primaryRepositoryId, referenceRepositoryIds } =
    params;
  const expectedWritable = getEnvironmentWritableRepositoryIds(env);
  const selectedWritable =
    params.writableRepositoryIds !== undefined
      ? params.writableRepositoryIds
      : primaryRepositoryId
        ? [primaryRepositoryId]
        : [];

  if (env.runtimeKind === "scratch") {
    if (
      environmentKind !== "workspace-only" ||
      selectedWritable.length > 0 ||
      primaryRepositoryId !== null ||
      referenceRepositoryIds.length > 0
    ) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        `Environment '${env.name}' is business-data-only and cannot attach local repositories`,
      );
    }
    return;
  }
  if (environmentKind === "workspace-only") {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Environment '${env.name}' requires its configured local repositories`,
    );
  }
  if (
    env.source === "custom" &&
    env.runtimeKind === "git-worktree" &&
    environmentKind !== "git-worktree"
  ) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Environment '${env.name}' requires isolated Git worktrees and cannot silently run against direct checkouts`,
    );
  }
  if ((env.primaryRepositoryId ?? null) !== (primaryRepositoryId ?? null)) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Selected primary repository does not match environment '${env.name}'`,
    );
  }
  const expectedWritableSet = new Set(expectedWritable);
  if (
    expectedWritableSet.size !== selectedWritable.length ||
    selectedWritable.some((id) => !expectedWritableSet.has(id))
  ) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Selected writable repositories do not match environment '${env.name}'`,
    );
  }
  const expectedRefs = new Set(env.referenceRepositoryIds);
  if (
    expectedRefs.size !== referenceRepositoryIds.length ||
    referenceRepositoryIds.some((id) => !expectedRefs.has(id))
  ) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Selected reference repositories do not match environment '${env.name}'`,
    );
  }
}

export function buildDraftSelectionForEnvironment(
  env: WorkspaceEnvironment,
): DraftEnvironmentSelection {
  if (env.runtimeKind === "scratch") {
    return {
      mode: "workspace",
      environmentId: env.id,
      primaryRepositoryId: null,
      writableRepositoryIds: [],
      worktree: false,
      referenceRepositoryIds: [],
    };
  }
  const writableIds = [...getEnvironmentWritableRepositoryIds(env)];
  return {
    mode: "repos",
    environmentId: env.id,
    primaryRepositoryId: env.primaryRepositoryId ?? writableIds[0] ?? null,
    writableRepositoryIds: writableIds,
    worktree: env.runtimeKind === "git-worktree",
    referenceRepositoryIds: [...env.referenceRepositoryIds],
  };
}
