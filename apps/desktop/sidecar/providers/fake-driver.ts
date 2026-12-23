import { randomUUID } from "node:crypto";
import {
  appendHostInlinedAttachmentsToPrompt,
  prepareHostReadAttachments,
  resolveThreadAttachmentsRoot,
} from "./codex-driver.ts";
import type {
  CapabilityProfile,
  DriverCapabilities,
  DriverHealth,
  DriverInteractionResolution,
  DriverModelOption,
  DriverReasoningEffortOption,
  DriverSessionEvent,
  DriverTurnInput,
  LocalApprovalMode,
  ProviderDiscoveryResult,
  ProviderDriver,
  ProviderSessionHandle,
  RiskTier,
  StartDriverSessionParams,
} from "./types.ts";

export const FAKE_REASONING_EFFORTS: readonly DriverReasoningEffortOption[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium", isDefault: true },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
];

export const DEFAULT_FAKE_MODELS: readonly DriverModelOption[] = [
  {
    id: "fake-default",
    provider: "fake",
    label: "Fake Default",
    ready: true,
    isDefault: true,
    supportsEffort: true,
    supportedReasoningEfforts: FAKE_REASONING_EFFORTS,
    defaultReasoningEffort: "medium",
    source: "static",
  },
  {
    id: "fake-pro",
    provider: "fake",
    label: "Fake Pro",
    ready: true,
    supportsEffort: true,
    supportedReasoningEfforts: FAKE_REASONING_EFFORTS,
    defaultReasoningEffort: "high",
    source: "static",
  },
];

export interface FakeToolInvocationContext {
  readonly threadId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly canonicalAction: string;
  readonly retryKey: string;
  readonly input: Record<string, unknown>;
  readonly gatewayUrl?: string | null;
  readonly gatewayToken?: string | null;
}

export interface FakeToolInvocationResult {
  readonly status: "succeeded" | "failed" | "denied";
  readonly riskTier?: RiskTier;
  readonly output?: string;
  readonly error?: string;
}

export interface FakeDriverOptions {
  readonly id?: string;
  readonly displayName?: string;
  readonly supportedProfiles?: readonly CapabilityProfile[];
  readonly supportedApprovalModes?: readonly LocalApprovalMode[];
  readonly maxWritableRoots?: number;
  readonly supportsAdditionalWritableRoots?: boolean;
  readonly chunkDelayMs?: number;
  readonly version?: string;
  readonly models?: readonly DriverModelOption[];
  readonly supportedReasoningEfforts?: readonly DriverReasoningEffortOption[];
  readonly applySelectionMode?: "in_place" | "restart_required";
  readonly simulateAuthFailure?: boolean;
  readonly authFailureMessage?: string;
  readonly discoverModelsHook?: (
    resolvedPath: string,
    overridePath?: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ) => Promise<ProviderDiscoveryResult>;
  readonly onApplySelection?: (selection: {
    readonly sessionId: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly applied: boolean;
  }) => void;
  readonly toolInvoker?: (
    ctx: FakeToolInvocationContext,
  ) => Promise<FakeToolInvocationResult>;
  readonly onCrash?: (ctx: {
    readonly threadId: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly mode: "crash" | "abrupt_crash" | "crash_mid_mutation" | "abrupt_crash_mid_mutation";
  }) => Promise<void> | void;
}

