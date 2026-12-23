import { useEffect, useMemo, useRef, useState } from "react";
import type { ScheduledJob } from "@owneverything/contracts";
import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  deriveAutomationCommandSpecs,
  type AutomationCommandSpec,
  type AutomationScheduleCommandSource,
  type DeviceExecutionGrant,
  type OperationState,
  type PairedRunSummary,
  type ProviderOverridesMap,
  type ScheduleDeviceAuthEvaluation,
  type ScheduledJobWithWorkspace,
  type WorkspaceEnvironment,
  type WorkspaceRepositoryWithCheckout,
} from "../types.ts";
import { CockpitIcon } from "./Rail.tsx";

export interface AutomationsViewProps {
  readonly workspaceName: string;
  readonly activeMemberId?: string | undefined;
  readonly automations: readonly ScheduledJobWithWorkspace[];
  readonly runs: readonly PairedRunSummary[];
  readonly subNavIndex: number;
  readonly operationsByKey: Readonly<Record<string, OperationState>>;
  readonly workspaceEnvironments?: readonly WorkspaceEnvironment[];
  readonly workspaceRepositories?: readonly WorkspaceRepositoryWithCheckout[];
  readonly deviceGrants?: readonly DeviceExecutionGrant[];
  readonly scheduleAuthEvaluations?:
    | Readonly<Record<string, ScheduleDeviceAuthEvaluation>>
    | undefined;
  readonly providerOverrides?: ProviderOverridesMap;
  readonly onAuthorizeAutomation?: (params: {
    readonly workspaceId: string;
    readonly memberId?: string;
    readonly schedule: ScheduledJob;
    readonly providerOverrides?: ProviderOverridesMap;
    readonly environmentId: string | null;
    readonly workingDir?: string;
  }) => Promise<unknown>;
  readonly onRevokeAutomationGrant?: (grantId: string) => Promise<unknown>;
  readonly onOpenReposSettings?: () => void;
  readonly onRefresh: () => void;
  readonly onTrigger: (workspaceId: string, scheduleId: string) => Promise<unknown>;
  readonly onPause: (
    workspaceId: string,
    scheduleId: string,
    expectedVersion: number,
  ) => Promise<unknown>;
  readonly onResume: (
    workspaceId: string,
    scheduleId: string,
    expectedVersion: number,
  ) => Promise<unknown>;
  readonly onOpenThread: (threadId: string, workspaceId: string) => void;
}

function LockIcon({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.3" />
      <path d="M5.5 7V5.3a2.5 2.5 0 0 1 5 0V7" />
    </svg>
  );
}

function WarnIcon({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.6 14 13H2z" />
      <path d="M8 6.6v3M8 11.4v.1" />
    </svg>
  );
}

function ShieldIcon({ size = 11 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.5 3.5 4.2V8c0 2.7 1.9 4.6 4.5 5.5 2.6-.9 4.5-2.8 4.5-5.5V4.2z" />
    </svg>
  );
}

function EyeIcon({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z" />
      <circle cx="8" cy="8" r="1.8" />
    </svg>
  );
}

function runStatusTone(status: string): string {
  if (status === "running" || status === "queued") return "running";
  if (status === "paused_approval") return "paused";
  if (status === "failed" || status === "uncertain" || status === "skipped_offline") {
    return "err";
  }
  if (status === "completed" || status === "succeeded") return "ok";
  return "";
}

function formatCadence(sched: ScheduledJob): string {
  if (sched.scheduleKind === "cron") {
    return `${sched.cronExpression ?? "Cron"} (${sched.timeZone})`;
  }
  return `Once at ${sched.runAt ?? "scheduled"}`;
}

