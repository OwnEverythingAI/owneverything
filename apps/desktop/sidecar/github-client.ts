import { randomUUID } from "node:crypto";
import type {
  DiscoverGitHubInstallationRepositoriesResult,
  GitHubInstallation,
  GitHubRepository,
  ScmInstallationRepository,
  SyncGitHubPullRequestsResult,
} from "@owneverything/contracts";
import { SidecarRpcError } from "./thread-host.ts";
import type {
  DesktopGitHubConnectStartResult,
  DesktopGitHubDiscoveredRepositoryItem,
  DesktopGitHubInstallationSummary,
  DesktopGitHubPrBadge,
  DesktopGitHubRepositoryItem,
  DesktopGitHubStatusResult,
  DesktopGitHubSyncThreadPrResult,
  ThreadRpcContractMap,
  WorkspaceConnection,
  WorkspaceRepositoryWithCheckout,
} from "./types.ts";
import {
  WorkspaceActionError,
  type WorkspaceClient,
  isUnsupportedActionError,
  normalizeWorkspaceOrigin,
} from "./workspace-client.ts";

export interface ThreadGitContext {
  readonly workspaceConnectionId: string;
  readonly rootId?: string | null;
  readonly repositoryId: string | null;
  readonly scmHost?: string | null;
  readonly externalRepoFullName: string | null;
  readonly headRef: string | null;
}

export interface ThreadGitContextOptions {
  readonly environmentRevisionId?: string | undefined;
  readonly rootId?: string | undefined;
  readonly repositoryId?: string | undefined;
}

export interface DesktopGitHubClientDeps {
  readonly getConnection: (
    workspaceConnectionId: string,
  ) => Pick<
    WorkspaceConnection,
    "id" | "kind" | "baseUrl" | "status" | "memberRole"
  > | null | undefined;
  readonly getClient: (
    workspaceConnectionId: string,
  ) => Pick<WorkspaceClient, "callAction" | "origin"> | null | undefined;
  readonly listLocalRepositories?: (
    workspaceConnectionId: string,
  ) => Promise<readonly WorkspaceRepositoryWithCheckout[]>;
  readonly getEnabledApps?: (
    workspaceConnectionId: string,
  ) => Promise<readonly string[] | null> | readonly string[] | null;
  readonly getThreadGitContext?: (
    threadId: string,
    workspaceConnectionId: string,
    options?: ThreadGitContextOptions,
  ) => Promise<ThreadGitContext | null> | ThreadGitContext | null;
  readonly now?: () => string;
}

const DEFAULT_RETURN_PATH = "/github?view=repositories";

function sanitizeReturnPath(raw: string | undefined): string {
  if (!raw || typeof raw !== "string") return DEFAULT_RETURN_PATH;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return DEFAULT_RETURN_PATH;
  }
  if (
    trimmed.includes("\\") ||
    trimmed.includes("://") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return DEFAULT_RETURN_PATH;
  }
  try {
    const parsed = new URL(trimmed, "https://example.invalid");
    if (parsed.origin !== "https://example.invalid") {
      return DEFAULT_RETURN_PATH;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return DEFAULT_RETURN_PATH;
  }
}

function isModuleDisabledError(err: unknown): boolean {
  if (isUnsupportedActionError(err)) {
    return true;
  }
  if (err instanceof WorkspaceActionError) {
    if (
      err.status === 403 &&
      /module.*not.*(enabled|installed)|github.*disabled|app.*not enabled/i.test(
        err.message,
      )
    ) {
      return true;
    }
    return /module.*not.*(enabled|installed)|plugin.*not.*enabled|unknown action/i.test(
      err.message,
    );
  }
  if (err instanceof Error) {
    return /module.*not.*(enabled|installed)|plugin.*not.*enabled|unknown action/i.test(
      err.message,
    );
  }
  return false;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new SidecarRpcError("INVALID_ARGUMENT", `${field} is required`);
  }
  return value.trim();
}