function makeDriverError(
  code: string,
  message: string,
): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class FakeDriver implements ProviderDriver {
  readonly capabilities: DriverCapabilities;
  readonly #chunkDelayMs: number;
  readonly #version: string;
  readonly #applySelectionMode: "in_place" | "restart_required";
  readonly #simulateAuthFailure: boolean;
  readonly #authFailureMessage: string;
  readonly #discoverModelsHook?: FakeDriverOptions["discoverModelsHook"];
  readonly #onApplySelection?: FakeDriverOptions["onApplySelection"];
  readonly #toolInvoker?: FakeDriverOptions["toolInvoker"];
  readonly #onCrash?: FakeDriverOptions["onCrash"];

  constructor(options: FakeDriverOptions = {}) {
    const models = options.models ?? DEFAULT_FAKE_MODELS;
    const supportedEfforts =
      options.supportedReasoningEfforts ?? FAKE_REASONING_EFFORTS;
    const id = options.id ?? "fake";
    this.capabilities = {
      id,
      displayName: options.displayName ?? "Fake Test Driver",
      supportedProfiles: options.supportedProfiles ?? [
        "business",
        "folder-read",
        "folder-write",
        "code-execution",
      ],
      supportedApprovalModes: options.supportedApprovalModes ?? [
        "standard",
        "accept-edits",
        "full-access",
      ],
      maxWritableRoots: options.maxWritableRoots ?? 10,
      supportsAdditionalWritableRoots:
        options.supportsAdditionalWritableRoots ?? true,
      streaming: true,
      durableResume: true,
      cooperativeInterrupt: true,
      steerWhileRunning: false,
      compaction: false,
      supportsMcpHttp: true,
      supportsEffort: supportedEfforts.length > 0,
      defaultModel: models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null,
      defaultReasoningEffort:
        supportedEfforts.find((e) => e.isDefault)?.value ?? null,
      supportedReasoningEfforts: supportedEfforts,
      discoverySource: "static",
      models: models.map((m) => ({
        ...m,
        provider: m.provider || id,
        ready: options.simulateAuthFailure ? false : m.ready,
      })),
    };
    this.#chunkDelayMs = options.chunkDelayMs ?? 15;
    this.#version = options.version ?? "1.0.0-fake";
    this.#applySelectionMode = options.applySelectionMode ?? "in_place";
    this.#simulateAuthFailure = options.simulateAuthFailure === true;
    this.#authFailureMessage =
      options.authFailureMessage ??
      "Simulated authentication required for fake driver.";
    this.#discoverModelsHook = options.discoverModelsHook;
    this.#onApplySelection = options.onApplySelection;
    this.#toolInvoker = options.toolInvoker;
    this.#onCrash = options.onCrash;
  }

  async probe(
    _resolvedPath: string,
    overridePath?: string,
  ): Promise<DriverHealth> {
    if (this.#simulateAuthFailure) {
      return {
        available: false,
        version: this.#version,
        binaryPath: overridePath ?? "fake-driver-builtin",
        errorCode: "UNAUTHENTICATED",
        error: this.#authFailureMessage,
        installed: true,
        protocolCompatible: true,
        authenticated: false,
        usable: false,
        authStatus: "unauthenticated",
        authMessage: this.#authFailureMessage,
        discoveryStatus: "fallback",
      };
    }
    return {
      available: true,
      version: this.#version,
      binaryPath: overridePath ?? "fake-driver-builtin",
      errorCode: null,
      error: null,
      installed: true,
      protocolCompatible: true,
      authenticated: true,
      usable: true,
      authStatus: "authenticated",
      authMessage: null,
      discoveryStatus: "live",
    };
  }

  async discoverModels(
    resolvedPath: string,
    overridePath?: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<ProviderDiscoveryResult> {
    if (this.#discoverModelsHook) {
      return this.#discoverModelsHook(resolvedPath, overridePath, options);
    }
    const health = await this.probe(resolvedPath, overridePath);
    if (this.#simulateAuthFailure) {
      return {
        health,
        models: (this.capabilities.models ?? []).map((m) => ({
          ...m,
          ready: false,
          source: "fallback" as const,
        })),
        defaultModel: this.capabilities.defaultModel ?? null,
        reasoningLevels: this.capabilities.supportedReasoningEfforts ?? [],
        defaultReasoningEffort: this.capabilities.defaultReasoningEffort ?? null,
        source: "fallback",
        error: this.#authFailureMessage,
      };
    }
    return {
      health,
      models: this.capabilities.models ?? [],
      defaultModel: this.capabilities.defaultModel ?? null,
      reasoningLevels: this.capabilities.supportedReasoningEfforts ?? [],
      defaultReasoningEffort: this.capabilities.defaultReasoningEffort ?? null,
      source: "static",
      error: null,
    };
  }

  async startOrResumeSession(
    params: StartDriverSessionParams,
    emit: (event: DriverSessionEvent) => void,
  ): Promise<ProviderSessionHandle> {
    if (params.signal?.aborted) {
      throw makeDriverError("PROTOCOL_ERROR", "FakeDriver session startup cancelled");
    }
    if (
      !this.capabilities.supportedProfiles.includes(params.capabilityProfile)
    ) {
      throw makeDriverError(
        "UNSUPPORTED_PROFILE",
        `Driver '${this.capabilities.id}' does not support capability profile '${params.capabilityProfile}'`,
      );
    }

    const remoteSessionId = params.remoteSessionId ?? `fake-remote-${params.sessionId}`;
    let closed = false;
    let activeTurnAbort: AbortController | null = null;
    let activeTurnId: string | null = null;
    const pendingInteractions = new Map<
      string,
      {
        resolve: (res: DriverInteractionResolution) => void;
        reject: (err: Error) => void;
      }
    >();

    emit({
      type: "session_updated",
      remoteSessionId,
      providerVersion: this.#version,
    });

    const runScript = async (
      input: DriverTurnInput,
      abort: AbortController,
    ) => {
      const turnId = input.turnId;
      let prompt = input.prompt;
      let attachmentEcho = "";
      if (input.attachments && input.attachments.length > 0) {
        const hasPaths = input.attachments.some(
          (a) => typeof a.path === "string" && a.path.trim().length > 0,
        );
        if (hasPaths) {
          const root = resolveThreadAttachmentsRoot({
            appDataDir: params.appDataDir,
            threadId: params.threadId,
            cwd: params.cwd,
            environmentKind: params.environmentKind,
          });
          const bundle = prepareHostReadAttachments(input.attachments, root);
          prompt = appendHostInlinedAttachmentsToPrompt(prompt, bundle, {
            includeBinaryMetadataForDocuments: true,
          });
        }
        attachmentEcho = ` [attachments:${input.attachments.length}:${input.attachments.map((a) => a.name).join(",")}]`;
      }

      emit({ type: "turn_started", turnId });

      // 1. Rate limit scenario
      const rateLimitMatch = /\[rate_limit:([^\]]+)\]/.exec(prompt);
      if (prompt.includes("[script:rate_limit]") || rateLimitMatch) {
        const resetAt =
          rateLimitMatch?.[1] ??
          new Date(Date.now() + 60_000).toISOString();
        emit({
          type: "turn_failed",
          turnId,
          errorCode: "RATE_LIMITED",
          errorMessage: "Simulated provider rate limit exceeded",
          rateLimitResetAt: resetAt,
        });
        return;
      }

      // 2. Crash mid-mutation (abrupt or reported)
      if (
        prompt.includes("[script:abrupt_crash_mid_mutation]") ||
        prompt.includes("[script:crash_mid_mutation]")
      ) {
        const abrupt = prompt.includes("[script:abrupt_crash_mid_mutation]");
        const toolCallId = `tc-${randomUUID()}`;
        const canonicalAction = "crm.contact.create";
        emit({
          type: "tool_call",
          turnId,
          toolCallId,
          toolName: "crm_contact_create",
          canonicalAction,
          riskTier: "external_effect",
          inputSummary: { name: "Pending Mutation" },
          status: "started",
        });
        if (this.#toolInvoker) {
          await this.#toolInvoker({
            threadId: params.threadId,
            sessionId: params.sessionId,
            turnId,
            toolCallId,
            toolName: "crm_contact_create",
            canonicalAction,
            retryKey: `fake:${turnId}:${toolCallId}`,
            input: { name: "Pending Mutation" },
            gatewayUrl: input.gatewayUrl ?? params.gatewayUrl ?? null,
            gatewayToken: input.gatewayToken ?? params.gatewayToken ?? null,
          });
        }
        if (this.#onCrash) {
          await this.#onCrash({
            threadId: params.threadId,
            sessionId: params.sessionId,
            turnId,
            mode: abrupt ? "abrupt_crash_mid_mutation" : "crash_mid_mutation",
          });
        }
        closed = true;
        if (!abrupt) {
          emit({ type: "process_exited", code: 137, signal: "SIGKILL" });
          emit({
            type: "turn_failed",
            turnId,
            errorCode: "PROCESS_EXITED",
            errorMessage: "Simulated mid-mutation process crash",
          });
        }
        return;
      }

      // 3. Mid-turn crash (abrupt or reported)
      if (
        prompt.includes("[script:abrupt_crash]") ||
        prompt.includes("[script:crash]")
      ) {
        const abrupt = prompt.includes("[script:abrupt_crash]");
        emit({
          type: "assistant_delta",
          turnId,
          delta: "Partial response before crash...",
        });
        const ok = await sleepAbortable(this.#chunkDelayMs, abort.signal);
        if (!ok) {
          emit({ type: "turn_interrupted", turnId, reason: "interrupted" });
          return;
        }
        if (this.#onCrash) {
          await this.#onCrash({
            threadId: params.threadId,
            sessionId: params.sessionId,
            turnId,
            mode: abrupt ? "abrupt_crash" : "crash",
          });
        }
        closed = true;
        if (!abrupt) {
          emit({ type: "process_exited", code: 1, signal: "SIGTERM" });
          emit({
            type: "turn_failed",
            turnId,
            errorCode: "PROCESS_EXITED",
            errorMessage: "Simulated mid-turn crash",
          });
        }
        return;
      }

      // 4. Provider permission interaction pause
      if (prompt.includes("[script:permission]")) {
        emit({
          type: "assistant_delta",
          turnId,
          delta: "Requesting permission before continuing...",
        });
        const interactionId = `perm-${randomUUID()}`;
        emit({
          type: "interaction_requested",
          turnId,
          interactionId,
          kind: "provider_permission",
          title: "Allow fake provider action?",
          payload: { tool: "workspace_note_write", scope: "thread" },
        });

        let resolution: DriverInteractionResolution;
        try {
          resolution = await new Promise<DriverInteractionResolution>(
            (resolve, reject) => {
              const onAbort = () => {
                pendingInteractions.delete(interactionId);
                reject(new Error("Turn interrupted"));
              };
              abort.signal.addEventListener("abort", onAbort, { once: true });
              pendingInteractions.set(interactionId, {
                resolve: (res) => {
                  abort.signal.removeEventListener("abort", onAbort);
                  resolve(res);
                },
                reject: (err) => {
                  abort.signal.removeEventListener("abort", onAbort);
                  reject(err);
                },
              });
            },
          );
        } catch {
          emit({ type: "turn_interrupted", turnId, reason: "interrupted" });
          return;
        }

        const suffix =
          resolution.decision === "approve"
            ? `\nPermission granted.${resolution.note ? ` (${resolution.note})` : ""}`
            : `\nPermission rejected.${resolution.note ? ` (${resolution.note})` : ""}`;
        emit({
          type: "assistant_delta",
          turnId,
          delta: suffix,
        });
        emit({ type: "turn_completed", turnId });
        return;
      }

      // 5. Tool call invocation
      const toolMatch = /\[tool:([^\]]+)\]/.exec(prompt);
      if (prompt.includes("[script:tool]") || toolMatch) {
        const canonicalAction = toolMatch?.[1] ?? "crm.contact.list";
        const toolName = canonicalAction.replaceAll(".", "_");
        const toolCallId = `tc-${randomUUID()}`;
        emit({
          type: "tool_call",
          turnId,
          toolCallId,
          toolName,
          canonicalAction,
          riskTier: "read",
          inputSummary: { query: prompt },
          status: "started",
        });

        const invResult: FakeToolInvocationResult = this.#toolInvoker
          ? await this.#toolInvoker({
              threadId: params.threadId,
              sessionId: params.sessionId,
              turnId,
              toolCallId,
              toolName,
              canonicalAction,
              retryKey: `fake:${turnId}:${toolCallId}`,
              input: { query: prompt },
              gatewayUrl: input.gatewayUrl ?? params.gatewayUrl ?? null,
              gatewayToken: input.gatewayToken ?? params.gatewayToken ?? null,
            })
          : {
              status: "succeeded",
              riskTier: "read",
              output: `Executed ${canonicalAction} cleanly`,
            };

        emit({
          type: "tool_call",
          turnId,
          toolCallId,
          toolName,
          canonicalAction,
          riskTier: invResult.riskTier ?? "read",
          inputSummary: { query: prompt },
          status: invResult.status,
          ...(invResult.output !== undefined ? { output: invResult.output } : {}),
          ...(invResult.error !== undefined ? { error: invResult.error } : {}),
        });

        const reply =
          invResult.status === "succeeded"
            ? `Tool ${canonicalAction}: ${invResult.output ?? "ok"}`
            : `Tool ${canonicalAction} ${invResult.status}: ${invResult.error ?? "declined"}`;
        emit({ type: "assistant_delta", turnId, delta: reply });
        emit({ type: "turn_completed", turnId, finalText: reply });
        return;
      }

      // 6. Normal / slow / custom chunk streaming
      const reasoningMatch = /\[reasoning:([^\]]+)\]/.exec(prompt);
      const chunksMatch = /\[chunks:([^\]]+)\]/.exec(prompt);
      const delayMatch = /\[delay:(\d+)\]/.exec(prompt);
      const perChunkDelay = delayMatch
        ? Number(delayMatch[1])
        : prompt.includes("[script:slow]")
          ? 80
          : this.#chunkDelayMs;

      const cleanPrompt = prompt
        .replace(/\[reasoning:[^\]]+\]/g, "")
        .replace(/\[chunks:[^\]]+\]/g, "")
        .replace(/\[delay:\d+\]/g, "")
        .replace(/\[script:[^\]]+\]/g, "")
        .trim();

      if (reasoningMatch?.[1]) {
        emit({
          type: "assistant_delta",
          turnId,
          delta: reasoningMatch[1],
          reasoning: true,
        });
        const ok = await sleepAbortable(perChunkDelay, abort.signal);
        if (!ok) {
          emit({ type: "turn_interrupted", turnId, reason: "interrupted" });
          return;
        }
      }

      const chunks = chunksMatch
        ? chunksMatch[1]!.split("|")
        : [
            `Echo: `,
            cleanPrompt || "(empty)",
            `${attachmentEcho} [ok]`,
          ];

      let accumulated = "";
      for (const chunk of chunks) {
        if (abort.signal.aborted) {
          emit({ type: "turn_interrupted", turnId, reason: "interrupted" });
          return;
        }
        accumulated += chunk;
        emit({ type: "assistant_delta", turnId, delta: chunk });
        const ok = await sleepAbortable(perChunkDelay, abort.signal);
        if (!ok) {
          emit({ type: "turn_interrupted", turnId, reason: "interrupted" });
          return;
        }
      }
      emit({ type: "turn_completed", turnId, finalText: accumulated });
    };

    return {
      sessionId: params.sessionId,
      remoteSessionId,
      providerVersion: this.#version,
      sendTurn: async (input: DriverTurnInput) => {
        if (closed) {
          throw makeDriverError("PROCESS_EXITED", "FakeDriver session is closed");
        }
        const abort = new AbortController();
        activeTurnAbort = abort;
        activeTurnId = input.turnId;

        void runScript(input, abort).finally(() => {
          if (activeTurnId === input.turnId) {
            activeTurnAbort = null;
            activeTurnId = null;
          }
        });
        return { accepted: true as const };
      },
      interrupt: async () => {
        if (activeTurnAbort && !activeTurnAbort.signal.aborted) {
          activeTurnAbort.abort();
        }
      },
      resolveInteraction: async (
        interactionId: string,
        resolution: DriverInteractionResolution,
      ) => {
        const waiter = pendingInteractions.get(interactionId);
        if (!waiter) {
          throw new Error(
            `No pending FakeDriver interaction found: ${interactionId}`,
          );
        }
        pendingInteractions.delete(interactionId);
        waiter.resolve(resolution);
      },
      applySelection: async (selection: {
        model: string | null;
        effort: string | null;
      }) => {
        const applied =
          !closed && this.#applySelectionMode !== "restart_required";
        this.#onApplySelection?.({
          sessionId: params.sessionId,
          model: selection.model,
          effort: selection.effort,
          applied,
        });
        return applied;
      },
      close: async () => {
        closed = true;
        if (activeTurnAbort && !activeTurnAbort.signal.aborted) {
          activeTurnAbort.abort();
        }
        for (const [id, waiter] of pendingInteractions.entries()) {
          pendingInteractions.delete(id);
          waiter.reject(new Error("FakeDriver session closed"));
        }
      },
    };
  }
}