function normalizeGrantPath(value: string | null | undefined): string {
  if (!value) return "";
  const trimmed = value.trim().replace(/\\/g, "/");
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

function pathIsWithinDir(childPath: string, parentDir: string): boolean {
  const child = normalizeGrantPath(childPath);
  const parent = normalizeGrantPath(parentDir);
  if (!child || !parent) return false;
  if (child === parent) return true;
  const prefix = parent === "/" ? "/" : `${parent}/`;
  return child.startsWith(prefix);
}

function isNodeBinaryIdentity(commandIdentity: string): boolean {
  const normalized = commandIdentity.trim().replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return /^node(?:\.exe)?$/i.test(base);
}

function collectRepoAllowedPaths(
  repoEntry: WorkspaceRepositoryWithCheckout | null,
): readonly string[] {
  if (!repoEntry) return [];
  const paths: string[] = [];
  const pushPath = (p: string | null | undefined) => {
    const norm = normalizeGrantPath(p);
    if (norm && !paths.includes(norm)) paths.push(norm);
  };
  pushPath(repoEntry.activeCheckout?.canonicalPath);
  for (const c of repoEntry.checkouts) {
    if (c.validationState === "valid") {
      pushPath(c.canonicalPath);
    }
  }
  const maybeExtended = repoEntry as WorkspaceRepositoryWithCheckout & {
    readonly worktrees?: readonly (
      | string
      | { readonly path?: string; readonly worktreePath?: string }
    )[];
    readonly worktreePaths?: readonly string[];
  };
  if (Array.isArray(maybeExtended.worktreePaths)) {
    for (const wp of maybeExtended.worktreePaths) {
      if (typeof wp === "string") pushPath(wp);
    }
  }
  if (Array.isArray(maybeExtended.worktrees)) {
    for (const wt of maybeExtended.worktrees) {
      if (typeof wt === "string") {
        pushPath(wt);
      } else if (wt && typeof wt === "object") {
        pushPath(wt.path ?? wt.worktreePath);
      }
    }
  }
  return paths;
}

function resolveExpectedDirsForRoots(
  specWorkingDir: string | undefined,
  primaryRoots: readonly string[],
  mainPrimaryPath: string | null,
): readonly string[] {
  const rawSpec = normalizeGrantPath(specWorkingDir);
  if (!rawSpec || rawSpec === ".") {
    return primaryRoots;
  }
  const isAbsolute = rawSpec.startsWith("/") || /^[A-Za-z]:\//.test(rawSpec);
  if (!isAbsolute) {
    if (primaryRoots.length === 0) return [rawSpec];
    const rel = rawSpec.replace(/^\.\//, "");
    return primaryRoots.map((root) => (root === "/" ? `/${rel}` : `${root}/${rel}`));
  }
  const normMain = normalizeGrantPath(mainPrimaryPath);
  if (normMain && pathIsWithinDir(rawSpec, normMain) && primaryRoots.length > 0) {
    const suffix = rawSpec.slice(normMain.length);
    return primaryRoots.map((root) => `${root}${suffix}`);
  }
  return [rawSpec];
}

function grantMatchesSpec(
  grant: DeviceExecutionGrant,
  spec: AutomationCommandSpec,
  opts: {
    readonly isBuiltinEnv: boolean;
    readonly envPrimaryRoots: readonly string[];
    readonly mainPrimaryPath: string | null;
    readonly fallbackWorkingDir?: string | null | undefined;
  },
): boolean {
  let commandMatches = false;
  if (!spec.scriptPath) {
    commandMatches = grant.commandIdentity === spec.commandIdentity;
  } else if (/\.(mjs|cjs|js)$/i.test(spec.scriptPath)) {
    commandMatches =
      isNodeBinaryIdentity(grant.commandIdentity) ||
      (spec.commandIdentity !== spec.scriptPath &&
        grant.commandIdentity === spec.commandIdentity);
  } else if (
    grant.commandIdentity === spec.commandIdentity ||
    grant.commandIdentity === spec.scriptPath
  ) {
    commandMatches = true;
  } else {
    const normalizedScript = spec.scriptPath.replace(/^\.?[/\\]/, "");
    commandMatches =
      grant.commandIdentity.endsWith(`/${normalizedScript}`) ||
      grant.commandIdentity.endsWith(`\\${normalizedScript}`);
  }
  if (!commandMatches) return false;

  const grantDir = normalizeGrantPath(grant.workingDir);
  if (opts.isBuiltinEnv) {
    return grantDir === "";
  }
  if (grant.environmentId === null) {
    const exactExpected = normalizeGrantPath(
      spec.workingDir ?? opts.fallbackWorkingDir,
    );
    return grantDir === exactExpected;
  }
  const expectedDirs = resolveExpectedDirsForRoots(
    spec.workingDir,
    opts.envPrimaryRoots,
    opts.mainPrimaryPath,
  );
  if (
    expectedDirs.length > 0 &&
    !expectedDirs.some((dir) => pathIsWithinDir(grantDir, dir))
  ) {
    return false;
  }
  if (
    opts.envPrimaryRoots.length > 0 &&
    !opts.envPrimaryRoots.some((root) => pathIsWithinDir(grantDir, root))
  ) {
    return false;
  }
  return true;
}

export function AutomationsView({
  workspaceName,
  activeMemberId,
  automations,
  runs,
  subNavIndex,
  operationsByKey,
  workspaceEnvironments = [],
  workspaceRepositories = [],
  deviceGrants = [],
  scheduleAuthEvaluations,
  providerOverrides = {},
  onAuthorizeAutomation,
  onOpenReposSettings,
  onRefresh,
  onTrigger,
  onPause,
  onResume,
  onOpenThread,
}: AutomationsViewProps) {
  const refreshBusy = operationsByKey["refresh:ops"]?.busy ?? false;
  const grantBusy = operationsByKey["deviceGrants:grant"]?.busy ?? false;
  const grantError = operationsByKey["deviceGrants:grant"]?.error ?? null;
  const [openPickerScheduleId, setOpenPickerScheduleId] = useState<
    string | null
  >(null);
  const [selectedEnvBySchedule, setSelectedEnvBySchedule] = useState<
    Readonly<Record<string, string>>
  >({});
  const [localErrorBySchedule, setLocalErrorBySchedule] = useState<
    Readonly<Record<string, string>>
  >({});
  const pickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openPickerScheduleId) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(ev.target as Node)) {
        setOpenPickerScheduleId(null);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpenPickerScheduleId(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openPickerScheduleId]);

  const repoById = useMemo(() => {
    const map = new Map<string, WorkspaceRepositoryWithCheckout>();
    for (const r of workspaceRepositories) {
      map.set(r.repository.id, r);
    }
    return map;
  }, [workspaceRepositories]);

  const allEnvironments = useMemo<readonly WorkspaceEnvironment[]>(() => {
    const byId = new Map<string, WorkspaceEnvironment>();
    for (const env of workspaceEnvironments) {
      byId.set(env.id, env);
    }
    if (!byId.has(BUILTIN_WORKSPACE_ONLY_ENV_ID)) {
      byId.set(BUILTIN_WORKSPACE_ONLY_ENV_ID, {
        id: BUILTIN_WORKSPACE_ONLY_ENV_ID,
        workspaceConnectionId: "",
        memberId: "",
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
        createdAt: "1970-01-01T00:00:00.000Z",
        updatedAt: "1970-01-01T00:00:00.000Z",
      });
    }
    for (const entry of workspaceRepositories) {
      const repoId = entry.repository.id;
      const autoId = `repo:${repoId}`;
      if (!byId.has(autoId)) {
        const isGit = entry.repository.kind === "git";
        byId.set(autoId, {
          id: autoId,
          workspaceConnectionId: entry.repository.workspaceConnectionId,
          memberId: "",
          source: "repo",
          name: entry.repository.name,
          description: isGit
            ? "Isolated Git worktree for this repository"
            : "Local folder checkout",
          runtimeKind: isGit ? "git-worktree" : "local-folder",
          primaryRepositoryId: repoId,
          referenceRepositoryIds: [],
          defaultLocalApprovalMode: "standard",
          maxLocalApprovalMode: "full-access",
          workspaceAuthorityOverride: null,
          archivedAt: entry.repository.archivedAt,
          createdAt: entry.repository.createdAt,
          updatedAt: entry.repository.updatedAt,
        });
      }
    }
    return Array.from(byId.values());
  }, [workspaceEnvironments, workspaceRepositories]);

  const activeCustomEnvs = useMemo(
    () =>
      allEnvironments.filter(
        (e) => e.source === "custom" && e.archivedAt === null,
      ),
    [allEnvironments],
  );
  const activeRepoEnvs = useMemo(
    () =>
      allEnvironments
        .filter((e) => e.source === "repo" && e.archivedAt === null)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [allEnvironments],
  );

  const isEnvCheckoutHealthy = (env: WorkspaceEnvironment): boolean => {
    if (env.archivedAt !== null) return false;
    const writableIds =
      Array.isArray(env.writableRepositoryIds) &&
      env.writableRepositoryIds.length > 0
        ? env.writableRepositoryIds
        : env.primaryRepositoryId
          ? [env.primaryRepositoryId]
          : [];
    // ADR 0101 §6: unattended automations only support single-repo, read-only, or business-only environments.
    if (writableIds.length > 1) return false;
    if (env.runtimeKind === "git-worktree" && writableIds.length === 1) {
      const prim = repoById.get(writableIds[0]!);
      if (prim?.repository.kind === "folder") return false;
    }
    if (env.id === BUILTIN_WORKSPACE_ONLY_ENV_ID || env.runtimeKind === "scratch") {
      return true;
    }
    if (env.primaryRepositoryId) {
      const prim = repoById.get(env.primaryRepositoryId);
      if (
        !prim ||
        prim.repository.archivedAt !== null ||
        !prim.activeCheckout ||
        prim.activeCheckout.validationState !== "valid"
      ) {
        return false;
      }
    }
    for (const refId of env.referenceRepositoryIds) {
      const ref = repoById.get(refId);
      if (
        !ref ||
        ref.repository.archivedAt !== null ||
        !ref.activeCheckout ||
        ref.activeCheckout.validationState !== "valid"
      ) {
        return false;
      }
    }
    return true;
  };

  const evaluateScheduleAuth = (entry: ScheduledJobWithWorkspace) => {
    const sched = entry.schedule;
    const configVersion = String(sched.version ?? 1);
    const activeGrants = deviceGrants.filter(
      (g) =>
        g.status === "active" &&
        g.scheduleId === sched.id &&
        g.workspaceId === entry.workspaceId &&
        (!activeMemberId || !g.memberId || g.memberId === activeMemberId),
    );
    const liveEval = scheduleAuthEvaluations?.[sched.id];
    const matchedEvalGrant = liveEval?.matchedGrantIds.length
      ? (activeGrants.find((g) => liveEval.matchedGrantIds.includes(g.id)) ??
        null)
      : null;

    const currentGrants = activeGrants.filter(
      (g) => g.configVersion === configVersion,
    );
    const distinctCurrentEnvIds = new Set(
      currentGrants.map((g) => g.environmentId ?? null),
    );
    const hasUnifiedCurrentEnv = distinctCurrentEnvIds.size === 1;
    const unifiedEnvId = hasUnifiedCurrentEnv
      ? (Array.from(distinctCurrentEnvIds)[0] ?? null)
      : null;
    const boundGrant = liveEval
      ? (matchedEvalGrant ??
          currentGrants.find((g) => g.environmentId) ??
          currentGrants[0] ??
          activeGrants.find((g) => g.environmentId) ??
          null)
      : hasUnifiedCurrentEnv
        ? (currentGrants.find((g) => g.environmentId) ??
            currentGrants[0] ??
            null)
        : (currentGrants.find((g) => g.environmentId) ??
            currentGrants[0] ??
            activeGrants.find((g) => g.environmentId) ??
            null);
    const boundEnvId = liveEval
      ? (liveEval.boundEnvironmentId ?? matchedEvalGrant?.environmentId ?? null)
      : hasUnifiedCurrentEnv
        ? unifiedEnvId
        : (boundGrant?.environmentId ?? null);
    const boundEnv = boundEnvId
      ? (allEnvironments.find((e) => e.id === boundEnvId) ?? null)
      : null;
    const boundPrimaryRepo = boundEnv?.primaryRepositoryId
      ? (repoById.get(boundEnv.primaryRepositoryId) ?? null)
      : null;
    const boundPrimaryPath =
      boundPrimaryRepo?.activeCheckout?.canonicalPath ??
      boundPrimaryRepo?.checkouts[0]?.canonicalPath ??
      null;
    const boundPrimaryRoots = collectRepoAllowedPaths(boundPrimaryRepo);

    const specs = deriveAutomationCommandSpecs(
      sched as unknown as AutomationScheduleCommandSource,
      providerOverrides,
    );
    const requiresLocalFiles =
      sched.mode === "script" ||
      Boolean(sched.scriptConfig?.workingDir?.trim()) ||
      specs.some((spec) => Boolean(spec.workingDir || spec.scriptPath));
    const isLocalCode = sched.executionTarget === "paired_desktop";

    const usedGrantIndices = new Set<number>();
    const allSpecsCovered = liveEval
      ? liveEval.authorized
      : hasUnifiedCurrentEnv &&
        specs.length > 0 &&
        specs.every((spec) => {
          const idx = currentGrants.findIndex(
            (g, i) =>
              !usedGrantIndices.has(i) &&
              grantMatchesSpec(g, spec, {
                isBuiltinEnv: unifiedEnvId === BUILTIN_WORKSPACE_ONLY_ENV_ID,
                envPrimaryRoots: boundPrimaryRoots,
                mainPrimaryPath: boundPrimaryPath,
                fallbackWorkingDir: sched.scriptConfig?.workingDir ?? null,
              }),
          );
          if (idx < 0) return false;
          usedGrantIndices.add(idx);
          return true;
        });

    const failClosedReason: ScheduleDeviceAuthEvaluation["failClosedReason"] =
      liveEval
        ? liveEval.failClosedReason
        : boundGrant && boundEnvId && (!boundEnv || boundEnv.archivedAt !== null)
          ? "archived"
          : boundGrant &&
              boundEnvId &&
              boundEnv &&
              boundEnv.archivedAt === null &&
              !isEnvCheckoutHealthy(boundEnv)
            ? "checkout_missing"
            : null;

    const isBoundEnvMissingOrArchived = failClosedReason === "archived";
    const isBoundEnvCheckoutBroken = failClosedReason === "checkout_missing";
    const isBoundEnvArchivedOrBroken = failClosedReason !== null;
    const isAuthorized = liveEval
      ? liveEval.authorized
      : Boolean(allSpecsCovered && !isBoundEnvArchivedOrBroken);

    const firstHealthyLocalEnv =
      activeCustomEnvs.find(isEnvCheckoutHealthy) ??
      activeRepoEnvs.find(isEnvCheckoutHealthy) ??
      null;
    const defaultPickerEnvId =
      boundEnvId ??
      firstHealthyLocalEnv?.id ??
      (requiresLocalFiles ? "" : BUILTIN_WORKSPACE_ONLY_ENV_ID);
    const userChangedPicker = sched.id in selectedEnvBySchedule;
    const selectedEnvId =
      selectedEnvBySchedule[sched.id] ?? defaultPickerEnvId;
    const selectedEnv = selectedEnvId
      ? (allEnvironments.find((e) => e.id === selectedEnvId) ?? null)
      : null;
    const selectedIsArchived = Boolean(
      selectedEnvId && (!selectedEnv || selectedEnv.archivedAt !== null),
    );
    const selectedIsCheckoutBroken = Boolean(
      selectedEnvId &&
        selectedEnv &&
        selectedEnv.archivedAt === null &&
        !isEnvCheckoutHealthy(selectedEnv),
    );
    const selectedIsArchivedOrBroken =
      selectedIsArchived || selectedIsCheckoutBroken;
    const isFailClosed = Boolean(
      isBoundEnvArchivedOrBroken &&
        (selectedEnvId === boundEnvId ||
          (boundEnvId === null && !userChangedPicker)),
    );
    const selectionChanged = Boolean(
      selectedEnvId &&
        selectedEnvId !== boundEnvId &&
        (boundEnvId !== null || userChangedPicker),
    );
    const canAuthorize = Boolean(
      selectedEnv &&
        !selectedIsArchivedOrBroken &&
        !(
          requiresLocalFiles &&
          selectedEnv.id === BUILTIN_WORKSPACE_ONLY_ENV_ID
        ),
    );

    return {
      requiresLocalFiles,
      isLocalCode,
      boundGrant,
      boundEnvId,
      boundEnv,
      failClosedReason,
      isBoundEnvMissingOrArchived,
      isBoundEnvCheckoutBroken,
      isBoundEnvArchivedOrBroken,
      isAuthorized,
      selectedEnvId,
      selectedEnv,
      selectedIsArchived,
      selectedIsCheckoutBroken,
      selectedIsArchivedOrBroken,
      isFailClosed,
      selectionChanged,
      canAuthorize,
    };
  };

  return (
    <section className="main" aria-label="Automations">
      <header className="topbar">
        <h2>
          Automations{" "}
          <span className="crumb">
            / {subNavIndex === 1 ? "Recent runs" : "Schedules"}
          </span>
        </h2>
        <span className="sp" />
        <button
          type="button"
          className="btn"
          disabled={refreshBusy}
          onClick={onRefresh}
        >
          {refreshBusy ? "Refreshing..." : "Refresh"}
        </button>
      </header>
      <div className="page">
        <h1>Automations</h1>
        <div className="lede">
          Scheduled jobs for {workspaceName}. Business jobs need no setup. Jobs
          that touch local code run only inside the environment you authorize.
        </div>

        {subNavIndex === 0 ? (
          automations.length === 0 ? (
            <div
              style={{
                color: "var(--muted)",
                padding: "28px 0",
                textAlign: "center",
              }}
            >
              No scheduled automations found.
            </div>
          ) : (
            automations.map((entry) => {
              const sched = entry.schedule;
              const isPaused = Boolean(sched.pausedAt) || !sched.enabled;
              const triggerOp = operationsByKey[`automation:trigger:${sched.id}`];
              const pauseOp = operationsByKey[`automation:pause:${sched.id}`];
              const resumeOp = operationsByKey[`automation:resume:${sched.id}`];
              const rowBusy =
                grantBusy ||
                (triggerOp?.busy ?? false) ||
                (pauseOp?.busy ?? false) ||
                (resumeOp?.busy ?? false);
              const rowError =
                localErrorBySchedule[sched.id] ??
                triggerOp?.error ??
                pauseOp?.error ??
                resumeOp?.error ??
                grantError ??
                null;
              const auth = evaluateScheduleAuth(entry);

              if (!auth.isLocalCode) {
                return (
                  <div key={`${entry.workspaceId}:${sched.id}`} className="card">
                    <div className="ct">
                      <span>{sched.name}</span>
                      <span className="badge ok">
                        <CockpitIcon name="home" size={11} />
                        Business data only · zero setup
                      </span>
                      {isPaused && <span className="badge">Paused</span>}
                    </div>
                    <div className="meta-line">
                      {formatCadence(sched)} · {entry.workspaceName}
                      {sched.prompt ? ` · ${sched.prompt}` : ""}
                    </div>
                    <dl className="kv">
                      <dt>Environment</dt>
                      <dd>
                        <span>
                          Business data only{" "}
                          <span style={{ color: "var(--faint)" }}>
                            · chosen automatically, no local filesystem access
                          </span>
                        </span>
                      </dd>
                      <dt>Last run</dt>
                      <dd>
                        <span
                          className={`st ${
                            sched.lastOutcome === "failed"
                              ? "err"
                              : sched.lastOutcome === "running"
                                ? "running"
                                : "ok"
                          }`}
                        >
                          {sched.lastOutcome
                            ? `${sched.lastOutcome}${sched.lastRunAt ? ` · ${sched.lastRunAt}` : ""}`
                            : "No runs yet"}
                        </span>
                      </dd>
                    </dl>
                    {rowError && (
                      <div
                        className="muted"
                        style={{ color: "var(--danger)", marginTop: 8 }}
                      >
                        {rowError}
                      </div>
                    )}
                    <div className="acts">
                      <button
                        type="button"
                        className="btn small"
                        disabled={rowBusy}
                        onClick={() =>
                          void onTrigger(entry.workspaceId, sched.id)
                        }
                      >
                        {triggerOp?.busy ? "Running..." : "Run now"}
                      </button>
                      {isPaused ? (
                        <button
                          type="button"
                          className="btn small"
                          disabled={rowBusy}
                          onClick={() =>
                            void onResume(
                              entry.workspaceId,
                              sched.id,
                              sched.version,
                            )
                          }
                        >
                          {resumeOp?.busy ? "Resuming..." : "Resume"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn small"
                          disabled={rowBusy}
                          onClick={() =>
                            void onPause(
                              entry.workspaceId,
                              sched.id,
                              sched.version,
                            )
                          }
                        >
                          {pauseOp?.busy ? "Pausing..." : "Pause"}
                        </button>
                      )}
                      {entry.threadId && (
                        <button
                          type="button"
                          className="btn small"
                          onClick={() =>
                            onOpenThread(
                              entry.threadId as string,
                              entry.workspaceId,
                            )
                          }
                        >
                          Open thread
                        </button>
                      )}
                      <span className="hint">
                        {isPaused
                          ? "Paused"
                          : sched.nextRunAt
                            ? `Next: ${sched.nextRunAt}`
                            : "Scheduled"}
                      </span>
                    </div>
                  </div>
                );
              }

              const selEnv = auth.selectedEnv;
              const pickerOpen = openPickerScheduleId === sched.id;
              const primaryRepo = selEnv?.primaryRepositoryId
                ? (repoById.get(selEnv.primaryRepositoryId) ?? null)
                : null;
              const missingPrimaryRepo = Boolean(
                selEnv?.primaryRepositoryId && !primaryRepo,
              );
              const refRepoEntries = (selEnv?.referenceRepositoryIds ?? []).map(
                (id) => ({
                  id,
                  repo: repoById.get(id) ?? null,
                }),
              );
              const ceilingMode: "standard" | "accept-edits" =
                !selEnv ||
                selEnv.runtimeKind === "scratch" ||
                selEnv.primaryRepositoryId === null ||
                selEnv.maxLocalApprovalMode === "standard"
                  ? "standard"
                  : "accept-edits";
              const ceilingLabel =
                ceilingMode === "accept-edits" ? "Accept edits" : "Standard";
              const ceilingNote =
                selEnv && selEnv.maxLocalApprovalMode === "accept-edits"
                  ? `set by ${selEnv.name}`
                  : "unattended runs never get Full access";

              const statusBadge = auth.isFailClosed ? (
                <span className="badge danger">
                  <WarnIcon size={11} />
                  Paused · fail closed
                </span>
              ) : auth.isAuthorized && !auth.selectionChanged ? (
                <span className="badge ok">
                  <CockpitIcon name="check" size={11} />
                  Authorized on this Mac
                </span>
              ) : (
                <span className="badge warn">
                  <LockIcon size={11} />
                  Needs one-time authorization
                </span>
              );

              const envTriggerName = selEnv
                ? selEnv.name
                : auth.boundEnvId
                  ? "Removed environment"
                  : "Choose environment…";

              return (
                <div key={`${entry.workspaceId}:${sched.id}`} className="card">
                  <div className="ct">
                    <span>{sched.name}</span>
                    {statusBadge}
                  </div>
                  <div className="meta-line">
                    {formatCadence(sched)} · {entry.workspaceName} ·{" "}
                    {sched.mode === "script"
                      ? "script on this Mac"
                      : "local agent on this Mac"}
                  </div>

                  <div className="auth">
                    <div className="lab">
                      {auth.isAuthorized &&
                      !auth.isFailClosed &&
                      !auth.selectionChanged
                        ? "Runs in"
                        : "Choose where this automation may work. You only do this once."}
                    </div>
                    <div
                      className="row"
                      ref={pickerOpen ? pickerRef : undefined}
                    >
                      <span style={{ fontSize: 12, color: "var(--muted)" }}>
                        Environment
                      </span>
                      <button
                        type="button"
                        className="meta-trigger boxed"
                        aria-haspopup="menu"
                        aria-expanded={pickerOpen}
                        onClick={() =>
                          setOpenPickerScheduleId((prev) =>
                            prev === sched.id ? null : sched.id,
                          )
                        }
                      >
                        <CockpitIcon
                          name={
                            selEnv?.runtimeKind === "git-worktree"
                              ? "branch"
                              : selEnv?.runtimeKind === "scratch"
                                ? "home"
                                : "folder"
                          }
                          size={12}
                        />
                        <span className="meta-env-name">{envTriggerName}</span>
                        {selEnv && selEnv.maxLocalApprovalMode === "accept-edits" && (
                          <span className="meta-env-sub">
                            · max Accept edits
                          </span>
                        )}
                        <CockpitIcon name="chev" size={11} />
                      </button>
                      {auth.selectedIsArchived ? (
                        <span className="arch">Archived</span>
                      ) : auth.selectedIsCheckoutBroken ? (
                        <span className="arch">Unavailable</span>
                      ) : null}

                      {pickerOpen && (
                        <div
                          className="pop env-picker down"
                          role="menu"
                          aria-label="Choose environment"
                        >
                          <div className="pop-sec">Environment</div>
                          <button
                            type="button"
                            className="pi env-item"
                            role="menuitemradio"
                            aria-checked={
                              auth.selectedEnvId === BUILTIN_WORKSPACE_ONLY_ENV_ID
                            }
                            disabled={auth.requiresLocalFiles}
                            onClick={() => {
                              setSelectedEnvBySchedule((prev) => ({
                                ...prev,
                                [sched.id]: BUILTIN_WORKSPACE_ONLY_ENV_ID,
                              }));
                              setOpenPickerScheduleId(null);
                            }}
                          >
                            <span className="ic">
                              <CockpitIcon name="home" size={13} />
                            </span>
                            <span className="env-item-copy">
                              <span className="nm">Business data only</span>
                              <span className="sub">
                                {auth.requiresLocalFiles
                                  ? "This automation needs local files"
                                  : `${entry.workspaceName} data · no local files`}
                              </span>
                            </span>
                            {auth.selectedEnvId ===
                              BUILTIN_WORKSPACE_ONLY_ENV_ID && (
                              <span className="ck">
                                <CockpitIcon name="check" size={13} />
                              </span>
                            )}
                          </button>

                          {(activeCustomEnvs.length > 0 ||
                            (auth.boundEnv?.source === "custom" &&
                              auth.boundEnv.archivedAt !== null)) && (
                            <>
                              <div className="pdiv" />
                              <div className="pop-sec">Saved environments</div>
                              {auth.boundEnv?.source === "custom" &&
                                auth.boundEnv.archivedAt !== null && (
                                  <button
                                    type="button"
                                    className="pi env-item"
                                    role="menuitemradio"
                                    aria-checked={
                                      auth.selectedEnvId === auth.boundEnv.id
                                    }
                                    disabled
                                  >
                                    <span className="ic">
                                      <CockpitIcon name="branch" size={13} />
                                    </span>
                                    <span className="env-item-copy">
                                      <span className="nm">
                                        {auth.boundEnv.name}
                                      </span>
                                      <span className="sub">
                                        Environment archived
                                      </span>
                                    </span>
                                    <span className="arch">Archived</span>
                                  </button>
                                )}
                              {activeCustomEnvs.map((env) => {
                                const healthy = isEnvCheckoutHealthy(env);
                                const checked = auth.selectedEnvId === env.id;
                                const prim = env.primaryRepositoryId
                                  ? repoById.get(env.primaryRepositoryId)
                                  : null;
                                return (
                                  <button
                                    key={env.id}
                                    type="button"
                                    className="pi env-item"
                                    role="menuitemradio"
                                    aria-checked={checked}
                                    disabled={!healthy}
                                    onClick={() => {
                                      setSelectedEnvBySchedule((prev) => ({
                                        ...prev,
                                        [sched.id]: env.id,
                                      }));
                                      setOpenPickerScheduleId(null);
                                    }}
                                  >
                                    <span className="ic">
                                      <CockpitIcon
                                        name={
                                          env.runtimeKind === "git-worktree"
                                            ? "branch"
                                            : "folder"
                                        }
                                        size={13}
                                      />
                                    </span>
                                    <span className="env-item-copy">
                                      <span className="nm">{env.name}</span>
                                      <span className="sub">
                                        {prim
                                          ? `${prim.repository.name}${env.runtimeKind === "git-worktree" ? " worktree" : ""}`
                                          : "Read-only"}
                                        {env.referenceRepositoryIds.length > 0
                                          ? ` · +${env.referenceRepositoryIds.length} ro`
                                          : ""}
                                        {env.maxLocalApprovalMode !==
                                        "full-access"
                                          ? ` · max ${env.maxLocalApprovalMode === "accept-edits" ? "Accept edits" : "Standard"}`
                                          : ""}
                                      </span>
                                    </span>
                                    {checked && (
                                      <span className="ck">
                                        <CockpitIcon name="check" size={13} />
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </>
                          )}

                          {activeRepoEnvs.length > 0 && (
                            <>
                              <div className="pdiv" />
                              <div className="pop-sec">Repositories</div>
                              {activeRepoEnvs.map((env) => {
                                const healthy = isEnvCheckoutHealthy(env);
                                const checked = auth.selectedEnvId === env.id;
                                return (
                                  <button
                                    key={env.id}
                                    type="button"
                                    className="pi env-item"
                                    role="menuitemradio"
                                    aria-checked={checked}
                                    disabled={!healthy}
                                    onClick={() => {
                                      setSelectedEnvBySchedule((prev) => ({
                                        ...prev,
                                        [sched.id]: env.id,
                                      }));
                                      setOpenPickerScheduleId(null);
                                    }}
                                  >
                                    <span className="ic">
                                      <CockpitIcon
                                        name={
                                          env.runtimeKind === "git-worktree"
                                            ? "branch"
                                            : "folder"
                                        }
                                        size={13}
                                      />
                                    </span>
                                    <span className="env-item-copy">
                                      <span className="nm">{env.name}</span>
                                      <span className="sub">
                                        {healthy
                                          ? env.runtimeKind === "git-worktree"
                                            ? "Git · worktree"
                                            : "Local folder"
                                          : "Checkout unavailable"}
                                      </span>
                                    </span>
                                    {checked && (
                                      <span className="ck">
                                        <CockpitIcon name="check" size={13} />
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </>
                          )}

                          {onOpenReposSettings && (
                            <>
                              <div className="pdiv" />
                              <button
                                type="button"
                                className="pi"
                                role="menuitem"
                                onClick={() => {
                                  setOpenPickerScheduleId(null);
                                  onOpenReposSettings();
                                }}
                              >
                                <span className="ic">
                                  <CockpitIcon name="settings" size={13} />
                                </span>
                                <span className="nm">
                                  Manage repos &amp; environments…
                                </span>
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="scope">
                      <dl className="kv">
                        <dt>Writes</dt>
                        <dd>
                          {primaryRepo ? (
                            <>
                              <CockpitIcon
                                name={
                                  selEnv?.runtimeKind === "git-worktree"
                                    ? "branch"
                                    : "folder"
                                }
                                size={12}
                              />
                              <span className="mono">
                                {primaryRepo.repository.name}
                              </span>
                              <span className="tk">
                                {selEnv?.runtimeKind === "git-worktree"
                                  ? "worktree"
                                  : "local checkout"}
                              </span>
                            </>
                          ) : missingPrimaryRepo ? (
                            <span className="mono">Removed repository</span>
                          ) : auth.boundGrant &&
                            !auth.boundGrant.environmentId &&
                            auth.boundGrant.workingDir ? (
                            <>
                              <CockpitIcon name="folder" size={12} />
                              <span className="mono">
                                {auth.boundGrant.workingDir}
                              </span>
                              <span className="tk">legacy grant</span>
                            </>
                          ) : (
                            <span style={{ color: "var(--faint)" }}>
                              No writable folder
                            </span>
                          )}
                        </dd>
                        <dt>Reads</dt>
                        <dd>
                          {refRepoEntries.length > 0 ? (
                            refRepoEntries.map(({ id, repo }) => (
                              <span
                                key={id}
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 4,
                                  marginRight: 6,
                                }}
                              >
                                <EyeIcon size={12} />
                                <span className="mono">
                                  {repo
                                    ? repo.repository.name
                                    : "Removed repository"}
                                </span>
                                <span className="tk">read-only</span>
                              </span>
                            ))
                          ) : (
                            <span style={{ color: "var(--faint)" }}>
                              No other repos
                            </span>
                          )}
                        </dd>
                        <dt>Approval ceiling</dt>
                        <dd>
                          <span className="badge acc">
                            <ShieldIcon size={11} />
                            {ceilingLabel}
                          </span>
                          <span
                            style={{
                              color: "var(--faint)",
                              fontSize: 11.5,
                            }}
                          >
                            {ceilingNote}
                          </span>
                        </dd>
                        <dt>Everything else</dt>
                        <dd style={{ color: "var(--faint)" }}>
                          {selEnv &&
                          selEnv.primaryRepositoryId === null &&
                          selEnv.referenceRepositoryIds.length > 0
                            ? "Host-mediated read-only access only"
                            : "No other folders, no shell outside the worktree"}
                        </dd>
                      </dl>
                    </div>

                    {auth.isFailClosed && (
                      <div className="banner" role="alert">
                        <WarnIcon size={15} />
                        <div>
                          <b>
                            {auth.failClosedReason === "archived"
                              ? "Environment archived — choose an active environment to resume."
                              : auth.failClosedReason === "checkout_missing"
                                ? "Environment unavailable — checkout missing"
                                : auth.failClosedReason === "scope_violation"
                                  ? "Environment scope mismatch — re-authorize to resume."
                                  : "Multiple environments authorized — re-authorize a single environment."}
                          </b>
                          <div className="sm">
                            {auth.failClosedReason === "archived"
                              ? "Scheduled runs are skipped. The automation never falls back to another folder or a wider scope."
                              : auth.failClosedReason === "checkout_missing"
                                ? "Scheduled runs are skipped until a valid checkout or active environment is bound."
                                : auth.failClosedReason === "scope_violation"
                                  ? "Scheduled runs are skipped because the granted working folder falls outside the bound environment."
                                  : "Scheduled runs are skipped until all steps are authorized under one active environment."}
                          </div>
                        </div>
                      </div>
                    )}

                    {rowError && (
                      <div
                        className="muted"
                        style={{ color: "var(--danger)", marginTop: 8 }}
                      >
                        {rowError}
                      </div>
                    )}

                    <div className="acts">
                      {!auth.isAuthorized ||
                      auth.isFailClosed ||
                      auth.selectionChanged ? (
                        <button
                          type="button"
                          className="btn p small"
                          disabled={!auth.canAuthorize || rowBusy}
                          onClick={() => {
                            if (!onAuthorizeAutomation || !auth.canAuthorize) {
                              return;
                            }
                            setLocalErrorBySchedule((prev) => {
                              const next = { ...prev };
                              delete next[sched.id];
                              return next;
                            });
                            void onAuthorizeAutomation({
                              workspaceId: entry.workspaceId,
                              ...(activeMemberId
                                ? { memberId: activeMemberId }
                                : {}),
                              schedule: sched,
                              providerOverrides,
                              environmentId: auth.selectedEnvId || null,
                            }).catch((err) => {
                              setLocalErrorBySchedule((prev) => ({
                                ...prev,
                                [sched.id]:
                                  err instanceof Error
                                    ? err.message
                                    : "Failed to authorize environment",
                              }));
                            });
                          }}
                        >
                          <LockIcon size={12} />
                          {auth.isFailClosed || auth.isAuthorized
                            ? "Re-authorize & resume"
                            : "Authorize on this Mac"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn small"
                          disabled={rowBusy}
                          onClick={() =>
                            void onTrigger(entry.workspaceId, sched.id)
                          }
                        >
                          {triggerOp?.busy ? "Running..." : "Run now"}
                        </button>
                      )}
                      {isPaused ? (
                        <button
                          type="button"
                          className="btn small"
                          disabled={rowBusy}
                          onClick={() =>
                            void onResume(
                              entry.workspaceId,
                              sched.id,
                              sched.version,
                            )
                          }
                        >
                          {resumeOp?.busy ? "Resuming..." : "Resume"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn small"
                          disabled={rowBusy}
                          onClick={() =>
                            void onPause(
                              entry.workspaceId,
                              sched.id,
                              sched.version,
                            )
                          }
                        >
                          {pauseOp?.busy ? "Pausing..." : "Pause"}
                        </button>
                      )}
                      {entry.threadId && (
                        <button
                          type="button"
                          className="btn small"
                          onClick={() =>
                            onOpenThread(
                              entry.threadId as string,
                              entry.workspaceId,
                            )
                          }
                        >
                          Open thread
                        </button>
                      )}
                      <span className="hint">
                        {auth.isFailClosed
                          ? "Next: — (paused)"
                          : auth.isAuthorized
                            ? sched.nextRunAt
                              ? `Next: ${sched.nextRunAt}`
                              : "Scheduled"
                            : "Not scheduled until authorized"}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })
          )
        ) : runs.length === 0 ? (
          <div
            style={{
              color: "var(--muted)",
              padding: "28px 0",
              textAlign: "center",
            }}
          >
            No recent runs recorded.
          </div>
        ) : (
          <>
            <h3>Recent runs</h3>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Environment</th>
                  <th>Status</th>
                  <th className="r">Thread</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => {
                  const matchedSchedule = run.scheduleId
                    ? automations.find(
                        (a) =>
                          a.workspaceId === run.workspaceId &&
                          a.schedule.id === run.scheduleId,
                      )
                    : undefined;
                  const hasRecordedEnv = Boolean(
                    run.environmentId || run.environmentName,
                  );
                  const isCloudTarget =
                    run.scheduledRun?.executionTarget === "cloud" ||
                    run.target === "cloud";
                  const isLocalTarget =
                    run.scheduledRun?.executionTarget === "paired_desktop" ||
                    run.target === "paired_desktop";
                  const isCloudRun =
                    isCloudTarget ||
                    (!hasRecordedEnv &&
                      !isLocalTarget &&
                      matchedSchedule?.schedule.executionTarget === "cloud");
                  const resolvedEnv = run.environmentId
                    ? (allEnvironments.find(
                        (e) => e.id === run.environmentId,
                      ) ?? null)
                    : null;
                  const workspaceEnvsLoaded = allEnvironments.some(
                    (e) => e.workspaceConnectionId === run.workspaceId,
                  );
                  const envArchived = Boolean(
                    run.environmentId &&
                      run.environmentId !== BUILTIN_WORKSPACE_ONLY_ENV_ID &&
                      (resolvedEnv
                        ? !isEnvCheckoutHealthy(resolvedEnv)
                        : workspaceEnvsLoaded),
                  );
                  const isFailClosedErr = Boolean(
                    run.error &&
                      /ENVIRONMENT_ARCHIVED|archived|fail[- ]closed/i.test(
                        run.error,
                      ),
                  );
                  const envCell = isCloudRun ? (
                    "Business data only"
                  ) : run.environmentName ? (
                    <>
                      {run.environmentName}
                      {envArchived && (
                        <>
                          {" "}
                          <span className="arch">
                            {!resolvedEnv || resolvedEnv.archivedAt !== null
                              ? "archived"
                              : "unavailable"}
                          </span>
                        </>
                      )}
                    </>
                  ) : run.environmentId === BUILTIN_WORKSPACE_ONLY_ENV_ID ? (
                    "Business data only"
                  ) : run.environmentId ? (
                    resolvedEnv ? (
                      <>
                        {resolvedEnv.name}
                        {envArchived && (
                          <>
                            {" "}
                            <span className="arch">
                              {resolvedEnv.archivedAt !== null
                                ? "archived"
                                : "unavailable"}
                            </span>
                          </>
                        )}
                      </>
                    ) : (
                      <>
                        Removed environment{" "}
                        <span className="arch">archived</span>
                      </>
                    )
                  ) : (
                    <span style={{ color: "var(--faint)" }}>—</span>
                  );

                  return (
                    <tr key={`${run.workspaceId}:${run.id}`}>
                      <td>
                        <div>{run.title}</div>
                        <div className="muted" style={{ fontSize: 11.5 }}>
                          {run.workspaceName} · {run.target}
                        </div>
                        {run.summary && <div className="muted">{run.summary}</div>}
                        {run.error && (
                          <div
                            className="muted"
                            style={{ color: "var(--danger)" }}
                          >
                            {run.error}
                          </div>
                        )}
                      </td>
                      <td>{envCell}</td>
                      <td>
                        <span
                          className={`st ${isFailClosedErr ? "err" : runStatusTone(run.status)}`}
                        >
                          {isFailClosedErr ? "Skipped · fail closed" : run.status}
                        </span>
                      </td>
                      <td className="r">
                        {run.threadId ? (
                          <button
                            type="button"
                            className="btn small"
                            onClick={() =>
                              onOpenThread(
                                run.threadId as string,
                                run.workspaceId,
                              )
                            }
                          >
                            Open thread
                          </button>
                        ) : (
                          <span className="muted" style={{ fontSize: 11.5 }}>
                            —
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )}
      </div>
    </section>
  );
}