function normalizeInstallationSummary(
  raw: GitHubInstallation,
): DesktopGitHubInstallationSummary {
  return {
    id: raw.id,
    githubInstallationId: raw.githubInstallationId,
    accountLogin: raw.accountLogin ?? null,
    accountType: raw.accountType ?? null,
    repositorySelection: raw.repositorySelection,
    suspendedAt: raw.suspendedAt ?? null,
    version: raw.version,
  };
}

function matchLocalRepository(
  remote: GitHubRepository,
  localRepos: readonly WorkspaceRepositoryWithCheckout[],
): WorkspaceRepositoryWithCheckout | null {
  const targetFullName = `${remote.owner}/${remote.name}`.toLowerCase();
  const targetRemote = `github.com/${targetFullName}`;

  for (const entry of localRepos) {
    const repo = entry.repository;
    if (repo.scmHost && repo.scmHost.trim().toLowerCase() !== "github.com") {
      continue;
    }
    if (
      repo.externalRepoId &&
      remote.externalId &&
      repo.externalRepoId === remote.externalId
    ) {
      return entry;
    }
    if (repo.externalRepoFullName?.toLowerCase() === targetFullName) {
      return entry;
    }
    if (repo.normalizedRemoteUrl?.toLowerCase() === targetRemote) {
      return entry;
    }
  }
  return null;
}

function mapRepositoryItem(
  remote: GitHubRepository,
  localRepos: readonly WorkspaceRepositoryWithCheckout[],
): DesktopGitHubRepositoryItem {
  const matched = matchLocalRepository(remote, localRepos);
  const checkout = matched
    ? (matched.activeCheckout ??
      matched.checkouts.find((c) => c.validationState === "valid") ??
      matched.checkouts[0] ??
      null)
    : null;
  const fullName = `${remote.owner}/${remote.name}`;
  return {
    id: remote.id,
    owner: remote.owner,
    name: remote.name,
    fullName,
    enabled: remote.enabled,
    autoLink: remote.autoLink,
    installationId: remote.installationId ?? null,
    externalId: remote.externalId ?? null,
    version: remote.version,
    matchedLocalRepositoryId: matched?.repository.id ?? null,
    matchedLocalCheckoutPath: checkout?.canonicalPath ?? null,
    cloneUrlHttps: `https://github.com/${fullName}.git`,
  };
}

export class DesktopGitHubClient {
  readonly #deps: DesktopGitHubClientDeps;
  readonly #syncEnabledByWorkspace = new Map<string, boolean>();
  readonly #now: () => string;

