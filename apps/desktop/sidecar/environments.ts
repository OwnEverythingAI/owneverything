import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  LOCAL_APPROVAL_MODE_RANK,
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
  return {
    id: makeAutoRepoEnvironmentId(repository.id),
    workspaceConnectionId: repository.workspaceConnectionId,
    memberId: params.memberId,
    source: "repo",
    name: repository.name,
    description: isGit
      ? "Isolated Git worktree for this repository"
      : "Local folder checkout",
    runtimeKind: isGit ? "git-worktree" : "local-folder",
    primaryRepositoryId: repository.id,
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
  readonly referenceRepositoryIds?: unknown;
  readonly defaultLocalApprovalMode?: unknown;
  readonly maxLocalApprovalMode?: unknown;
  readonly workspaceAuthorityOverride?: unknown;
  readonly activeRepositories: ReadonlyMap<string, WorkspaceRepository>;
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
      if (primaryRepositoryId && trimmed === primaryRepositoryId) {
        throw new EnvironmentValidationError(
          "INVALID_ENVIRONMENT",
          "Primary repository cannot also be attached as a reference repository",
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
    if (primaryRepositoryId !== null || referenceRepositoryIds.length > 0) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "Scratch environments cannot attach primary or reference repositories",
      );
    }
  } else if (runtimeKind === "git-worktree") {
    if (!primaryRepositoryId) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "Git worktree environments require a primary Git repository",
      );
    }
    const primaryRepo = params.activeRepositories.get(primaryRepositoryId);
    if (!primaryRepo || primaryRepo.archivedAt !== null) {
      throw new EnvironmentValidationError(
        "NOT_FOUND",
        `Primary repository '${primaryRepositoryId}' was not found in this workspace`,
      );
    }
    if (primaryRepo.kind !== "git") {
      throw new EnvironmentValidationError(
        "NOT_A_GIT_REPO",
        `Primary repository '${primaryRepo.name}' is not a Git repository`,
      );
    }
  } else {
    // local-folder
    if (!primaryRepositoryId && referenceRepositoryIds.length === 0) {
      throw new EnvironmentValidationError(
        "INVALID_ENVIRONMENT",
        "Local folder environments require a primary repository or at least one reference repository",
      );
    }
    if (primaryRepositoryId) {
      const primaryRepo = params.activeRepositories.get(primaryRepositoryId);
      if (!primaryRepo || primaryRepo.archivedAt !== null) {
        throw new EnvironmentValidationError(
          "NOT_FOUND",
          `Primary repository '${primaryRepositoryId}' was not found in this workspace`,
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

  const isReadOnlyOnly =
    runtimeKind === "scratch" ||
    (runtimeKind === "local-folder" && primaryRepositoryId === null);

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
    referenceRepositoryIds,
    defaultLocalApprovalMode,
    maxLocalApprovalMode,
    workspaceAuthorityOverride,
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
  readonly referenceRepositoryIds: readonly string[];
}): void {
  const { env, environmentKind, primaryRepositoryId, referenceRepositoryIds } =
    params;
  if (env.runtimeKind === "scratch") {
    if (
      environmentKind !== "workspace-only" ||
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
  if ((env.primaryRepositoryId ?? null) !== (primaryRepositoryId ?? null)) {
    throw new EnvironmentValidationError(
      "INVALID_ENVIRONMENT",
      `Selected primary repository does not match environment '${env.name}'`,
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
      worktree: false,
      referenceRepositoryIds: [],
    };
  }
  return {
    mode: "repos",
    environmentId: env.id,
    primaryRepositoryId: env.primaryRepositoryId,
    worktree: env.runtimeKind === "git-worktree",
    referenceRepositoryIds: [...env.referenceRepositoryIds],
  };
}