  constructor(deps: DesktopGitHubClientDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date().toISOString());
  }

  clearWorkspaceState(workspaceConnectionId: string): void {
    this.#syncEnabledByWorkspace.delete(workspaceConnectionId);
  }

  async #checkAvailability(workspaceConnectionId: string): Promise<
    | {
        readonly ok: true;
        readonly conn: NonNullable<ReturnType<DesktopGitHubClientDeps["getConnection"]>>;
        readonly client: NonNullable<ReturnType<DesktopGitHubClientDeps["getClient"]>>;
      }
    | {
        readonly ok: false;
        readonly result: DesktopGitHubStatusResult;
      }
  > {
    const conn = this.#deps.getConnection(workspaceConnectionId);
    if (!conn) {
      return {
        ok: false,
        result: {
          workspaceConnectionId,
          available: false,
          mode: "offline",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message: "Workspace connection is unavailable.",
        },
      };
    }

    if (conn.kind === "local") {
      return {
        ok: false,
        result: {
          workspaceConnectionId,
          available: false,
          mode: "local",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message:
            "GitHub App sync is available in paired Cloud / self-hosted workspaces. Local folders and Git work without it.",
        },
      };
    }

    if (this.#deps.getEnabledApps) {
      const apps = await Promise.resolve(
        this.#deps.getEnabledApps(workspaceConnectionId),
      ).catch(() => null);
      if (Array.isArray(apps) && !apps.includes("github")) {
        return {
          ok: false,
          result: {
            workspaceConnectionId,
            available: false,
            mode: "module_disabled",
            connected: false,
            syncEnabled: false,
            installation: null,
            repositories: [],
            message:
              "GitHub module is not enabled on this workspace. Local folders and Git work without it.",
          },
        };
      }
    }

    const client = this.#deps.getClient(workspaceConnectionId);
    if (!client || conn.status !== "connected") {
      return {
        ok: false,
        result: {
          workspaceConnectionId,
          available: false,
          mode: "offline",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message:
            "Connect to this workspace to check or manage its GitHub App installation.",
        },
      };
    }

    return { ok: true, conn, client };
  }

  async getStatus(
    params: ThreadRpcContractMap["github.status"]["params"],
  ): Promise<DesktopGitHubStatusResult> {
    const workspaceConnectionId = requireNonEmpty(
      params?.workspaceConnectionId,
      "workspaceConnectionId",
    );
    const gate = await this.#checkAvailability(workspaceConnectionId);
    if (!gate.ok) {
      return gate.result;
    }

    let rawInstallations: GitHubInstallation[];
    let rawRepositories: GitHubRepository[];
    try {
      const [instRes, repoRes] = await Promise.all([
        gate.client.callAction<GitHubInstallation[]>(
          "github.installation.list",
          {},
        ),
        gate.client.callAction<GitHubRepository[]>(
          "github.repository.list",
          {},
        ),
      ]);
      rawInstallations = Array.isArray(instRes) ? instRes : [];
      rawRepositories = Array.isArray(repoRes) ? repoRes : [];
    } catch (err) {
      if (isModuleDisabledError(err)) {
        return {
          workspaceConnectionId,
          available: false,
          mode: "module_disabled",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message:
            "GitHub module is not enabled on this workspace. Local folders and Git work without it.",
        };
      }
      throw err;
    }

    const localRepos = this.#deps.listLocalRepositories
      ? await this.#deps
          .listLocalRepositories(workspaceConnectionId)
          .catch(() => [] as WorkspaceRepositoryWithCheckout[])
      : [];

    const activeInstallation =
      rawInstallations.find((inst) => !inst.suspendedAt) ??
      rawInstallations[0] ??
      null;
    const connected = activeInstallation !== null;
    const remoteSyncEnabled =
      activeInstallation &&
      typeof activeInstallation.syncPrsEnabled === "boolean"
        ? activeInstallation.syncPrsEnabled
        : null;
    if (remoteSyncEnabled !== null) {
      this.#syncEnabledByWorkspace.set(workspaceConnectionId, remoteSyncEnabled);
    }
    const syncEnabled = connected
      ? (remoteSyncEnabled ??
        this.#syncEnabledByWorkspace.get(workspaceConnectionId) ??
        true)
      : false;

    const scopedRepositories = activeInstallation
      ? rawRepositories.filter(
          (repo) => repo.installationId === activeInstallation.id,
        )
      : [];
    const repositories = scopedRepositories.map((repo) =>
      mapRepositoryItem(repo, localRepos),
    );

    return {
      workspaceConnectionId,
      available: true,
      mode: connected ? "connected" : "disconnected",
      connected,
      syncEnabled,
      installation: activeInstallation
        ? normalizeInstallationSummary(activeInstallation)
        : null,
      repositories,
      message: null,
    };
  }

  async connectStart(
    params: ThreadRpcContractMap["github.connectStart"]["params"],
  ): Promise<DesktopGitHubConnectStartResult> {
    const workspaceConnectionId = requireNonEmpty(
      params?.workspaceConnectionId,
      "workspaceConnectionId",
    );
    const conn = this.#deps.getConnection(workspaceConnectionId);
    if (!conn) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        `Workspace connection '${workspaceConnectionId}' is not configured`,
      );
    }
    if (conn.kind === "local") {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "GitHub App sync is only available in paired Cloud / self-hosted workspaces.",
      );
    }
    if (this.#deps.getEnabledApps) {
      const apps = await Promise.resolve(
        this.#deps.getEnabledApps(workspaceConnectionId),
      ).catch(() => null);
      if (Array.isArray(apps) && !apps.includes("github")) {
        throw new SidecarRpcError(
          "UNSUPPORTED_ACTION",
          "GitHub module is not enabled on this workspace.",
        );
      }
    }

    const origin = normalizeWorkspaceOrigin(conn.baseUrl);
    const returnTo = sanitizeReturnPath(params.returnTo);
    const url = new URL("/api/github/app/start", origin);
    if (returnTo !== DEFAULT_RETURN_PATH) {
      url.searchParams.set("returnTo", returnTo);
    }

    return {
      workspaceConnectionId,
      connectUrl: url.toString(),
      returnTo,
    };
  }

  async selectRepos(
    params: ThreadRpcContractMap["github.selectRepos"]["params"],
  ): Promise<DesktopGitHubStatusResult> {
    const workspaceConnectionId = requireNonEmpty(
      params?.workspaceConnectionId,
      "workspaceConnectionId",
    );

    const gate = await this.#checkAvailability(workspaceConnectionId);
    if (!gate.ok) {
      throw new SidecarRpcError(
        gate.result.mode === "local"
          ? "INVALID_ENVIRONMENT"
          : "UNSUPPORTED_ACTION",
        gate.result.message ?? "GitHub App is unavailable in this workspace",
      );
    }

    let installationId =
      typeof params.installationId === "string" && params.installationId.trim()
        ? params.installationId.trim()
        : "";
    let expectedVersion = params.expectedVersion;

    if (!installationId || expectedVersion === undefined) {
      const insts = await gate.client.callAction<GitHubInstallation[]>(
        "github.installation.list",
        {},
      );
      const list = Array.isArray(insts) ? insts : [];
      const target = installationId
        ? list.find((i) => i.id === installationId)
        : (list.find((i) => !i.suspendedAt) ?? list[0]);
      if (!target) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          installationId
            ? `GitHub App installation '${installationId}' was not found`
            : "GitHub App is not connected in this workspace",
        );
      }
      installationId = target.id;
      if (expectedVersion === undefined) {
        expectedVersion = target.version;
      }
    }

    if (
      typeof expectedVersion !== "number" ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 1
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "expectedVersion must be a positive integer",
      );
    }

    const hasDeltas =
      params.addRepositoryIds !== undefined ||
      params.removeRepositoryIds !== undefined;

    await gate.client.callAction(
      "github.installation.selectRepositories",
      {
        id: installationId,
        expectedVersion,
        ...(params.repositorySelection !== undefined
          ? { repositorySelection: params.repositorySelection }
          : {}),
        ...(params.addRepositoryIds !== undefined
          ? { addRepositoryIds: [...params.addRepositoryIds] }
          : {}),
        ...(params.removeRepositoryIds !== undefined
          ? { removeRepositoryIds: [...params.removeRepositoryIds] }
          : {}),
        ...(params.externalIds !== undefined && !hasDeltas
          ? { externalIds: [...params.externalIds] }
          : {}),
        ...(params.autoLink !== undefined
          ? { autoLink: params.autoLink }
          : {}),
      },
      randomUUID(),
    );

    return this.getStatus({ workspaceConnectionId });
  }

  async setSync(
    params: ThreadRpcContractMap["github.setSync"]["params"],
  ): Promise<DesktopGitHubStatusResult> {
    const workspaceConnectionId = requireNonEmpty(
      params?.workspaceConnectionId,
      "workspaceConnectionId",
    );
    if (typeof params?.syncEnabled !== "boolean") {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "syncEnabled must be a boolean",
      );
    }
    this.#syncEnabledByWorkspace.set(workspaceConnectionId, params.syncEnabled);
    const gate = await this.#checkAvailability(workspaceConnectionId);
    if (gate.ok) {
      try {
        const insts = await gate.client.callAction<GitHubInstallation[]>(
          "github.installation.list",
          {},
        );
        const active =
          (Array.isArray(insts)
            ? (insts.find((i) => !i.suspendedAt) ?? insts[0])
            : null) ?? null;
        if (active) {
          await gate.client.callAction(
            "github.installation.setSync",
            {
              id: active.id,
              syncPrsEnabled: params.syncEnabled,
              expectedVersion: active.version,
            },
            randomUUID(),
          );
        }
      } catch (err) {
        if (!isModuleDisabledError(err)) {
          throw err;
        }
      }
    }
    return this.getStatus({ workspaceConnectionId });
  }

  async discover(
    params: ThreadRpcContractMap["github.discover"]["params"],
  ): Promise<DesktopGitHubStatusResult> {
    const workspaceConnectionId = requireNonEmpty(
      params?.workspaceConnectionId,
      "workspaceConnectionId",
    );
    const gate = await this.#checkAvailability(workspaceConnectionId);
    if (!gate.ok) {
      return gate.result;
    }

    const baseStatus = await this.getStatus({ workspaceConnectionId });
    if (!baseStatus.available) {
      return baseStatus;
    }
    const targetInstallationId =
      typeof params.installationId === "string" && params.installationId.trim()
        ? params.installationId.trim()
        : baseStatus.installation?.id ?? null;
    if (!targetInstallationId) {
      return baseStatus;
    }

    const rawLimit =
      typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(100, Math.floor(params.limit)))
        : 100;
    const rawCursor =
      typeof params.cursor === "string" && params.cursor.trim()
        ? params.cursor.trim()
        : undefined;

    let discoverRes: DiscoverGitHubInstallationRepositoriesResult;
    try {
      discoverRes =
        await gate.client.callAction<DiscoverGitHubInstallationRepositoriesResult>(
          "github.installation.discover",
          {
            id: targetInstallationId,
            ...(rawCursor !== undefined ? { cursor: rawCursor } : {}),
            limit: rawLimit,
          },
          randomUUID(),
        );
    } catch (err) {
      if (isModuleDisabledError(err)) {
        return {
          workspaceConnectionId,
          available: false,
          mode: "module_disabled",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message:
            "GitHub module is not enabled on this workspace. Local folders and Git work without it.",
        };
      }
      throw err;
    }

    // Re-check active installation after discover to prevent race/mixing if active installation changed mid-flight
    const postInsts = await gate.client.callAction<GitHubInstallation[]>(
      "github.installation.list",
      {},
    );
    if (!Array.isArray(postInsts)) {
      throw new SidecarRpcError(
        "CONFLICT",
        "Active GitHub installation could not be verified after discovery",
      );
    }
    const freshActive =
      postInsts.find((inst) => !inst.suspendedAt) ?? postInsts[0] ?? null;
    if (!freshActive || freshActive.id !== targetInstallationId) {
      throw new SidecarRpcError(
        "CONFLICT",
        "Active GitHub installation changed during discovery",
      );
    }
    const confirmedInstallation = normalizeInstallationSummary(freshActive);

    const localRepos = this.#deps.listLocalRepositories
      ? await this.#deps
          .listLocalRepositories(workspaceConnectionId)
          .catch(() => [] as WorkspaceRepositoryWithCheckout[])
      : [];

    const scopedBaseRepos = baseStatus.repositories.filter(
      (r) => r.installationId === targetInstallationId,
    );
    const existingByExternalId = new Map<string, DesktopGitHubRepositoryItem>();
    const existingByFullName = new Map<string, DesktopGitHubRepositoryItem>();
    for (const repo of scopedBaseRepos) {
      if (repo.externalId) existingByExternalId.set(repo.externalId, repo);
      existingByFullName.set(repo.fullName.toLowerCase(), repo);
    }

    const rawDiscovered: readonly ScmInstallationRepository[] = Array.isArray(
      discoverRes?.repositories,
    )
      ? discoverRes.repositories
      : [];
    const discoveredRepositories: DesktopGitHubDiscoveredRepositoryItem[] = [];
    const mergedRepos: DesktopGitHubRepositoryItem[] = [...scopedBaseRepos];

    for (const d of rawDiscovered) {
      const existing =
        existingByExternalId.get(d.externalId) ??
        existingByFullName.get(d.fullName.toLowerCase());
      const matched = matchLocalRepository(
        {
          id: existing?.id ?? d.externalId,
          owner: d.owner,
          name: d.name,
          hookId: null,
          enabled: existing?.enabled ?? false,
          autoLink: existing?.autoLink ?? true,
          installationId: targetInstallationId,
          externalId: d.externalId,
          installationAvailable: true,
          workspaceSelected: existing?.enabled ?? false,
          version: existing?.version ?? 1,
        },
        localRepos,
      );
      const checkout = matched
        ? (matched.activeCheckout ??
          matched.checkouts.find((c) => c.validationState === "valid") ??
          matched.checkouts[0] ??
          null)
        : null;
      const enabled = existing ? existing.enabled : false;
      const matchedRepoId =
        existing?.matchedLocalRepositoryId ?? matched?.repository.id ?? null;
      const matchedCheckoutPath =
        existing?.matchedLocalCheckoutPath ?? checkout?.canonicalPath ?? null;

      discoveredRepositories.push({
        externalId: d.externalId,
        owner: d.owner,
        name: d.name,
        fullName: d.fullName,
        defaultBranch: d.defaultBranch ?? null,
        isPrivate: d.isPrivate,
        cloneUrlHttps: d.cloneUrlHttps,
        enabled,
        matchedLocalRepositoryId: matchedRepoId,
        matchedLocalCheckoutPath: matchedCheckoutPath,
      });

      if (!existing) {
        mergedRepos.push({
          id: `discovered:${d.externalId}`,
          owner: d.owner,
          name: d.name,
          fullName: d.fullName,
          enabled: false,
          autoLink: true,
          installationId: targetInstallationId,
          externalId: d.externalId,
          version: 1,
          matchedLocalRepositoryId: matchedRepoId,
          matchedLocalCheckoutPath: matchedCheckoutPath,
          cloneUrlHttps: d.cloneUrlHttps,
        });
      }
    }

    return {
      ...baseStatus,
      installation: confirmedInstallation,
      repositories: mergedRepos,
      discoveredRepositories,
      nextCursor: discoverRes?.nextCursor ?? null,
      totalCount: discoverRes?.totalCount ?? discoveredRepositories.length,
    };
  }

  async disconnect(
    params: ThreadRpcContractMap["github.disconnect"]["params"],
  ): Promise<DesktopGitHubStatusResult> {
    const workspaceConnectionId = requireNonEmpty(
      params?.workspaceConnectionId,
      "workspaceConnectionId",
    );
    const installationId = requireNonEmpty(
      params?.installationId,
      "installationId",
    );
    if (
      typeof params.expectedVersion !== "number" ||
      !Number.isInteger(params.expectedVersion) ||
      params.expectedVersion < 1
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "expectedVersion must be a positive integer",
      );
    }

    const gate = await this.#checkAvailability(workspaceConnectionId);
    if (!gate.ok) {
      throw new SidecarRpcError(
        gate.result.mode === "local"
          ? "INVALID_ENVIRONMENT"
          : "UNSUPPORTED_ACTION",
        gate.result.message ?? "GitHub App is unavailable in this workspace",
      );
    }

    await gate.client.callAction(
      "github.installation.disconnect",
      {
        id: installationId,
        expectedVersion: params.expectedVersion,
      },
      randomUUID(),
    );

    this.#syncEnabledByWorkspace.delete(workspaceConnectionId);
    return this.getStatus({ workspaceConnectionId });
  }

  async syncThreadPr(
    params: ThreadRpcContractMap["github.syncThreadPr"]["params"],
  ): Promise<DesktopGitHubSyncThreadPrResult> {
    const workspaceConnectionId = requireNonEmpty(
      params?.workspaceConnectionId,
      "workspaceConnectionId",
    );
    const threadId = requireNonEmpty(params?.threadId, "threadId");

    const status = await this.getStatus({ workspaceConnectionId });
    if (!status.available) {
      return {
        workspaceConnectionId,
        threadId,
        repositoryId: params.repositoryId ?? null,
        headRef: params.headRef ?? null,
        syncedCount: 0,
        pullRequests: [],
        available: false,
        message: status.message,
      };
    }

    const threadCtx = this.#deps.getThreadGitContext
      ? await Promise.resolve(
          this.#deps.getThreadGitContext(threadId, workspaceConnectionId, {
            ...(params.environmentRevisionId !== undefined
              ? { environmentRevisionId: params.environmentRevisionId }
              : {}),
            ...(params.rootId !== undefined ? { rootId: params.rootId } : {}),
            ...(params.repositoryId !== undefined
              ? { repositoryId: params.repositoryId }
              : {}),
          }),
        )
      : null;

    if (this.#deps.getThreadGitContext) {
      if (!threadCtx) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Thread '${threadId}' not found or inaccessible`,
        );
      }
      if (threadCtx.workspaceConnectionId !== workspaceConnectionId) {
        throw new SidecarRpcError(
          "PRINCIPAL_MISMATCH",
          `Thread '${threadId}' does not belong to workspace '${workspaceConnectionId}'`,
        );
      }
      const requestedParamRepoId = params.repositoryId?.trim() || null;
      if (
        requestedParamRepoId &&
        threadCtx.repositoryId &&
        requestedParamRepoId !== threadCtx.repositoryId
      ) {
        // Legacy callers sometimes passed the external GitHub repository ID in
        // `repositoryId` instead of `githubRepositoryId`. Only reject when it
        // does not match the GitHub repository linked to this thread's local repo.
        const matchesExternalForThreadRepo = status.repositories.some(
          (item) =>
            item.id === requestedParamRepoId &&
            (item.matchedLocalRepositoryId === threadCtx.repositoryId ||
              (threadCtx.externalRepoFullName !== null &&
                item.fullName.toLowerCase() ===
                  threadCtx.externalRepoFullName.toLowerCase())),
        );
        if (!matchesExternalForThreadRepo) {
          throw new SidecarRpcError(
            "PRINCIPAL_MISMATCH",
            `Repository '${params.repositoryId}' does not match thread '${threadId}'`,
          );
        }
      }
    }

    if (!status.connected || !status.installation) {
      return {
        workspaceConnectionId,
        threadId,
        repositoryId: params.repositoryId ?? null,
        headRef: params.headRef ?? null,
        syncedCount: 0,
        pullRequests: [],
        available: true,
        message: "GitHub App is not connected in this workspace.",
      };
    }

    if (!status.syncEnabled) {
      return {
        workspaceConnectionId,
        threadId,
        repositoryId: params.repositoryId ?? null,
        headRef: params.headRef ?? null,
        syncedCount: 0,
        pullRequests: [],
        available: true,
        message: "PR and CI sync is turned off in Settings.",
      };
    }

    const requestedGitHubRepoId = params.githubRepositoryId?.trim() || null;
    const requestedRepoId =
      requestedGitHubRepoId ||
      params.repositoryId?.trim() ||
      threadCtx?.repositoryId ||
      null;
    const headRef = params.headRef?.trim() || threadCtx?.headRef || null;

    if (!headRef) {
      return {
        workspaceConnectionId,
        threadId,
        repositoryId: requestedRepoId,
        headRef: null,
        syncedCount: 0,
        pullRequests: [],
        available: true,
        message: "Thread does not have an active Git branch.",
      };
    }

    if (
      threadCtx?.scmHost &&
      threadCtx.scmHost.trim().toLowerCase() !== "github.com"
    ) {
      return {
        workspaceConnectionId,
        threadId,
        repositoryId: requestedRepoId,
        headRef,
        syncedCount: 0,
        pullRequests: [],
        available: true,
        message: `PR and CI sync only supports github.com repositories (got '${threadCtx.scmHost}').`,
      };
    }

    // Resolve the external GitHub repository strictly from the authorized local
    // root first (never letting an unrelated repo earlier in status.repositories win).
    let matchedRepo = null as (typeof status.repositories)[number] | null;
    if (threadCtx) {
      const localMatched = threadCtx.repositoryId
        ? status.repositories.filter(
            (item) => item.matchedLocalRepositoryId === threadCtx.repositoryId,
          )
        : [];
      const fullNameMatched =
        localMatched.length === 0 &&
        threadCtx.externalRepoFullName &&
        (!threadCtx.scmHost ||
          threadCtx.scmHost.trim().toLowerCase() === "github.com")
          ? status.repositories.filter(
              (item) =>
                item.fullName.toLowerCase() ===
                threadCtx.externalRepoFullName!.toLowerCase(),
            )
          : [];
      const authorizedCandidates =
        localMatched.length > 0 ? localMatched : fullNameMatched;

      if (requestedGitHubRepoId) {
        const explicitMatch = authorizedCandidates.find(
          (item) => item.id === requestedGitHubRepoId,
        );
        if (!explicitMatch) {
          return {
            workspaceConnectionId,
            threadId,
            repositoryId: requestedRepoId,
            headRef,
            syncedCount: 0,
            pullRequests: [],
            available: true,
            message:
              "Requested GitHub repository does not match the thread's authorized local repository.",
          };
        }
        matchedRepo = explicitMatch;
      } else if (authorizedCandidates.length === 1) {
        matchedRepo = authorizedCandidates[0]!;
      } else if (authorizedCandidates.length > 1) {
        return {
          workspaceConnectionId,
          threadId,
          repositoryId: requestedRepoId,
          headRef,
          syncedCount: 0,
          pullRequests: [],
          available: true,
          message:
            "Multiple GitHub repositories match this local repository; specify githubRepositoryId.",
        };
      }
    } else {
      if (requestedGitHubRepoId) {
        matchedRepo =
          status.repositories.find(
            (item) => item.id === requestedGitHubRepoId,
          ) ?? null;
      } else if (requestedRepoId) {
        matchedRepo =
          status.repositories.find(
            (item) =>
              item.matchedLocalRepositoryId === requestedRepoId ||
              item.id === requestedRepoId,
          ) ?? null;
      }
    }

    if (!matchedRepo || !matchedRepo.enabled || !matchedRepo.installationId) {
      return {
        workspaceConnectionId,
        threadId,
        repositoryId: requestedRepoId,
        headRef,
        syncedCount: 0,
        pullRequests: [],
        available: true,
        message:
          "Repository is not linked to an enabled GitHub App installation.",
      };
    }

    const client = this.#deps.getClient(workspaceConnectionId);
    if (!client) {
      return {
        workspaceConnectionId,
        threadId,
        repositoryId: matchedRepo.id,
        headRef,
        syncedCount: 0,
        pullRequests: [],
        available: false,
        message: "Workspace connection is offline.",
      };
    }

    const syncRes = await client.callAction<SyncGitHubPullRequestsResult>(
      "github.installation.syncPrs",
      {
        repositoryId: matchedRepo.id,
        headRef,
      },
      randomUUID(),
    );

    const syncedAt = this.#now();
    const pullRequests: DesktopGitHubPrBadge[] = (
      syncRes?.pullRequests ?? []
    ).map((pr) => ({
      repositoryId: matchedRepo.id,
      repositoryFullName: matchedRepo.fullName,
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: pr.draft,
      headRef: pr.headRef,
      headSha: pr.headSha,
      url: pr.url,
      checksConclusion: pr.checksConclusion ?? null,
      syncedAt,
    }));

    return {
      workspaceConnectionId,
      threadId,
      repositoryId: matchedRepo.id,
      headRef,
      syncedCount: syncRes?.syncedCount ?? pullRequests.length,
      pullRequests,
      available: true,
      message: null,
    };
  }
}
