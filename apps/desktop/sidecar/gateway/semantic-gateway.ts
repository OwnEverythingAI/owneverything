import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { scrubStorageUrls } from "@owneverything/contracts";
import { assertGrantedWorkingDir, pinDirectoryIdentity } from "../policy.ts";
import type { ExecutionPolicy, RiskTier, TierDecision } from "../providers/types.ts";
import {
  executeReferenceToolAsync,
  getReferenceToolDescriptors,
  isReferenceToolName,
  type ReferenceRepoRoot,
} from "../reference-tools.ts";
import {
  getSubthreadToolDescriptors,
  isSubthreadToolName,
  type SubthreadToolExecutor,
} from "../subthread-tools.ts";
import type { ThreadStore } from "../store/thread-store.ts";
import type {
  ThreadEvent,
  ToolExecution,
  ToolExecutionStatus,
} from "../types.ts";
import { WorkspaceActionError, type WorkspaceClient } from "../workspace-client.ts";
import type {
  WorkspaceConnectionRecord,
  WorkspaceConnectionRegistry,
} from "../workspace-connection.ts";

const VALID_RISK_TIERS = new Set<RiskTier>([
  "read",
  "internal_write",
  "external_effect",
  "destructive",
  "admin",
]);

const VALID_TIER_DECISIONS = new Set<TierDecision>(["allow", "confirm", "deny"]);

const EPHEMERAL_STORAGE_RESULT_KEYS = new Set([
  "uploadUrl",
  "uploadHeaders",
]);

function redactToolReceiptValue(
  canonicalAction: string,
  value: unknown,
  depth = 0,
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") return scrubStorageUrls(value);
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactToolReceiptValue(canonicalAction, item, depth + 1),
    );
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (EPHEMERAL_STORAGE_RESULT_KEYS.has(k)) {
        out[k] = "[REDACTED]";
        continue;
      }
      if (canonicalAction === "studio.asset.previewUrl" && k === "url") {
        out[k] = "[REDACTED]";
        continue;
      }
      out[k] = redactToolReceiptValue(canonicalAction, v, depth + 1);
    }
    return out;
  }
  return value;
}

class GatewayAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayAuthError";
  }
}

const HYBRID_META_TOOLS = new Set([
  "actions_search",
  "actions_describe",
  "actions_read",
  "actions_run",
  "actions_run_destructive",
]);

const APPROVAL_READ_ALLOWLIST = new Set([
  "workspace_approval_list",
  "workspace_approval_get",
  "workspace_approval_count",
  "workspace_approval_policy_get",
]);

const SCHEDULE_READ_ALLOWLIST = new Set([
  "automations_schedule_list",
  "automations_schedule_get",
  "automations_schedule_runs",
]);

const ALWAYS_BLOCKED_PREFIXES = [
  "workspace_personal_token",
  "workspace_personaltoken",
  "workspace_app",
  "workspace_connection",
  "workspace_agent_credential",
  "workspace_agentcredential",
  "agents_paired",
  "agents_provider",
  "agents_budget",
  "external_apps",
  "team",
  "automations_schedule_claim_paired",
  "automations_schedule_claimpaired",
  "automations_schedule_report_paired",
  "automations_schedule_reportpaired",
] as const;

const MODULE_OR_TYPE_RE = /^[a-z][a-z0-9-]{0,79}$/;
const RECORD_ID_RE = /^[^\s\u0000-\u001f\u007f]+$/;

const DEFAULT_HYBRID_TOOLS_CACHE_TTL_MS = 60_000;
const DEFAULT_HYBRID_TOOLS_MAX_STALE_AGE_MS = 10 * 60_000;
const DEFAULT_UPSTREAM_CATALOG_FETCH_TIMEOUT_MS = 30_000;
export const AGY_TOOLS_LIST_UPSTREAM_TIMEOUT_MS = 3_800;

export interface CatalogActionMeta {
  readonly mcpName: string;
  readonly canonicalName: string;
  readonly riskTier: RiskTier;
  readonly mutation: boolean;
  readonly destructive: boolean;
  readonly external: boolean;
}

interface ConnectionCatalog {
  readonly key: string;
  readonly catalogVersion: string | null;
  readonly byName: ReadonlyMap<string, CatalogActionMeta>;
  readonly entries: readonly CatalogActionMeta[];
}

interface CachedHybridTools {
  readonly key: string;
  readonly catalogVersion: string | null;
  readonly rawTools: readonly Record<string, unknown>[];
  readonly fetchedAtMs: number;
}

export interface GatewaySessionBinding {
  readonly sessionId?: string | undefined;
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly generation: number;
  readonly executionPolicy: ExecutionPolicy;
  readonly principalKind: string;
  readonly triggerKind: string;
  readonly actorKind?: "user" | "agent" | undefined;
  readonly agentId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly expiresAtMs?: number | null | undefined;
  readonly upstreamClient?: WorkspaceClient | undefined;
  readonly referenceRoots?: readonly ReferenceRepoRoot[] | undefined;
  readonly getGrantedFolders?: (() => readonly string[]) | undefined;
  readonly grantedFolders?: readonly string[] | undefined;
  readonly referenceOnly?: boolean | undefined;
  readonly subthreadToolExecutor?: SubthreadToolExecutor | undefined;
  /**
   * Optional per-session soft deadline in ms for upstream `tools/list` waits
   * (e.g. `AGY_TOOLS_LIST_UPSTREAM_TIMEOUT_MS` for `agy` sessions whose ACP
   * client cancels MCP setup after 5s). Omit/null for providers without a
   * tight startup cutoff so slow cold upstreams don't drop workspace tools.
   */
  readonly toolsListUpstreamTimeoutMs?: number | null | undefined;
}

export interface IssuedGatewaySession {
  readonly sessionId: string;
  readonly token: string;
  readonly url: string;
  readonly mcpUrl: string;
}

export interface ResolveConfirmationParams {
  readonly interactionId: string;
  readonly decision: "approve" | "reject";
  readonly note?: string | undefined;
  readonly expectedBinding?: {
    readonly canonicalAction: string;
    readonly argsHash: string;
    readonly retryKey: string;
  } | undefined;
}

export interface PendingApprovalCreatedEvent {
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceConnectionId: string;
  readonly workspaceName: string;
  readonly approvalId: string;
  readonly canonicalAction: string;
  readonly viaTool: string;
  readonly riskTier: RiskTier;
  readonly inputSummary: Record<string, unknown>;
}

export interface TurnWaitingChangedEvent {
  readonly threadId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly waiting: boolean;
}

export interface SemanticMcpGatewayHooks {
  readonly onThreadEvent?: ((event: ThreadEvent) => void) | undefined;
  readonly onPendingApprovalCreated?:
    | ((event: PendingApprovalCreatedEvent) => void | Promise<void>)
    | undefined;
  readonly onTurnWaitingChanged?:
    | ((event: TurnWaitingChangedEvent) => void)
    | undefined;
  readonly onDiagnostic?: ((message: string) => void) | undefined;
}

export type ExternalReadPolicy = "workspace_read" | "confirm" | "external_effect";

export interface SemanticMcpGatewayOptions {
  readonly registry: WorkspaceConnectionRegistry;
  readonly store: ThreadStore;
  readonly trustedOrigins?: readonly string[] | undefined;
  readonly maxBodyBytes?: number | undefined;
  readonly externalReadPolicy?: ExternalReadPolicy | undefined;
  readonly hooks?: SemanticMcpGatewayHooks | undefined;
  /** Cache TTL in ms for workspace hybrid `tools/list` results (default 60s). */
  readonly hybridToolsCacheTtlMs?: number | undefined;
  /**
   * Maximum age in ms for serving a stale hybrid `tools/list` entry as a
   * fallback during slow/failing refreshes (default 10 minutes).
   */
  readonly hybridToolsMaxStaleAgeMs?: number | undefined;
  /**
   * Optional gateway-wide default deadline in ms for upstream `tools/list`
   * waits when a session does not specify `toolsListUpstreamTimeoutMs`
   * (default null = unbounded except for the hard upstream fetch timeout).
   */
  readonly toolsListUpstreamTimeoutMs?: number | null | undefined;
  /**
   * Hard abort timeout in ms for each upstream catalog / hybrid `tools/list`
   * fetch so hung sockets never wedge shared pending promises (default 30s).
   */
  readonly upstreamCatalogFetchTimeoutMs?: number | undefined;
}

interface ActiveSessionState {
  readonly sessionId: string;
  readonly tokenDigest: Buffer;
  readonly threadId: string;
  turnId: string;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly generation: number;
  executionPolicy: ExecutionPolicy;
  principalKind: string;
  triggerKind: string;
  actorKind: "user" | "agent";
  agentId: string | null;
  runId: string | null;
  readonly expiresAtMs: number | null;
  readonly upstreamClient?: WorkspaceClient | undefined;
  readonly referenceRoots: readonly ReferenceRepoRoot[];
  readonly getGrantedFolders: () => readonly string[];
  readonly referenceOnly: boolean;
  readonly subthreadToolExecutor?: SubthreadToolExecutor | undefined;
  readonly toolsListUpstreamTimeoutMs: number | null;
  revoked: boolean;
}

interface PendingConfirmation {
  readonly interactionId: string;
  readonly executionId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly canonicalAction: string;
  readonly argsHash: string;
  readonly retryKey: string;
  settled: boolean;
  resolve: (outcome: {
    readonly approved: boolean;
    readonly expired?: boolean;
    readonly note?: string | undefined;
  }) => void;
}

export interface ExtractedRecordReference {
  readonly module: string;
  readonly type: string;
  readonly id: string;
  readonly label?: string | undefined;
}

function normalizeActionForms(raw: string): readonly string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const snake = trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const compact = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return snake === compact ? [snake] : [snake, compact];
}

function matchesPrefix(norm: string, prefix: string): boolean {
  return norm === prefix || norm.startsWith(`${prefix}_`);
}

export function isUnattendedPrincipal(
  principalKind: string,
  triggerKind: string,
): boolean {
  const p = principalKind.trim().toLowerCase();
  const t = triggerKind.trim().toLowerCase();
  if (p !== "human") return true;
  return (
    t === "scheduled" ||
    t === "automation" ||
    t === "unattended" ||
    t === "paired_schedule" ||
    t === "agent_run"
  );
}

export function isScheduleMutationOrPublishAction(actionName: string): boolean {
  for (const norm of normalizeActionForms(actionName)) {
    if (matchesPrefix(norm, "automations_automation_publish")) {
      return true;
    }
    if (
      matchesPrefix(norm, "automations_schedule") &&
      !SCHEDULE_READ_ALLOWLIST.has(norm) &&
      !matchesPrefix(norm, "automations_schedule_claim_paired") &&
      !matchesPrefix(norm, "automations_schedule_claimpaired") &&
      !matchesPrefix(norm, "automations_schedule_report_paired") &&
      !matchesPrefix(norm, "automations_schedule_reportpaired")
    ) {
      return true;
    }
  }
  return false;
}

export function isScheduleMutationAction(actionName: string): boolean {
  for (const norm of normalizeActionForms(actionName)) {
    if (
      matchesPrefix(norm, "automations_schedule") &&
      !SCHEDULE_READ_ALLOWLIST.has(norm) &&
      !matchesPrefix(norm, "automations_schedule_claim_paired") &&
      !matchesPrefix(norm, "automations_schedule_claimpaired") &&
      !matchesPrefix(norm, "automations_schedule_report_paired") &&
      !matchesPrefix(norm, "automations_schedule_reportpaired")
    ) {
      return true;
    }
  }
  return false;
}

export function evaluateHardBlock(
  actionName: string,
  principalKind: string,
  triggerKind: string,
): { readonly blocked: boolean; readonly reason?: string } {
  const forms = normalizeActionForms(actionName);
  if (forms.length === 0) {
    return { blocked: true, reason: "Empty action name" };
  }

  for (const norm of forms) {
    if (matchesPrefix(norm, "workspace_approval")) {
      if (!APPROVAL_READ_ALLOWLIST.has(norm)) {
        return {
          blocked: true,
          reason: `Action "${actionName}" is blocked: workspace approval mutations are human-only in trusted UI`,
        };
      }
      return { blocked: false };
    }

    for (const prefix of ALWAYS_BLOCKED_PREFIXES) {
      if (matchesPrefix(norm, prefix)) {
        return {
          blocked: true,
          reason: `Action "${actionName}" is blocked by desktop gateway security policy`,
        };
      }
    }
  }

  if (
    isScheduleMutationOrPublishAction(actionName) &&
    (isUnattendedPrincipal(principalKind, triggerKind) ||
      triggerKind.trim().toLowerCase() === "subthread_report")
  ) {
    return {
      blocked: true,
      reason: `Action "${actionName}" is blocked for unattended/automation/subthread-report runs`,
    };
  }

  return { blocked: false };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function toMcpToolName(actionName: string): string {
  return actionName.replace(/[^A-Za-z0-9_-]/g, "_");
}

function summarizeInput(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(input as Record<string, unknown>).slice(0, 20);
    for (const [k, v] of entries) {
      if (typeof v === "string" && v.length > 500) {
        out[k] = `${v.slice(0, 500)}…`;
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  return { value: input ?? null };
}

function isRecordReferenceLike(
  value: unknown,
): value is { module: string; type: string; id: string; label?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r["module"] === "string" &&
    MODULE_OR_TYPE_RE.test(r["module"]) &&
    typeof r["type"] === "string" &&
    MODULE_OR_TYPE_RE.test(r["type"]) &&
    typeof r["id"] === "string" &&
    r["id"].length >= 1 &&
    r["id"].length <= 200 &&
    RECORD_ID_RE.test(r["id"])
  );
}

const NAVIGABLE_RECORD_MODULES = new Set([
  "crm",
  "projects",
  "support",
  "inbox",
  "documents",
  "memory",
]);

const MAX_RECORD_REFS_PER_CALL = 10;

const RECORD_ENVELOPE_KEYS = [
  "record",
  "target",
  "reference",
  "items",
  "data",
  "results",
  "records",
  "references",
  "companies",
  "contacts",
  "deals",
  "tasks",
  "projects",
  "tickets",
  "threads",
  "documents",
  "entries",
] as const;

function normalizeRecordModule(mod: string): string {
  const lower = mod.trim().toLowerCase();
  return lower === "docs" ? "documents" : lower;
}

function pickRecordLabel(
  obj: Record<string, unknown>,
  entity: string,
  id: string,
): string {
  for (const key of ["title", "name", "subject", "companyName", "email"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return `${entity} ${id}`;
}

export function extractRecordReferences(
  canonicalAction: string,
  result: unknown,
): ExtractedRecordReference[] {
  const found = new Map<string, ExtractedRecordReference>();
  const addRef = (ref: ExtractedRecordReference) => {
    if (found.size >= MAX_RECORD_REFS_PER_CALL) return;
    const normalizedMod = normalizeRecordModule(ref.module);
    if (!NAVIGABLE_RECORD_MODULES.has(normalizedMod)) return;
    const normalizedRef: ExtractedRecordReference = {
      ...ref,
      module: normalizedMod,
    };
    const key = `${normalizedRef.module}:${normalizedRef.type}:${normalizedRef.id}`;
    if (!found.has(key)) {
      found.set(key, normalizedRef);
    }
  };

  const parts = canonicalAction.split(".");
  const rawActionMod = parts[0] ? normalizeRecordModule(parts[0]) : "";
  const rawActionEntity = parts[1] ?? "";
  const canInferFromAction =
    NAVIGABLE_RECORD_MODULES.has(rawActionMod) &&
    MODULE_OR_TYPE_RE.test(rawActionMod) &&
    MODULE_OR_TYPE_RE.test(rawActionEntity);

  const visit = (node: unknown, depth: number, inferIdAtNode: boolean) => {
    if (
      found.size >= MAX_RECORD_REFS_PER_CALL ||
      depth > 4 ||
      node === null ||
      node === undefined
    ) {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 50)) {
        if (found.size >= MAX_RECORD_REFS_PER_CALL) break;
        visit(item, depth + 1, inferIdAtNode);
      }
      return;
    }
    if (typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (isRecordReferenceLike(obj)) {
      addRef({
        module: obj.module,
        type: obj.type,
        id: obj.id,
        ...(typeof obj["label"] === "string" && obj["label"].trim()
          ? { label: obj["label"].trim() }
          : {}),
      });
    } else if (
      inferIdAtNode &&
      canInferFromAction &&
      typeof obj["id"] === "string"
    ) {
      const id = obj["id"];
      if (RECORD_ID_RE.test(id) && id.length >= 1 && id.length <= 200) {
        addRef({
          module: rawActionMod,
          type: rawActionEntity,
          id,
          label: pickRecordLabel(obj, rawActionEntity, id),
        });
      }
    }

    const rec = node as Record<string, unknown>;
    for (const key of RECORD_ENVELOPE_KEYS) {
      if (found.size >= MAX_RECORD_REFS_PER_CALL) break;
      if (rec[key] !== undefined) {
        visit(rec[key], depth + 1, true);
      }
    }
  };

  const payloads = extractToolPayloads(result);
  for (const payload of payloads) {
    if (found.size >= MAX_RECORD_REFS_PER_CALL) break;
    visit(payload, 0, true);
  }

  return Array.from(found.values());
}

function extractPendingApprovalId(result: unknown): string | null {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const direct = (result as Record<string, unknown>)["pendingApprovalId"];
    if (typeof direct === "string" && direct.trim().length > 0) {
      return direct.trim();
    }
  }
  for (const payload of extractToolPayloads(result)) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      continue;
    }
    const obj = payload as Record<string, unknown>;
    if (
      obj["status"] === "pending_approval" &&
      typeof obj["approvalId"] === "string" &&
      obj["approvalId"].trim().length > 0
    ) {
      return obj["approvalId"].trim();
    }
    if (
      typeof obj["pendingApprovalId"] === "string" &&
      obj["pendingApprovalId"].trim().length > 0
    ) {
      return obj["pendingApprovalId"].trim();
    }
  }
  return null;
}

function extractToolPayloads(result: unknown): unknown[] {
  const out: unknown[] = [];
  if (!result || typeof result !== "object") return out;
  const r = result as Record<string, unknown>;
  if (r["structuredContent"] && typeof r["structuredContent"] === "object") {
    out.push(r["structuredContent"]);
  }
  if (Array.isArray(r["content"])) {
    for (const item of r["content"]) {
      if (
        item &&
        typeof item === "object" &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        try {
          out.push(JSON.parse((item as { text: string }).text) as unknown);
        } catch {
          // Non-JSON text content
        }
      }
    }
  }
  return out;
}

function parseJsonRpcPayload(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function sendJsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(json);
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  id: unknown,
  code: number,
  message: string,
): void {
  sendJsonResponse(res, status, {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

function extractScheduleIdFromInputOrResult(
  input: unknown,
  result?: unknown,
): string | null {
  const fromObj = (obj: unknown): string | null => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    const rec = obj as Record<string, unknown>;
    const candidate = rec["scheduleId"] ?? rec["id"];
    return typeof candidate === "string" && candidate.trim()
      ? candidate.trim()
      : null;
  };
  const direct = fromObj(input);
  if (direct) return direct;
  if (result !== undefined) {
    for (const payload of extractToolPayloads(result)) {
      const fromRes = fromObj(payload);
      if (fromRes) return fromRes;
    }
  }
  return null;
}

function extractScheduleIdAndRunTargets(
  canonicalAction: string,
  input: unknown,
  result?: unknown,
): string | null {
  if (!isScheduleMutationAction(canonicalAction)) return null;
  return extractScheduleIdFromInputOrResult(input, result);
}

export class SemanticMcpGateway {
  readonly #registry: WorkspaceConnectionRegistry;
  readonly #store: ThreadStore;
  readonly #trustedOrigins: ReadonlySet<string>;
  readonly #maxBodyBytes: number;
  readonly #externalReadPolicy: ExternalReadPolicy;
  readonly #hooks: SemanticMcpGatewayHooks;
  readonly #hybridToolsCacheTtlMs: number;
  readonly #hybridToolsMaxStaleAgeMs: number;
  readonly #toolsListUpstreamTimeoutMs: number | null;
  readonly #upstreamCatalogFetchTimeoutMs: number;

  readonly #sessions = new Map<string, ActiveSessionState>();
  readonly #fencedTurns = new Map<string, Set<string>>();
  readonly #fencedTurnIds = new Set<string>();
  readonly #catalogs = new Map<string, ConnectionCatalog>();
  readonly #pendingCatalogFetches = new Map<string, Promise<ConnectionCatalog>>();
  readonly #hybridTools = new Map<string, CachedHybridTools>();
  readonly #pendingHybridFetches = new Map<string, Promise<CachedHybridTools>>();
  readonly #catalogEpoch = new Map<string, number>();
  readonly #runPrincipalCatalogVersions = new Map<string, string>();
  readonly #connectionFetchControllers = new Map<string, AbortController>();
  readonly #lastObservedConnectionState = new Map<
    string,
    {
      readonly status: string;
      readonly memberRole: string;
      readonly memberId: string;
      readonly generation: number;
    }
  >();
  readonly #shutdownController = new AbortController();
  readonly #pendingConfirmations = new Map<string, PendingConfirmation>();
  readonly #inflightDispatches = new Map<
    string,
    Set<{
      readonly executionId: string;
      readonly sessionId: string;
      readonly abortController: AbortController;
      readonly done: Promise<void>;
      phase: "pre_dispatch" | "dispatched";
    }>
  >();
  readonly #pendingSettlements = new Map<string, Set<Promise<void>>>();
  readonly #turnWaitingListeners = new Set<(event: TurnWaitingChangedEvent) => void>();
  readonly #sockets = new Set<Socket>();

  #server: Server | null = null;
  #port: number | null = null;
  #closed = false;
  #unsubscribeRevocation: (() => void) | null = null;
  #unsubscribeChange: (() => void) | null = null;

  constructor(options: SemanticMcpGatewayOptions) {
    this.#registry = options.registry;
    this.#store = options.store;
    this.#trustedOrigins = new Set(options.trustedOrigins ?? []);
    this.#maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;
    this.#externalReadPolicy = options.externalReadPolicy ?? "external_effect";
    this.#hooks = options.hooks ?? {};
    this.#hybridToolsCacheTtlMs =
      options.hybridToolsCacheTtlMs ?? DEFAULT_HYBRID_TOOLS_CACHE_TTL_MS;
    this.#hybridToolsMaxStaleAgeMs =
      options.hybridToolsMaxStaleAgeMs ?? DEFAULT_HYBRID_TOOLS_MAX_STALE_AGE_MS;
    this.#toolsListUpstreamTimeoutMs =
      options.toolsListUpstreamTimeoutMs ?? null;
    this.#upstreamCatalogFetchTimeoutMs =
      options.upstreamCatalogFetchTimeoutMs ??
      DEFAULT_UPSTREAM_CATALOG_FETCH_TIMEOUT_MS;

    for (const existing of this.#registry.listConnections()) {
      this.#lastObservedConnectionState.set(existing.id, {
        status: existing.status,
        memberRole: existing.memberRole,
        memberId: existing.memberId,
        generation: existing.generation,
      });
    }

    this.#unsubscribeRevocation = this.#registry.onRevocation((ev) => {
      this.revokeConnectionSessions(
        ev.workspaceConnectionId,
        ev.previousMemberId,
        ev.previousGeneration,
      );
      this.invalidateCatalog(ev.workspaceConnectionId, { abortInFlight: true });
    });

    this.#unsubscribeChange = this.#registry.onChange((conn) => {
      const prev = this.#lastObservedConnectionState.get(conn.id);
      this.#lastObservedConnectionState.set(conn.id, {
        status: conn.status,
        memberRole: conn.memberRole,
        memberId: conn.memberId,
        generation: conn.generation,
      });
      if (conn.status !== "connected") {
        // Drop and abort any hung/in-flight prewarm or catalog fetches when leaving connected.
        this.invalidateCatalog(conn.id, { abortInFlight: true });
        return;
      }
      if (
        prev &&
        (prev.status !== "connected" ||
          prev.memberRole !== conn.memberRole ||
          prev.memberId !== conn.memberId ||
          prev.generation !== conn.generation)
      ) {
        const abortInFlight =
          prev.status !== "connected" ||
          prev.memberId !== conn.memberId ||
          prev.generation !== conn.generation;
        this.invalidateCatalog(conn.id, { abortInFlight });
      }
    });
  }

  get port(): number | null {
    return this.#port;
  }

  get baseUrl(): string | null {
    return this.#port !== null ? `http://127.0.0.1:${this.#port}` : null;
  }

  async start(): Promise<{ readonly port: number; readonly baseUrl: string }> {
    if (this.#server && this.#port !== null) {
      return { port: this.#port, baseUrl: this.baseUrl! };
    }
    if (this.#closed) {
      throw new Error("SemanticMcpGateway is closed");
    }

    const server = http.createServer((req, res) => {
      void this.#handleHttpRequest(req, res);
    });
    // Confirmation waits can exceed Node's 300s default requestTimeout.
    server.requestTimeout = 0;

    server.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => {
        this.#sockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Failed to bind SemanticMcpGateway loopback port");
    }

    this.#server = server;
    this.#port = addr.port;
    return { port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#shutdownController.abort();
    for (const ctrl of this.#connectionFetchControllers.values()) {
      ctrl.abort();
    }
    this.#connectionFetchControllers.clear();
    this.#unsubscribeRevocation?.();
    this.#unsubscribeRevocation = null;
    this.#unsubscribeChange?.();
    this.#unsubscribeChange = null;
    this.#catalogs.clear();
    this.#pendingCatalogFetches.clear();
    this.#hybridTools.clear();
    this.#pendingHybridFetches.clear();
    this.#runPrincipalCatalogVersions.clear();
    this.#lastObservedConnectionState.clear();

    for (const session of this.#sessions.values()) {
      session.revoked = true;
    }
    this.#sessions.clear();

    for (const pending of Array.from(this.#pendingConfirmations.values())) {
      this.#expirePendingConfirmation(pending, "gateway_closed");
    }

    const server = this.#server;
    this.#server = null;
    this.#port = null;

    for (const socket of this.#sockets) {
      socket.destroy();
    }
    this.#sockets.clear();

    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  issueSession(binding: GatewaySessionBinding): IssuedGatewaySession {
    if (this.#closed) {
      throw new Error("SemanticMcpGateway is closed");
    }
    const conn = this.#registry.getConnection(binding.workspaceConnectionId);
    const hasReferenceRoots = Boolean(
      binding.referenceRoots && binding.referenceRoots.length > 0,
    );
    const allowOfflineReferenceOnly =
      (hasReferenceRoots || Boolean(binding.referenceOnly)) &&
      conn?.status === "offline";
    if (
      !conn ||
      (conn.status !== "connected" && !allowOfflineReferenceOnly) ||
      conn.memberId !== binding.memberId ||
      conn.generation !== binding.generation
    ) {
      throw new Error(
        `Cannot bind gateway session: workspace connection "${binding.workspaceConnectionId}" is not active for (${binding.memberId}, gen ${binding.generation})`,
      );
    }

    const sessionId = binding.sessionId?.trim() || `gw-${randomUUID()}`;
    const token = `oe_gw_${randomBytes(32).toString("base64url")}`;
    const fallbackGrantedFolders = [...(binding.grantedFolders ?? [])];
    const pinnedReferenceRoots: ReferenceRepoRoot[] = (
      binding.referenceRoots ?? []
    ).map((root) => {
      if (root.pinnedIdentity) return root;
      try {
        return {
          ...root,
          pinnedIdentity: pinDirectoryIdentity(root.rootPath),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `PIN_FAILED: Unable to pin reference repository root "${root.rootPath}": ${msg}`,
        );
      }
    });
    const state: ActiveSessionState = {
      sessionId,
      tokenDigest: sha256Digest(token),
      threadId: binding.threadId,
      turnId: binding.turnId,
      workspaceConnectionId: binding.workspaceConnectionId,
      memberId: binding.memberId,
      generation: binding.generation,
      executionPolicy: binding.executionPolicy,
      principalKind: binding.principalKind,
      triggerKind: binding.triggerKind,
      actorKind:
        binding.actorKind ??
        (binding.principalKind === "automation" &&
        binding.triggerKind === "agent_run"
          ? "agent"
          : "user"),
      agentId: binding.agentId ?? null,
      runId: binding.runId ?? null,
      expiresAtMs: binding.expiresAtMs ?? null,
      upstreamClient: binding.upstreamClient,
      referenceRoots: pinnedReferenceRoots,
      getGrantedFolders:
        binding.getGrantedFolders ?? (() => fallbackGrantedFolders),
      referenceOnly: Boolean(binding.referenceOnly),
      subthreadToolExecutor: binding.subthreadToolExecutor,
      toolsListUpstreamTimeoutMs: binding.toolsListUpstreamTimeoutMs ?? null,
      revoked: false,
    };
    this.#sessions.set(sessionId, state);

    const origin = this.baseUrl ?? "http://127.0.0.1:0";
    return {
      sessionId,
      token,
      url: `${origin}/mcp/${sessionId}`,
      mcpUrl: `${origin}/mcp`,
    };
  }

  updateSessionTurn(
    sessionId: string,
    update: {
      readonly turnId: string;
      readonly executionPolicy?: ExecutionPolicy | undefined;
      readonly principalKind?: string | undefined;
      readonly triggerKind?: string | undefined;
    },
  ): void {
    const state = this.#sessions.get(sessionId);
    if (!state || state.revoked) {
      throw new Error(`Gateway session "${sessionId}" is not active`);
    }
    if (this.#fencedTurns.get(sessionId)?.has(update.turnId)) {
      throw new Error(`Turn "${update.turnId}" has been fenced/interrupted`);
    }
    state.turnId = update.turnId;
    if (update.executionPolicy) {
      state.executionPolicy = update.executionPolicy;
    }
    if (update.principalKind) {
      state.principalKind = update.principalKind;
    }
    if (update.triggerKind) {
      state.triggerKind = update.triggerKind;
    }
  }

  onTurnWaitingChanged(
    listener: (event: TurnWaitingChangedEvent) => void,
  ): () => void {
    this.#turnWaitingListeners.add(listener);
    return () => {
      this.#turnWaitingListeners.delete(listener);
    };
  }

  #emitTurnWaitingChanged(event: TurnWaitingChangedEvent): void {
    this.#hooks.onTurnWaitingChanged?.(event);
    for (const listener of this.#turnWaitingListeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures
      }
    }
  }

  #hasActiveConfirmationForTurn(turnId: string): boolean {
    for (const p of this.#pendingConfirmations.values()) {
      if (p.turnId === turnId && !p.settled) return true;
    }
    return false;
  }

  #trackSettlement(turnId: string, promise: Promise<void>): void {
    let set = this.#pendingSettlements.get(turnId);
    if (!set) {
      set = new Set();
      this.#pendingSettlements.set(turnId, set);
    }
    const tracked = promise.finally(() => {
      set!.delete(tracked);
      if (set!.size === 0) {
        this.#pendingSettlements.delete(turnId);
      }
    });
    set.add(tracked);
  }

  fenceTurn(sessionId: string, turnId: string): number {
    let fenced = this.#fencedTurns.get(sessionId);
    if (!fenced) {
      fenced = new Set<string>();
      this.#fencedTurns.set(sessionId, fenced);
    }
    fenced.add(turnId);
    const inflight = this.#inflightDispatches.get(turnId);
    if (inflight) {
      for (const entry of inflight) {
        if (entry.sessionId === sessionId) {
          entry.abortController.abort();
        }
      }
    }
    return this.cancelPendingForTurn(turnId, sessionId);
  }

  async fenceTurnAndAwait(
    sessionId: string,
    turnId: string,
    timeoutMs = 1_500,
  ): Promise<void> {
    this.fenceTurn(sessionId, turnId);
    await this.#awaitTurnSettled(turnId, sessionId, timeoutMs);
  }

  async cancelPendingForTurnAndAwait(
    turnId: string,
    sessionId?: string,
    timeoutMs = 1_500,
  ): Promise<void> {
    if (!sessionId) {
      this.#fencedTurnIds.add(turnId);
    }
    this.cancelPendingForTurn(turnId, sessionId);
    const inflight = this.#inflightDispatches.get(turnId);
    if (inflight) {
      for (const entry of inflight) {
        if (!sessionId || entry.sessionId === sessionId) {
          entry.abortController.abort();
        }
      }
    }
    await this.#awaitTurnSettled(turnId, sessionId, timeoutMs);
  }

  async #awaitTurnSettled(
    turnId: string,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<void> {
    const promises: Promise<void>[] = [];
    const inflight = this.#inflightDispatches.get(turnId);
    if (inflight) {
      for (const entry of inflight) {
        if (!sessionId || entry.sessionId === sessionId) {
          promises.push(entry.done);
        }
      }
    }
    const settlements = this.#pendingSettlements.get(turnId);
    if (settlements) {
      for (const p of settlements) {
        promises.push(p);
      }
    }
    if (promises.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(promises),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  cancelPendingForTurn(turnId: string, sessionId?: string): number {
    let cancelled = 0;
    for (const pending of Array.from(this.#pendingConfirmations.values())) {
      if (
        pending.turnId === turnId &&
        (!sessionId || pending.sessionId === sessionId) &&
        !pending.settled
      ) {
        this.#expirePendingConfirmation(pending, "turn_interrupted");
        cancelled++;
      }
    }
    return cancelled;
  }

  revokeSession(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (!state) return;
    state.revoked = true;
    this.#sessions.delete(sessionId);
    this.#fencedTurns.delete(sessionId);
    for (const pending of Array.from(this.#pendingConfirmations.values())) {
      if (pending.sessionId === sessionId) {
        this.#expirePendingConfirmation(pending, "session_revoked");
      }
    }
  }

  revokeConnectionSessions(
    workspaceConnectionId: string,
    previousMemberId?: string,
    previousGeneration?: number,
  ): void {
    for (const [sessionId, state] of Array.from(this.#sessions.entries())) {
      if (state.workspaceConnectionId !== workspaceConnectionId) continue;
      const matchesGeneration =
        previousGeneration === undefined ||
        state.generation <= previousGeneration;
      const matchesMember =
        previousMemberId === undefined || state.memberId === previousMemberId;
      if (matchesGeneration || matchesMember) {
        state.revoked = true;
        this.#sessions.delete(sessionId);
        this.#fencedTurns.delete(sessionId);
        for (const pending of Array.from(this.#pendingConfirmations.values())) {
          if (pending.sessionId === sessionId) {
            this.#expirePendingConfirmation(pending, "connection_revoked");
          }
        }
      }
    }
  }

  #signalForConnectionFetch(workspaceConnectionId: string): AbortSignal {
    let controller = this.#connectionFetchControllers.get(workspaceConnectionId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.#connectionFetchControllers.set(workspaceConnectionId, controller);
    }
    const signals: AbortSignal[] = [
      this.#shutdownController.signal,
      controller.signal,
    ];
    if (this.#upstreamCatalogFetchTimeoutMs > 0) {
      signals.push(AbortSignal.timeout(this.#upstreamCatalogFetchTimeoutMs));
    }
    return AbortSignal.any(signals);
  }

  #abortConnectionCatalogFetches(workspaceConnectionId: string): void {
    const controller = this.#connectionFetchControllers.get(workspaceConnectionId);
    if (controller) {
      this.#connectionFetchControllers.delete(workspaceConnectionId);
      controller.abort();
    }
    this.#clearPendingCatalogFetches(workspaceConnectionId);
  }

  #clearPendingCatalogFetches(workspaceConnectionId: string): void {
    const prefix = `${workspaceConnectionId}:`;
    for (const key of Array.from(this.#pendingCatalogFetches.keys())) {
      if (key.startsWith(prefix)) {
        this.#pendingCatalogFetches.delete(key);
      }
    }
    for (const key of Array.from(this.#pendingHybridFetches.keys())) {
      if (key.startsWith(prefix)) {
        this.#pendingHybridFetches.delete(key);
      }
    }
  }

  invalidateCatalog(
    workspaceConnectionId: string,
    options?: { readonly abortInFlight?: boolean },
  ): void {
    const nextEpoch = (this.#catalogEpoch.get(workspaceConnectionId) ?? 0) + 1;
    this.#catalogEpoch.set(workspaceConnectionId, nextEpoch);
    if (options?.abortInFlight) {
      this.#abortConnectionCatalogFetches(workspaceConnectionId);
    } else {
      this.#clearPendingCatalogFetches(workspaceConnectionId);
    }
    const prefix = `${workspaceConnectionId}:`;
    for (const key of Array.from(this.#catalogs.keys())) {
      if (key.startsWith(prefix)) {
        this.#catalogs.delete(key);
      }
    }
    for (const key of Array.from(this.#hybridTools.keys())) {
      if (key.startsWith(prefix)) {
        this.#hybridTools.delete(key);
      }
    }
    for (const key of Array.from(this.#runPrincipalCatalogVersions.keys())) {
      if (key.startsWith(prefix)) {
        this.#runPrincipalCatalogVersions.delete(key);
      }
    }
  }

  #runPrincipalKey(
    conn: WorkspaceConnectionRecord,
    session: ActiveSessionState,
  ): string {
    return `${conn.id}:${conn.generation}:${session.agentId ?? session.actorKind}`;
  }

  #observeRunPrincipalCatalogVersion(
    conn: WorkspaceConnectionRecord,
    session: ActiveSessionState,
    observed: string | null,
  ): "drifted" | "initialized" | "unchanged" {
    if (!observed) return "unchanged";
    const runKey = this.#runPrincipalKey(conn, session);
    const prev = this.#runPrincipalCatalogVersions.get(runKey);
    if (prev === undefined) {
      this.#runPrincipalCatalogVersions.set(runKey, observed);
      return "initialized";
    }
    if (prev !== observed) {
      this.invalidateCatalog(conn.id);
      this.#runPrincipalCatalogVersions.set(runKey, observed);
      return "drifted";
    }
    return "unchanged";
  }

  #hasUncatalogedPermittedTool(
    catalog: ConnectionCatalog,
    rawTools: readonly Record<string, unknown>[],
    session: ActiveSessionState,
  ): boolean {
    for (const tool of rawTools) {
      if (!tool || typeof tool !== "object") continue;
      const name = typeof tool["name"] === "string" ? tool["name"] : "";
      if (!name || HYBRID_META_TOOLS.has(name)) continue;
      const metaAction = (
        tool["_meta"] as Record<string, unknown> | undefined
      )?.["owneverything/action"] as Record<string, unknown> | undefined;
      const canonicalCandidate =
        typeof metaAction?.["canonicalName"] === "string"
          ? metaAction["canonicalName"]
          : name;
      if (
        evaluateHardBlock(
          canonicalCandidate,
          session.principalKind,
          session.triggerKind,
        ).blocked
      ) {
        continue;
      }
      if (!this.#lookupCatalogAction(catalog, canonicalCandidate)) {
        return true;
      }
    }
    return false;
  }

  #isConnectionAbortRetryable(
    err: unknown,
    conn: WorkspaceConnectionRecord,
  ): boolean {
    if (this.#closed) return false;
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" ||
        err.message.toLowerCase().includes("aborted"));
    if (!isAbort) return false;
    const latest = this.#registry.getConnection(conn.id);
    return Boolean(
      latest &&
        latest.status === "connected" &&
        latest.memberId === conn.memberId &&
        latest.generation === conn.generation,
    );
  }

  notifyToolsListChanged(workspaceConnectionId: string): void {
    this.invalidateCatalog(workspaceConnectionId);
  }

  async prewarmCatalog(workspaceConnectionId: string): Promise<void> {
    if (this.#closed) return;
    const conn = this.#registry.getConnection(workspaceConnectionId);
    if (!conn || conn.status !== "connected") {
      throw new Error(
        `Cannot load catalog: connection "${workspaceConnectionId}" is not connected`,
      );
    }
    const catalogPromise = this.#ensureCatalog(conn);
    const hybridPromise = this.#ensureHybridTools(conn).catch((err) => {
      if (!this.#closed) {
        this.#hooks.onDiagnostic?.(
          `Hybrid tools prewarm skipped for "${conn.id}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return null;
    });
    const [catalog, hybrid] = await Promise.all([catalogPromise, hybridPromise]);
    if (
      !this.#closed &&
      hybrid &&
      hybrid.catalogVersion &&
      catalog.catalogVersion !== null &&
      hybrid.catalogVersion !== catalog.catalogVersion
    ) {
      const cacheKey = `${conn.id}:${conn.generation}`;
      if (this.#catalogs.get(cacheKey)?.catalogVersion === catalog.catalogVersion) {
        this.#catalogs.delete(cacheKey);
      }
      this.#hybridTools.delete(cacheKey);
      await Promise.all([
        this.#ensureCatalog(conn),
        this.#ensureHybridTools(conn).catch(() => null),
      ]);
    }
  }

  async resolveConfirmation(params: ResolveConfirmationParams): Promise<void> {
    const pending = this.#pendingConfirmations.get(params.interactionId);
    if (!pending || pending.settled) {
      throw new Error(
        `Confirmation interaction "${params.interactionId}" is no longer pending`,
      );
    }
    if (params.expectedBinding) {
      if (
        params.expectedBinding.canonicalAction !== pending.canonicalAction ||
        params.expectedBinding.argsHash !== pending.argsHash ||
        params.expectedBinding.retryKey !== pending.retryKey
      ) {
        throw new Error(
          `Confirmation binding mismatch for interaction "${params.interactionId}"`,
        );
      }
    }

    pending.settled = true;
    this.#pendingConfirmations.delete(params.interactionId);
    if (!this.#hasActiveConfirmationForTurn(pending.turnId)) {
      this.#emitTurnWaitingChanged({
        threadId: pending.threadId,
        turnId: pending.turnId,
        sessionId: pending.sessionId,
        waiting: false,
      });
    }

    try {
      const resolved = await this.#store.resolveInteraction({
        id: params.interactionId,
        threadId: pending.threadId,
        status: "resolved",
        resolution: {
          decision: params.decision,
          ...(params.note ? { note: params.note } : {}),
        },
        resumeTurnToRunning: true,
      });
      this.#hooks.onThreadEvent?.(resolved.event);
    } catch {
      // ThreadHost.resolveInteraction may have already marked the interaction resolved.
      await this.#store
        .updateTurnStatus({
          turnId: pending.turnId,
          threadId: pending.threadId,
          status: "running",
        })
        .catch(() => {});
    }

    pending.resolve({
      approved: params.decision === "approve",
      note: params.note,
    });
  }

  #expirePendingConfirmation(
    pending: PendingConfirmation,
    reason: string,
  ): void {
    if (pending.settled) return;
    pending.settled = true;
    this.#pendingConfirmations.delete(pending.interactionId);
    if (!this.#hasActiveConfirmationForTurn(pending.turnId)) {
      this.#emitTurnWaitingChanged({
        threadId: pending.threadId,
        turnId: pending.turnId,
        sessionId: pending.sessionId,
        waiting: false,
      });
    }

    const resolveTask = this.#store
      .resolveInteraction({
        id: pending.interactionId,
        threadId: pending.threadId,
        status: "expired",
        resolution: { reason },
        resumeTurnToRunning: true,
      })
      .then((res) => {
        this.#hooks.onThreadEvent?.(res.event);
      })
      .catch(() => {});

    const updateTask = this.#updateToolExecutionAndEmit({
      id: pending.executionId,
      status: "denied",
      errorMessage: `Confirmation expired (${reason})`,
    })
      .then(() => {})
      .catch(() => {});

    this.#trackSettlement(
      pending.turnId,
      Promise.all([resolveTask, updateTask]).then(() => {}),
    );

    pending.resolve({ approved: false, expired: true });
  }

  async #updateToolExecutionAndEmit(params: {
    readonly id: string;
    readonly status: ToolExecutionStatus;
    readonly receipt?: Record<string, unknown> | null;
    readonly errorMessage?: string | null;
  }): Promise<ToolExecution> {
    const { toolExecution, event } =
      await this.#store.updateToolExecutionWithEvent(params);
    this.#hooks.onThreadEvent?.(event);
    return toolExecution;
  }

  #isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader || this.#port === null) return false;
    const normalized = hostHeader.trim().toLowerCase();
    return (
      normalized === `127.0.0.1:${this.#port}` ||
      normalized === `localhost:${this.#port}`
    );
  }

  #isAllowedOrigin(originHeader: string | undefined): boolean {
    if (originHeader === undefined) return true;
    if (this.#port === null) return false;
    const trimmed = originHeader.trim();
    if (!trimmed) return false;
    if (this.#trustedOrigins.has(trimmed)) return true;
    return (
      trimmed === `http://127.0.0.1:${this.#port}` ||
      trimmed === `http://localhost:${this.#port}`
    );
  }

  #authenticateSession(
    authHeader: string | undefined,
    urlSessionId: string | null,
  ): ActiveSessionState | null {
    if (!authHeader) return null;
    const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
    if (!match) return null;
    const providedDigest = sha256Digest(match[1]!);

    let matched: ActiveSessionState | null = null;
    for (const candidate of this.#sessions.values()) {
      if (
        candidate.tokenDigest.length === providedDigest.length &&
        timingSafeEqual(candidate.tokenDigest, providedDigest)
      ) {
        matched = candidate;
      }
    }
    if (!matched) return null;
    if (matched.revoked) return null;
    if (matched.expiresAtMs !== null && Date.now() >= matched.expiresAtMs) {
      matched.revoked = true;
      this.#sessions.delete(matched.sessionId);
      return null;
    }
    if (urlSessionId !== null && matched.sessionId !== urlSessionId) {
      return null;
    }

    const conn = this.#registry.getConnection(matched.workspaceConnectionId);
    const allowOfflineReferenceOnly =
      (matched.referenceRoots.length > 0 || matched.referenceOnly) &&
      conn?.status === "offline";
    if (
      !conn ||
      (conn.status !== "connected" && !allowOfflineReferenceOnly) ||
      conn.memberId !== matched.memberId ||
      conn.generation !== matched.generation
    ) {
      matched.revoked = true;
      this.#sessions.delete(matched.sessionId);
      return null;
    }

    return matched;
  }

  async #readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > this.#maxBodyBytes) {
        throw Object.assign(new Error("Request body too large"), { status: 413 });
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async #handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let reqDisconnected = false;
    const disconnectListeners = new Set<() => void>();
    const onEarlyDisconnect = () => {
      if (res.writableEnded) return;
      reqDisconnected = true;
      for (const listener of disconnectListeners) {
        listener();
      }
    };
    res.once("close", onEarlyDisconnect);
    req.once("aborted", onEarlyDisconnect);
    const isDisconnected = () =>
      reqDisconnected || res.writableEnded || req.aborted || res.destroyed;

    try {
      if (!this.#isAllowedHost(req.headers.host)) {
        sendJsonResponse(res, 403, { error: "Forbidden Host header" });
        return;
      }

      const rawOrigin = Array.isArray(req.headers.origin)
        ? req.headers.origin[0]
        : req.headers.origin;
      if (!this.#isAllowedOrigin(rawOrigin)) {
        sendJsonResponse(res, 403, { error: "Untrusted Origin header" });
        return;
      }

      const rawUrl = req.url ?? "/";
      if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
        sendJsonResponse(res, 400, { error: "Malformed request URL" });
        return;
      }

      const url = new URL(rawUrl, `http://127.0.0.1:${this.#port ?? 0}`);
      let urlSessionId: string | null = null;
      if (url.pathname === "/mcp") {
        urlSessionId = null;
      } else if (url.pathname.startsWith("/mcp/")) {
        const rest = url.pathname.slice("/mcp/".length);
        if (!rest || rest.includes("/")) {
          sendJsonResponse(res, 404, { error: "Unknown MCP endpoint" });
          return;
        }
        urlSessionId = decodeURIComponent(rest);
      } else {
        sendJsonResponse(res, 404, { error: "Not found" });
        return;
      }

      const rawAuth = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization;
      const session = this.#authenticateSession(rawAuth, urlSessionId);
      if (!session) {
        sendJsonResponse(
          res,
          401,
          { error: "Missing, expired, or revoked gateway session token" },
          { "WWW-Authenticate": 'Bearer realm="owneverything-desktop-gateway"' },
        );
        return;
      }
      // Capture turnId synchronously at auth entry BEFORE awaiting body read or catalog/intent.
      // Turn-level fencing is enforced on tools/list & tools/call via #requireValidSessionForUpstream
      // so idle pooled sessions still respond 200 to transport ping/initialize until revoked.
      const capturedTurnId = session.turnId;

      if ((req.method ?? "GET").toUpperCase() !== "POST") {
        sendJsonResponse(
          res,
          405,
          { error: "Method not allowed" },
          { Allow: "POST" },
        );
        return;
      }

      let rawBody: string;
      try {
        rawBody = await this.#readBody(req);
      } catch (err) {
        const status =
          err &&
          typeof err === "object" &&
          (err as { status?: unknown }).status === 413
            ? 413
            : 400;
        sendJsonResponse(res, status, {
          error:
            err instanceof Error ? err.message : "Failed to read request body",
        });
        return;
      }

      const rpc = parseJsonRpcPayload(rawBody);
      if (!rpc || typeof rpc !== "object" || Array.isArray(rpc)) {
        sendJsonRpcError(res, 400, null, -32700, "Invalid JSON-RPC payload");
        return;
      }

      const msg = rpc as {
        jsonrpc?: unknown;
        id?: unknown;
        method?: unknown;
        params?: unknown;
      };
      const id = msg.id;
      const method = msg.method;

      if (typeof method !== "string") {
        sendJsonRpcError(res, 400, id, -32600, "Invalid JSON-RPC method");
        return;
      }

      // Notifications have no id
      if (id === undefined) {
        if (method === "notifications/tools/list_changed") {
          this.invalidateCatalog(session.workspaceConnectionId);
        }
        if (!res.writableEnded) {
          res.writeHead(202, { "Cache-Control": "no-store" });
          res.end();
        }
        return;
      }

      try {
        switch (method) {
          case "initialize": {
            const reqParams =
              msg.params && typeof msg.params === "object"
                ? (msg.params as Record<string, unknown>)
                : {};
            const protocolVersion =
              typeof reqParams["protocolVersion"] === "string"
                ? reqParams["protocolVersion"]
                : "2025-03-26";
            sendJsonResponse(res, 200, {
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion,
                capabilities: {
                  tools: { listChanged: true },
                },
                serverInfo: {
                  name: "owneverything-desktop-gateway",
                  version: "1.0.0",
                },
              },
            });
            return;
          }

          case "ping": {
            sendJsonResponse(res, 200, {
              jsonrpc: "2.0",
              id,
              result: {},
            });
            return;
          }

          case "tools/list": {
            const result = await this.#handleToolsList(
              session,
              msg.params,
              capturedTurnId,
            );
            sendJsonResponse(res, 200, {
              jsonrpc: "2.0",
              id,
              result,
            });
            return;
          }

          case "tools/call": {
            const result = await this.#handleToolsCall(
              session,
              msg.params,
              id,
              res,
              {
                isDisconnected,
                onDisconnect: (fn) => {
                  disconnectListeners.add(fn);
                  return () => disconnectListeners.delete(fn);
                },
              },
              capturedTurnId,
            );
            if (!res.writableEnded) {
              sendJsonResponse(res, 200, {
                jsonrpc: "2.0",
                id,
                result,
              });
            }
            return;
          }

          default: {
            sendJsonRpcError(
              res,
              200,
              id,
              -32601,
              `Method not supported by desktop gateway: ${method}`,
            );
            return;
          }
        }
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          sendJsonResponse(
            res,
            401,
            { error: err.message },
            {
              "WWW-Authenticate":
                'Bearer realm="owneverything-desktop-gateway"',
            },
          );
          return;
        }
        const message =
          err instanceof Error ? err.message : "Gateway request failed";
        sendJsonRpcError(res, 200, id, -32603, message);
      }
    } catch (err) {
      sendJsonResponse(res, 400, {
        error: err instanceof Error ? err.message : "Bad Request",
      });
    } finally {
      res.removeListener("close", onEarlyDisconnect);
      req.removeListener("aborted", onEarlyDisconnect);
    }
  }

  #requireValidSessionForLocalTools(
    session: ActiveSessionState,
    expectedTurnId?: string,
  ): WorkspaceConnectionRecord {
    if (
      this.#closed ||
      session.revoked ||
      this.#sessions.get(session.sessionId) !== session
    ) {
      throw new GatewayAuthError("Gateway session has been revoked");
    }
    if (session.expiresAtMs !== null && Date.now() > session.expiresAtMs) {
      session.revoked = true;
      this.#sessions.delete(session.sessionId);
      throw new GatewayAuthError("Gateway session has expired");
    }
    const checkTurnId = expectedTurnId ?? session.turnId;
    if (
      (expectedTurnId !== undefined && session.turnId !== expectedTurnId) ||
      this.#fencedTurns.get(session.sessionId)?.has(checkTurnId) ||
      this.#fencedTurnIds.has(checkTurnId)
    ) {
      throw new GatewayAuthError(
        `Turn "${checkTurnId}" is no longer active or was interrupted`,
      );
    }
    const conn = this.#registry.getConnection(session.workspaceConnectionId);
    const allowOfflineReferenceOnly =
      (session.referenceRoots.length > 0 || session.referenceOnly) &&
      conn?.status === "offline";
    if (
      !conn ||
      conn.status === "revoked" ||
      conn.status === "auth_required" ||
      (conn.status !== "connected" && !allowOfflineReferenceOnly) ||
      conn.memberId !== session.memberId ||
      conn.generation !== session.generation
    ) {
      throw new GatewayAuthError(
        `Workspace connection "${session.workspaceConnectionId}" is unavailable or principal/generation changed`,
      );
    }
    return conn;
  }

  #requireValidSessionForUpstream(
    session: ActiveSessionState,
    expectedTurnId?: string,
  ): {
    readonly conn: WorkspaceConnectionRecord;
    readonly client: WorkspaceClient;
  } {
    if (
      this.#closed ||
      session.revoked ||
      this.#sessions.get(session.sessionId) !== session
    ) {
      throw new GatewayAuthError("Gateway session has been revoked");
    }
    if (session.expiresAtMs !== null && Date.now() > session.expiresAtMs) {
      session.revoked = true;
      this.#sessions.delete(session.sessionId);
      throw new GatewayAuthError("Gateway session has expired");
    }
    const checkTurnId = expectedTurnId ?? session.turnId;
    if (
      (expectedTurnId !== undefined && session.turnId !== expectedTurnId) ||
      this.#fencedTurns.get(session.sessionId)?.has(checkTurnId) ||
      this.#fencedTurnIds.has(checkTurnId)
    ) {
      throw new GatewayAuthError(
        `Turn "${checkTurnId}" is no longer active or was interrupted`,
      );
    }
    const conn = this.#registry.getConnection(session.workspaceConnectionId);
    const registryClient = this.#registry.getClient(
      session.workspaceConnectionId,
      {
        memberId: session.memberId,
        generation: session.generation,
      },
    );
    if (
      !conn ||
      !registryClient ||
      conn.status !== "connected" ||
      conn.memberId !== session.memberId ||
      conn.generation !== session.generation
    ) {
      throw new GatewayAuthError(
        `Workspace connection "${session.workspaceConnectionId}" is unavailable or principal/generation changed`,
      );
    }
    return { conn, client: session.upstreamClient ?? registryClient };
  }

  #extractObservedCatalogVersion(
    headers?: Headers,
    rpcResult?: unknown,
  ): string | null {
    const headerVer =
      headers?.get("x-owneverything-catalog-version")?.trim() ||
      headers?.get("x-catalog-version")?.trim() ||
      null;
    if (headerVer) return headerVer;
    if (rpcResult && typeof rpcResult === "object" && !Array.isArray(rpcResult)) {
      const meta = (rpcResult as Record<string, unknown>)["_meta"];
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        const ver = (meta as Record<string, unknown>)[
          "owneverything/catalogVersion"
        ];
        if (typeof ver === "string" && ver.trim()) {
          return ver.trim();
        }
      }
    }
    return null;
  }

  #observeCatalogVersion(
    connectionId: string,
    cachedVersion: string | null,
    headers?: Headers,
    rpcResult?: unknown,
  ): boolean {
    const observed = this.#extractObservedCatalogVersion(headers, rpcResult);
    if (observed && cachedVersion !== null && observed !== cachedVersion) {
      this.invalidateCatalog(connectionId);
      return true;
    }
    return false;
  }

  async #ensureCatalog(
    conn: WorkspaceConnectionRecord,
    forceRefresh = false,
  ): Promise<ConnectionCatalog> {
    const key = `${conn.id}:${conn.generation}`;
    if (!forceRefresh) {
      const cached = this.#catalogs.get(key);
      if (cached) return cached;
      const inflight = this.#pendingCatalogFetches.get(key);
      if (inflight) return inflight;
    }

    const client = this.#registry.getClient(conn.id, {
      memberId: conn.memberId,
      generation: conn.generation,
    });
    if (!client) {
      throw new GatewayAuthError(
        `Workspace connection "${conn.id}" is not connected`,
      );
    }

    const fetchEpoch = this.#catalogEpoch.get(conn.id) ?? 0;
    const promise = (async () => {
      let headerCatalogVersion: string | null = null;
      const rpcResp = await client.callMcp<{
        result?: {
          tools?: Array<{
            name?: unknown;
            _meta?: Record<string, unknown>;
          }>;
          _meta?: Record<string, unknown>;
        };
        error?: { message?: string };
      }>(
        {
          jsonrpc: "2.0",
          id: `catalog-${randomUUID()}`,
          method: "tools/list",
          params: {},
        },
        {
          tools: "all",
          meta: true,
          signal: this.#signalForConnectionFetch(conn.id),
          onResponseHeaders: (headers) => {
            headerCatalogVersion =
              this.#extractObservedCatalogVersion(headers) ?? null;
          },
        },
      );

      if (rpcResp?.error) {
        throw new Error(
          rpcResp.error.message ?? "Upstream catalog fetch failed",
        );
      }

      const tools = rpcResp?.result?.tools;
      if (!Array.isArray(tools)) {
        throw new Error("Upstream tools/list?tools=all&meta=1 returned invalid tools array");
      }

      const catalogVersionRaw =
        rpcResp?.result?._meta?.["owneverything/catalogVersion"] ??
        headerCatalogVersion;
      if (
        typeof catalogVersionRaw !== "string" ||
        catalogVersionRaw.trim().length === 0
      ) {
        throw new Error(
          'Upstream tools/list?tools=all&meta=1 missing required _meta["owneverything/catalogVersion"]',
        );
      }
      const catalogVersion = catalogVersionRaw.trim();

      const byName = new Map<string, CatalogActionMeta>();
      const seenMcpNames = new Set<string>();
      const entries: CatalogActionMeta[] = [];

      const registerAlias = (alias: string, entry: CatalogActionMeta) => {
        const existing = byName.get(alias);
        if (
          existing &&
          (existing.canonicalName !== entry.canonicalName ||
            existing.riskTier !== entry.riskTier ||
            existing.mutation !== entry.mutation ||
            existing.destructive !== entry.destructive ||
            existing.external !== entry.external)
        ) {
          throw new Error(
            `Catalog alias collision: "${alias}" conflicts between "${existing.canonicalName}" and "${entry.canonicalName}"`,
          );
        }
        byName.set(alias, entry);
      };

      for (const tool of tools) {
        if (!tool || typeof tool !== "object") {
          throw new Error("Invalid tool entry in upstream full catalog");
        }
        const mcpName = typeof tool.name === "string" ? tool.name.trim() : "";
        if (!mcpName) {
          throw new Error("Tool entry in upstream full catalog missing name");
        }
        if (HYBRID_META_TOOLS.has(mcpName)) {
          continue;
        }
        if (seenMcpNames.has(mcpName)) {
          throw new Error(
            `Duplicate MCP tool name "${mcpName}" in upstream catalog`,
          );
        }
        seenMcpNames.add(mcpName);
        const rawMeta = tool._meta?.["owneverything/action"];
        if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) {
          throw new Error(
            `Tool "${mcpName}" missing required _meta["owneverything/action"]`,
          );
        }
        const metaObj = rawMeta as Record<string, unknown>;
        const canonicalName =
          typeof metaObj["canonicalName"] === "string"
            ? metaObj["canonicalName"].trim()
            : "";
        const riskTier = metaObj["riskTier"];
        if (
          !canonicalName ||
          typeof riskTier !== "string" ||
          !VALID_RISK_TIERS.has(riskTier as RiskTier) ||
          typeof metaObj["mutation"] !== "boolean" ||
          typeof metaObj["destructive"] !== "boolean" ||
          typeof metaObj["external"] !== "boolean"
        ) {
          throw new Error(
            `Tool "${mcpName}" has malformed _meta["owneverything/action"]`,
          );
        }
        const entry: CatalogActionMeta = {
          mcpName,
          canonicalName,
          riskTier: riskTier as RiskTier,
          mutation: metaObj["mutation"],
          destructive: metaObj["destructive"],
          external: metaObj["external"],
        };
        entries.push(entry);
        registerAlias(canonicalName, entry);
        registerAlias(mcpName, entry);
        registerAlias(toMcpToolName(canonicalName), entry);
      }

      const catalog: ConnectionCatalog = {
        key,
        catalogVersion,
        byName,
        entries,
      };
      if (
        !this.#closed &&
        (this.#catalogEpoch.get(conn.id) ?? 0) === fetchEpoch
      ) {
        this.#catalogs.set(key, catalog);
      }
      return catalog;
    })();

    this.#pendingCatalogFetches.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.#pendingCatalogFetches.get(key) === promise) {
        this.#pendingCatalogFetches.delete(key);
      }
    }
  }

  async #ensureHybridTools(
    conn: WorkspaceConnectionRecord,
    forceRefresh = false,
  ): Promise<CachedHybridTools> {
    const key = `${conn.id}:${conn.generation}`;
    if (!forceRefresh) {
      const cached = this.#hybridTools.get(key);
      if (
        cached &&
        Date.now() - cached.fetchedAtMs < this.#hybridToolsCacheTtlMs
      ) {
        return cached;
      }
      const inflight = this.#pendingHybridFetches.get(key);
      if (inflight) return inflight;
    }

    const client = this.#registry.getClient(conn.id, {
      memberId: conn.memberId,
      generation: conn.generation,
    });
    if (!client) {
      throw new GatewayAuthError(
        `Workspace connection "${conn.id}" is not connected`,
      );
    }

    const fetchEpoch = this.#catalogEpoch.get(conn.id) ?? 0;
    const promise = (async () => {
      let observedHeaderVersion: string | null = null;
      const hybridResp = await client.callMcp<{
        result?: {
          tools?: Array<Record<string, unknown>>;
          _meta?: Record<string, unknown>;
        };
        error?: { message?: string };
      }>(
        {
          jsonrpc: "2.0",
          id: `list-${randomUUID()}`,
          method: "tools/list",
          params: {},
        },
        {
          tools: "hybrid",
          meta: true,
          signal: this.#signalForConnectionFetch(conn.id),
          onResponseHeaders: (headers) => {
            observedHeaderVersion = this.#extractObservedCatalogVersion(headers);
          },
        },
      );

      if (hybridResp?.error) {
        throw new Error(
          hybridResp.error.message ?? "Upstream hybrid tools/list failed",
        );
      }

      const catalogVersion =
        observedHeaderVersion ??
        this.#extractObservedCatalogVersion(undefined, hybridResp?.result);
      const rawTools = Array.isArray(hybridResp?.result?.tools)
        ? hybridResp.result.tools
        : [];
      const entry: CachedHybridTools = {
        key,
        catalogVersion,
        rawTools,
        fetchedAtMs: Date.now(),
      };
      if (
        !this.#closed &&
        (this.#catalogEpoch.get(conn.id) ?? 0) === fetchEpoch
      ) {
        this.#hybridTools.set(key, entry);
      }
      return entry;
    })();

    this.#pendingHybridFetches.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.#pendingHybridFetches.get(key) === promise) {
        this.#pendingHybridFetches.delete(key);
      }
    }
  }

  #filterHybridTools(
    catalog: ConnectionCatalog,
    rawTools: readonly Record<string, unknown>[],
    session: ActiveSessionState,
  ): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const tool of rawTools) {
      if (!tool || typeof tool !== "object") continue;
      const name = typeof tool["name"] === "string" ? tool["name"] : "";
      if (!name) continue;

      if (!HYBRID_META_TOOLS.has(name)) {
        const metaAction = (
          tool["_meta"] as Record<string, unknown> | undefined
        )?.["owneverything/action"] as Record<string, unknown> | undefined;
        const canonicalCandidate =
          typeof metaAction?.["canonicalName"] === "string"
            ? metaAction["canonicalName"]
            : (this.#lookupCatalogAction(catalog, name)?.canonicalName ?? name);
        const block = evaluateHardBlock(
          canonicalCandidate,
          session.principalKind,
          session.triggerKind,
        );
        if (block.blocked) continue;
        if (!this.#lookupCatalogAction(catalog, canonicalCandidate)) continue;
      }

      const cleaned: Record<string, unknown> = { ...tool };
      if (cleaned["_meta"] && typeof cleaned["_meta"] === "object") {
        const metaCopy = { ...(cleaned["_meta"] as Record<string, unknown>) };
        delete metaCopy["owneverything/action"];
        delete metaCopy["owneverything/catalogVersion"];
        if (Object.keys(metaCopy).length === 0) {
          delete cleaned["_meta"];
        } else {
          cleaned["_meta"] = metaCopy;
        }
      }
      out.push(cleaned);
    }
    return out;
  }

  #lookupCatalogAction(
    catalog: ConnectionCatalog,
    name: string,
  ): CatalogActionMeta | null {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const direct =
      catalog.byName.get(trimmed) ??
      catalog.byName.get(toMcpToolName(trimmed));
    if (direct) return direct;
    if (trimmed.startsWith("ext:")) {
      const dotted = `ext.${trimmed.slice(4)}`;
      return (
        catalog.byName.get(dotted) ??
        catalog.byName.get(toMcpToolName(dotted)) ??
        null
      );
    }
    return null;
  }

  #isUpstreamAuthFailure(err: unknown): boolean {
    if (err instanceof GatewayAuthError) return true;
    return (
      err instanceof WorkspaceActionError &&
      (err.status === 401 || err.status === 403)
    );
  }

  #canServeStaleFallback(
    session: ActiveSessionState,
    activeTurnId: string,
    stale: {
      readonly catalog: ConnectionCatalog;
      readonly rawTools: readonly Record<string, unknown>[];
      readonly fetchedAtMs: number;
      readonly epoch: number;
    } | null,
    err?: unknown,
  ): boolean {
    if (!stale) return false;
    if (err !== undefined && this.#isUpstreamAuthFailure(err)) return false;
    const conn = this.#registry.getConnection(session.workspaceConnectionId);
    if (
      !conn ||
      conn.status !== "connected" ||
      conn.memberId !== session.memberId ||
      conn.generation !== session.generation
    ) {
      return false;
    }
    if ((this.#catalogEpoch.get(conn.id) ?? 0) !== stale.epoch) {
      return false;
    }
    if (
      this.#hybridToolsMaxStaleAgeMs > 0 &&
      Date.now() - stale.fetchedAtMs > this.#hybridToolsMaxStaleAgeMs
    ) {
      return false;
    }
    try {
      this.#requireValidSessionForLocalTools(session, activeTurnId);
    } catch {
      return false;
    }
    return true;
  }

  async #handleToolsList(
    session: ActiveSessionState,
    rawParams: unknown,
    capturedTurnId: string,
  ): Promise<{ tools: Array<Record<string, unknown>> }> {
    const activeTurnId = capturedTurnId;
    this.#requireValidSessionForLocalTools(session, activeTurnId);

    if (session.referenceOnly) {
      if (
        session.referenceRoots.length > 0 &&
        session.executionPolicy.workspaceAuthority.read === "allow"
      ) {
        return { tools: getReferenceToolDescriptors() };
      }
      return { tools: [] };
    }

    const subthreadToolsActive =
      Boolean(session.subthreadToolExecutor) &&
      !isUnattendedPrincipal(session.principalKind, session.triggerKind);
    const hasLocalFallbackTools =
      session.referenceRoots.length > 0 || subthreadToolsActive;

    const filteredTools: Array<Record<string, unknown>> = [];
    let staleFallback: {
      readonly catalog: ConnectionCatalog;
      readonly rawTools: readonly Record<string, unknown>[];
      readonly fetchedAtMs: number;
      readonly epoch: number;
    } | null = null;
    try {
      const { conn, client } = this.#requireValidSessionForUpstream(
        session,
        activeTurnId,
      );

      // Ignore MCP transport `_meta` (e.g. `progressToken`) when deciding cache eligibility.
      const hasCustomParams =
        rawParams !== undefined &&
        rawParams !== null &&
        (typeof rawParams !== "object" ||
          Array.isArray(rawParams) ||
          Object.keys(rawParams as Record<string, unknown>).some(
            (key) => key !== "_meta",
          ));
      const canUseSharedHybridCache = !session.upstreamClient && !hasCustomParams;
      const cacheKey = `${conn.id}:${conn.generation}`;
      const cachedCatalog = this.#catalogs.get(cacheKey) ?? null;
      const cachedHybrid = canUseSharedHybridCache
        ? (this.#hybridTools.get(cacheKey) ?? null)
        : null;
      const isHybridVersionCompatible =
        cachedCatalog !== null &&
        cachedHybrid !== null &&
        (cachedHybrid.catalogVersion === null ||
          cachedCatalog.catalogVersion === null ||
          cachedHybrid.catalogVersion === cachedCatalog.catalogVersion);

      if (
        isHybridVersionCompatible &&
        Date.now() - cachedHybrid.fetchedAtMs < this.#hybridToolsCacheTtlMs
      ) {
        filteredTools.push(
          ...this.#filterHybridTools(cachedCatalog, cachedHybrid.rawTools, session),
        );
      } else {
        if (isHybridVersionCompatible) {
          staleFallback = {
            catalog: cachedCatalog,
            rawTools: cachedHybrid.rawTools,
            fetchedAtMs: cachedHybrid.fetchedAtMs,
            epoch: this.#catalogEpoch.get(conn.id) ?? 0,
          };
        }

        const fetchUpstreamOnce = async (): Promise<{
          readonly catalog: ConnectionCatalog;
          readonly rawTools: readonly Record<string, unknown>[];
        }> => {
          if (canUseSharedHybridCache) {
            // If cached hybrid version disagrees with cached catalog, drop the stale
            // hybrid entry so we force a refresh while still coalescing concurrent callers.
            if (cachedHybrid !== null && !isHybridVersionCompatible) {
              this.#hybridTools.delete(cacheKey);
            }
            const [initialCatalog, hybrid] = await Promise.all([
              this.#ensureCatalog(conn),
              this.#ensureHybridTools(conn),
            ]);
            this.#requireValidSessionForUpstream(session, activeTurnId);
            let catalog = initialCatalog;
            if (
              hybrid.catalogVersion &&
              catalog.catalogVersion !== null &&
              hybrid.catalogVersion !== catalog.catalogVersion
            ) {
              if (
                this.#catalogs.get(cacheKey)?.catalogVersion ===
                catalog.catalogVersion
              ) {
                this.#catalogs.delete(cacheKey);
              }
              catalog = await this.#ensureCatalog(conn);
              this.#requireValidSessionForUpstream(session, activeTurnId);
            }
            return { catalog, rawTools: hybrid.rawTools };
          }

          let observedHeaderVersion: string | null = null;
          const catalogEpochBefore = this.#catalogEpoch.get(conn.id) ?? 0;
          const [initialCatalog, hybridResp] = await Promise.all([
            this.#ensureCatalog(conn),
            client.callMcp<{
              result?: {
                tools?: Array<Record<string, unknown>>;
                _meta?: Record<string, unknown>;
              };
              error?: { message?: string };
            }>(
              {
                jsonrpc: "2.0",
                id: `list-${randomUUID()}`,
                method: "tools/list",
                params: rawParams ?? {},
              },
              {
                tools: "hybrid",
                meta: true,
                signal: this.#signalForConnectionFetch(conn.id),
                onResponseHeaders: (headers) => {
                  observedHeaderVersion =
                    this.#extractObservedCatalogVersion(headers);
                },
              },
            ),
          ]);
          this.#requireValidSessionForUpstream(session, activeTurnId);

          if (hybridResp?.error) {
            throw new Error(
              hybridResp.error.message ?? "Upstream hybrid tools/list failed",
            );
          }

          const rawTools = Array.isArray(hybridResp?.result?.tools)
            ? hybridResp.result.tools
            : [];
          let catalog = initialCatalog;
          const upstreamVersion =
            observedHeaderVersion ??
            this.#extractObservedCatalogVersion(undefined, hybridResp?.result);
          if (session.upstreamClient) {
            // Track run-principal catalog versions independently so run-only devices still
            // refresh when the run principal's catalog drifts, without wiping on steady-state
            // member-vs-run version differences.
            const runVersionState = this.#observeRunPrincipalCatalogVersion(
              conn,
              session,
              upstreamVersion,
            );
            if (runVersionState === "drifted") {
              catalog = await this.#ensureCatalog(conn);
              this.#requireValidSessionForUpstream(session, activeTurnId);
            } else if (
              (this.#catalogEpoch.get(conn.id) ?? 0) !== catalogEpochBefore
            ) {
              catalog = await this.#ensureCatalog(conn);
              this.#requireValidSessionForUpstream(session, activeTurnId);
            } else if (
              runVersionState === "initialized" &&
              cachedCatalog !== null &&
              initialCatalog === cachedCatalog &&
              this.#hasUncatalogedPermittedTool(catalog, rawTools, session)
            ) {
              this.invalidateCatalog(conn.id);
              if (upstreamVersion) {
                this.#runPrincipalCatalogVersions.set(
                  this.#runPrincipalKey(conn, session),
                  upstreamVersion,
                );
              }
              catalog = await this.#ensureCatalog(conn);
              this.#requireValidSessionForUpstream(session, activeTurnId);
            }
          } else if (
            upstreamVersion &&
            catalog.catalogVersion !== null &&
            upstreamVersion !== catalog.catalogVersion
          ) {
            if (
              this.#catalogs.get(cacheKey)?.catalogVersion ===
              catalog.catalogVersion
            ) {
              this.#catalogs.delete(cacheKey);
            }
            catalog = await this.#ensureCatalog(conn);
            this.#requireValidSessionForUpstream(session, activeTurnId);
          } else if (
            (this.#catalogEpoch.get(conn.id) ?? 0) !== catalogEpochBefore
          ) {
            catalog = await this.#ensureCatalog(conn);
            this.#requireValidSessionForUpstream(session, activeTurnId);
          }

          return { catalog, rawTools };
        };

        const fetchUpstream = async (): Promise<{
          readonly catalog: ConnectionCatalog;
          readonly rawTools: readonly Record<string, unknown>[];
        }> => {
          try {
            return await fetchUpstreamOnce();
          } catch (err) {
            if (this.#isConnectionAbortRetryable(err, conn)) {
              this.#requireValidSessionForUpstream(session, activeTurnId);
              return await fetchUpstreamOnce();
            }
            throw err;
          }
        };

        const effectiveTimeoutMs =
          session.toolsListUpstreamTimeoutMs ?? this.#toolsListUpstreamTimeoutMs;
        const upstreamPromise = fetchUpstream();

        if (effectiveTimeoutMs !== null && effectiveTimeoutMs > 0) {
          const TIMED_OUT = Symbol("tools_list_upstream_timeout");
          let timer: ReturnType<typeof setTimeout> | undefined;
          let outcome:
            | {
                readonly catalog: ConnectionCatalog;
                readonly rawTools: readonly Record<string, unknown>[];
              }
            | typeof TIMED_OUT;
          try {
            outcome = await Promise.race([
              upstreamPromise,
              new Promise<typeof TIMED_OUT>((resolve) => {
                timer = setTimeout(
                  () => resolve(TIMED_OUT),
                  effectiveTimeoutMs,
                );
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }

          if (outcome === TIMED_OUT) {
            // Let shared prewarm/refresh finish in the background without unhandled rejections.
            void upstreamPromise.catch(() => {});
            this.#requireValidSessionForLocalTools(session, activeTurnId);
            if (
              this.#canServeStaleFallback(session, activeTurnId, staleFallback)
            ) {
              this.#hooks.onDiagnostic?.(
                `Upstream tools/list exceeded ${effectiveTimeoutMs}ms for "${conn.id}"; returning cached tools while refresh continues in background`,
              );
              filteredTools.push(
                ...this.#filterHybridTools(
                  staleFallback!.catalog,
                  staleFallback!.rawTools,
                  session,
                ),
              );
            } else if (hasLocalFallbackTools) {
              this.#hooks.onDiagnostic?.(
                `Upstream tools/list exceeded ${effectiveTimeoutMs}ms for "${conn.id}"; returning local fallback tools while refresh continues in background`,
              );
            } else {
              this.#hooks.onDiagnostic?.(
                `Upstream tools/list exceeded ${effectiveTimeoutMs}ms for "${conn.id}" with no cached or local fallback tools; failing fast while refresh continues in background`,
              );
              throw new Error(
                `Upstream tools/list timed out after ${effectiveTimeoutMs}ms for "${conn.id}"`,
              );
            }
          } else {
            filteredTools.push(
              ...this.#filterHybridTools(
                outcome.catalog,
                outcome.rawTools,
                session,
              ),
            );
          }
        } else {
          const outcome = await upstreamPromise;
          filteredTools.push(
            ...this.#filterHybridTools(
              outcome.catalog,
              outcome.rawTools,
              session,
            ),
          );
        }
      }
    } catch (err) {
      const localConn = this.#requireValidSessionForLocalTools(
        session,
        activeTurnId,
      );
      if (
        this.#canServeStaleFallback(session, activeTurnId, staleFallback, err)
      ) {
        this.#hooks.onDiagnostic?.(
          `Upstream tools/list failed for "${localConn.id}" (${
            err instanceof Error ? err.message : String(err)
          }); serving cached tools`,
        );
        filteredTools.push(
          ...this.#filterHybridTools(
            staleFallback!.catalog,
            staleFallback!.rawTools,
            session,
          ),
        );
      } else if (
        !hasLocalFallbackTools ||
        (err instanceof GatewayAuthError && localConn.status !== "offline")
      ) {
        throw err;
      }
    }

    const existingToolNames = new Set(
      filteredTools
        .map((t) => (typeof t["name"] === "string" ? t["name"] : ""))
        .filter(Boolean),
    );

    if (
      session.referenceRoots.length > 0 &&
      session.executionPolicy.workspaceAuthority.read === "allow"
    ) {
      for (const refTool of getReferenceToolDescriptors()) {
        const refName = String(refTool["name"]);
        if (!existingToolNames.has(refName)) {
          existingToolNames.add(refName);
          filteredTools.push(refTool);
        }
      }
    }

    if (subthreadToolsActive) {
      for (const subTool of getSubthreadToolDescriptors()) {
        const subName = String(subTool["name"]);
        if (!existingToolNames.has(subName)) {
          existingToolNames.add(subName);
          filteredTools.push(subTool);
        }
      }
    }

    return { tools: filteredTools };
  }

  #filterToolCallResultPayload(
    toolName: string,
    upstreamResult: unknown,
    session: ActiveSessionState,
    catalog: ConnectionCatalog,
    extraNotFound: string[] = [],
  ): unknown {
    if (!upstreamResult || typeof upstreamResult !== "object") {
      return upstreamResult;
    }
    const resObj = { ...(upstreamResult as Record<string, unknown>) };
    const payloads = extractToolPayloads(resObj);
    const parsed = payloads[0];
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return resObj;
    }

    const data = { ...(parsed as Record<string, unknown>) };
    if (toolName === "actions_search" && Array.isArray(data["actions"])) {
      const original = data["actions"] as Array<Record<string, unknown>>;
      const kept = original.filter((item) => {
        if (!item || typeof item !== "object") return false;
        const candidate =
          typeof item["canonicalName"] === "string"
            ? item["canonicalName"]
            : typeof item["name"] === "string"
              ? item["name"]
              : "";
        if (!candidate) return false;
        if (
          evaluateHardBlock(
            candidate,
            session.principalKind,
            session.triggerKind,
          ).blocked
        ) {
          return false;
        }
        return this.#lookupCatalogAction(catalog, candidate) !== null;
      });
      const removedCount = original.length - kept.length;
      data["actions"] = kept;
      data["returned"] = kept.length;
      if (typeof data["total"] === "number") {
        data["total"] = Math.max(0, data["total"] - removedCount);
      }
    } else if (toolName === "actions_describe") {
      const original = Array.isArray(data["actions"])
        ? (data["actions"] as Array<Record<string, unknown>>)
        : [];
      const removedNames: string[] = [...extraNotFound];
      const kept = original.filter((item) => {
        if (!item || typeof item !== "object") return false;
        const candidate =
          typeof item["canonicalName"] === "string"
            ? item["canonicalName"]
            : typeof item["name"] === "string"
              ? item["name"]
              : "";
        if (!candidate) return false;
        if (
          evaluateHardBlock(
            candidate,
            session.principalKind,
            session.triggerKind,
          ).blocked ||
          this.#lookupCatalogAction(catalog, candidate) === null
        ) {
          removedNames.push(
            typeof item["name"] === "string" ? item["name"] : candidate,
          );
          return false;
        }
        return true;
      });
      data["actions"] = kept;
      const existingNotFound = Array.isArray(data["notFound"])
        ? (data["notFound"] as string[])
        : [];
      const mergedNotFound = Array.from(
        new Set([...existingNotFound, ...removedNames]),
      );
      if (mergedNotFound.length > 0) {
        data["notFound"] = mergedNotFound;
      }
    }

    resObj["content"] = [{ type: "text", text: JSON.stringify(data) }];
    if (resObj["structuredContent"] !== undefined) {
      resObj["structuredContent"] = data;
    }
    return resObj;
  }

  async #handleToolsCall(
    session: ActiveSessionState,
    rawParams: unknown,
    rpcId: unknown,
    res: ServerResponse,
    connTracker: {
      readonly isDisconnected: () => boolean;
      readonly onDisconnect: (fn: () => void) => () => void;
    },
    capturedTurnId: string,
  ): Promise<unknown> {
    if (connTracker.isDisconnected()) {
      throw new Error("Client disconnected before tools/call");
    }
    if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
      throw new Error("Invalid tools/call params");
    }
    const params = rawParams as {
      name?: unknown;
      arguments?: unknown;
      _meta?: Record<string, unknown>;
    };
    const toolName = typeof params.name === "string" ? params.name.trim() : "";
    if (!toolName) {
      throw new Error("tools/call requires a tool name");
    }
    const rawArgs =
      params.arguments &&
      typeof params.arguments === "object" &&
      !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    const activeTurnId = capturedTurnId;

    // 0b. Host-mediated desktop subthread orchestration tools (intercepted before upstream checks)
    if (isSubthreadToolName(toolName)) {
      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected before local subthread tool execution");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);
      if (
        !session.subthreadToolExecutor ||
        isUnattendedPrincipal(session.principalKind, session.triggerKind)
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `POLICY_DENIED: Subthread tool "${toolName}" is only available on top-level interactive threads`,
            },
          ],
        };
      }
      const isReadOnlySubthreadTool =
        toolName === "oe_subthread_list" || toolName === "oe_subthread_read";
      const requiredAuthorityDecision = isReadOnlySubthreadTool
        ? session.executionPolicy.workspaceAuthority.read
        : session.executionPolicy.workspaceAuthority.internal_write;
      if (requiredAuthorityDecision === "deny") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `POLICY_DENIED: Subthread tool "${toolName}" is disallowed by workspaceAuthority (${isReadOnlySubthreadTool ? "read" : "internal_write"}='deny')`,
            },
          ],
        };
      }

      const toolCallId =
        typeof params._meta?.["toolCallId"] === "string" &&
        params._meta["toolCallId"].trim()
          ? params._meta["toolCallId"].trim()
          : typeof rpcId === "string" || typeof rpcId === "number"
            ? String(rpcId)
            : randomUUID();
      const inputSummary = summarizeInput(rawArgs);
      const riskTier: RiskTier = isReadOnlySubthreadTool
        ? "read"
        : "internal_write";

      const startedEv = await this.#store.appendThreadEvent({
        threadId: session.threadId,
        turnId: activeTurnId,
        providerSessionId: session.sessionId,
        kind: "tool_call",
        payload: {
          toolCallId,
          toolName,
          canonicalAction: toolName,
          riskTier,
          inputSummary,
          status: "started",
        },
      });
      this.#hooks.onThreadEvent?.(startedEv);

      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected before subthread tool execution");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);

      if (requiredAuthorityDecision === "confirm") {
        const confirmationExecutionId = `subexec-${randomUUID()}`;
        const interactionId = `dc-${randomUUID()}`;
        const subArgsHash = sha256Hex(stableStringify(rawArgs));
        const subRetryKey =
          typeof rawArgs["retryKey"] === "string" && rawArgs["retryKey"].trim()
            ? rawArgs["retryKey"].trim()
            : `sub-${toolCallId}`;

        let resolveWait!: (outcome: {
          readonly approved: boolean;
          readonly expired?: boolean;
          readonly note?: string | undefined;
        }) => void;
        const waitPromise = new Promise<{
          readonly approved: boolean;
          readonly expired?: boolean;
          readonly note?: string | undefined;
        }>((resolve) => {
          resolveWait = resolve;
        });

        const pendingEntry: PendingConfirmation = {
          interactionId,
          executionId: confirmationExecutionId,
          threadId: session.threadId,
          turnId: activeTurnId,
          sessionId: session.sessionId,
          canonicalAction: toolName,
          argsHash: subArgsHash,
          retryKey: subRetryKey,
          settled: false,
          resolve: resolveWait,
        };
        const hadPendingForTurn =
          this.#hasActiveConfirmationForTurn(activeTurnId);
        this.#pendingConfirmations.set(interactionId, pendingEntry);
        if (!hadPendingForTurn) {
          this.#emitTurnWaitingChanged({
            threadId: session.threadId,
            turnId: activeTurnId,
            sessionId: session.sessionId,
            waiting: true,
          });
        }
        const unsubConfDisc = connTracker.onDisconnect(() => {
          if (!pendingEntry.settled) {
            this.#expirePendingConfirmation(pendingEntry, "client_disconnected");
          }
        });
        try {
          const created = await this.#store.createInteraction({
            id: interactionId,
            threadId: session.threadId,
            turnId: activeTurnId,
            kind: "desktop_confirmation",
            title: `Confirm ${toolName} (${riskTier})`,
            payload: {
              executionId: confirmationExecutionId,
              canonicalAction: toolName,
              viaTool: toolName,
              riskTier,
              retryKey: subRetryKey,
              argsHash: subArgsHash,
              inputSummary,
              workspaceConnectionId: session.workspaceConnectionId,
            },
            transitionTurnToWaiting: true,
          });
          this.#hooks.onThreadEvent?.(created.event);
        } catch (err) {
          unsubConfDisc();
          pendingEntry.settled = true;
          this.#pendingConfirmations.delete(interactionId);
          if (!this.#hasActiveConfirmationForTurn(activeTurnId)) {
            this.#emitTurnWaitingChanged({
              threadId: session.threadId,
              turnId: activeTurnId,
              sessionId: session.sessionId,
              waiting: false,
            });
          }
          throw err;
        }

        if (connTracker.isDisconnected() || session.revoked) {
          this.#expirePendingConfirmation(pendingEntry, "client_disconnected");
        }
        const outcome = await waitPromise;
        unsubConfDisc();
        if (
          !outcome.approved ||
          outcome.expired ||
          connTracker.isDisconnected() ||
          session.revoked
        ) {
          const deniedMsg = outcome.expired
            ? "DENIED: Confirmation expired because client disconnected or session was revoked"
            : `DENIED: User declined ${toolName}${outcome.note ? ` (${outcome.note})` : ""}`;
          const deniedEv = await this.#store.appendThreadEvent({
            threadId: session.threadId,
            turnId: activeTurnId,
            providerSessionId: session.sessionId,
            kind: "tool_call",
            payload: {
              toolCallId,
              toolName,
              canonicalAction: toolName,
              riskTier,
              inputSummary,
              status: "denied",
              error: deniedMsg,
            },
          });
          this.#hooks.onThreadEvent?.(deniedEv);
          return {
            isError: true,
            content: [{ type: "text", text: deniedMsg }],
          };
        }
        this.#requireValidSessionForLocalTools(session, activeTurnId);
      }

      const abortController = new AbortController();
      const unsubDisc = connTracker.onDisconnect(() => {
        abortController.abort();
      });

      // Join gateway turn dispatch fencing so fenceTurnAndAwait aborts and awaits
      // any in-flight subthread spawn/message before finalizing or interrupting the parent turn.
      let resolveDispatchDone!: () => void;
      const dispatchDone = new Promise<void>((resolve) => {
        resolveDispatchDone = resolve;
      });
      const dispatchEntry = {
        executionId: `sub-${toolCallId}`,
        sessionId: session.sessionId,
        abortController,
        done: dispatchDone,
        phase: "pre_dispatch" as const,
      };
      let inflightSet = this.#inflightDispatches.get(activeTurnId);
      if (!inflightSet) {
        inflightSet = new Set();
        this.#inflightDispatches.set(activeTurnId, inflightSet);
      }
      inflightSet.add(dispatchEntry);

      let result: Awaited<ReturnType<SubthreadToolExecutor>>;
      try {
        result = await session.subthreadToolExecutor(
          toolName,
          rawArgs,
          abortController.signal,
          activeTurnId,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result = {
          isError: true,
          content: [{ type: "text", text: msg }],
        };
      } finally {
        unsubDisc();
        inflightSet.delete(dispatchEntry);
        if (inflightSet.size === 0) {
          this.#inflightDispatches.delete(activeTurnId);
        }
        resolveDispatchDone();
      }

      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected during local subthread tool execution");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);

      const textOut = result.content[0]?.text ?? "";
      let outputFields: Record<string, unknown> = {};
      if (result.isError) {
        outputFields = { error: textOut };
      } else if (textOut.length > 0) {
        const spill = await this.#store.spillBlob(textOut);
        outputFields = spill.spilled
          ? {
              output: spill.preview,
              outputBlobPath: spill.blobPath,
              outputByteLen: spill.byteLen,
              outputTruncated: true,
            }
          : { output: textOut };
      }

      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected before returning subthread tool output");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);

      const doneEv = await this.#store.appendThreadEvent({
        threadId: session.threadId,
        turnId: activeTurnId,
        providerSessionId: session.sessionId,
        kind: "tool_call",
        payload: {
          toolCallId,
          toolName,
          canonicalAction: toolName,
          riskTier,
          inputSummary,
          status: result.isError ? "failed" : "succeeded",
          ...outputFields,
        },
      });
      this.#hooks.onThreadEvent?.(doneEv);

      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected before returning subthread tool output");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);

      return result;
    }

    // 0. Host-mediated read-only reference repository tools (intercepted before upstream checks)
    if (isReferenceToolName(toolName)) {
      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected before local reference tool execution");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);
      if (session.referenceRoots.length === 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `UNKNOWN_ACTION: Reference tool "${toolName}" is unavailable because no reference repositories are attached to this turn`,
            },
          ],
        };
      }
      const readPolicyDecision = session.executionPolicy.workspaceAuthority.read;
      if (readPolicyDecision !== "allow") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `DENIED: Reference tool "${toolName}" requires read='allow' (got '${String(readPolicyDecision)}')`,
            },
          ],
        };
      }

      const toolCallId =
        typeof params._meta?.["toolCallId"] === "string" &&
        params._meta["toolCallId"].trim()
          ? params._meta["toolCallId"].trim()
          : typeof rpcId === "string" || typeof rpcId === "number"
            ? String(rpcId)
            : randomUUID();
      const inputSummary = summarizeInput(rawArgs);

      const startedEv = await this.#store.appendThreadEvent({
        threadId: session.threadId,
        turnId: activeTurnId,
        providerSessionId: session.sessionId,
        kind: "tool_call",
        payload: {
          toolCallId,
          toolName,
          canonicalAction: toolName,
          riskTier: "read",
          inputSummary,
          status: "started",
        },
      });
      this.#hooks.onThreadEvent?.(startedEv);

      // Re-verify session/turn/connection after async event persistence and before I/O
      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected before reference tool I/O");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);

      const abortController = new AbortController();
      const unsubDisc = connTracker.onDisconnect(() => {
        abortController.abort();
      });

      let result: Awaited<ReturnType<typeof executeReferenceToolAsync>>;
      try {
        result = await executeReferenceToolAsync(toolName, rawArgs, {
          referenceRoots: session.referenceRoots,
          getGrantedFolders: () => {
            if (connTracker.isDisconnected()) {
              return [];
            }
            this.#requireValidSessionForLocalTools(session, activeTurnId);
            return session.getGrantedFolders();
          },
          signal: abortController.signal,
        });
      } finally {
        unsubDisc();
      }

      // Re-verify session/turn/generation/disconnect AFTER I/O and BEFORE returning data
      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected during local reference tool execution");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);

      const textOut = result.content[0]?.text ?? "";
      let outputFields: Record<string, unknown> = {};
      if (result.isError) {
        outputFields = { error: textOut };
      } else if (textOut.length > 0) {
        const spill = await this.#store.spillBlob(textOut);
        outputFields = spill.spilled
          ? {
              output: spill.preview,
              outputBlobPath: spill.blobPath,
              outputByteLen: spill.byteLen,
              outputTruncated: true,
            }
          : { output: textOut };
      }

      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected before returning reference tool output");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);

      const doneEv = await this.#store.appendThreadEvent({
        threadId: session.threadId,
        turnId: activeTurnId,
        providerSessionId: session.sessionId,
        kind: "tool_call",
        payload: {
          toolCallId,
          toolName,
          canonicalAction: toolName,
          riskTier: "read",
          inputSummary,
          status: result.isError ? "failed" : "succeeded",
          ...outputFields,
        },
      });
      this.#hooks.onThreadEvent?.(doneEv);

      // Final post-persistence revalidation immediately before returning local reference data
      if (connTracker.isDisconnected()) {
        throw new Error("Client disconnected before returning reference tool output");
      }
      this.#requireValidSessionForLocalTools(session, activeTurnId);
      if (!result.isError) {
        const finalGrants = session.getGrantedFolders();
        for (const root of session.referenceRoots) {
          assertGrantedWorkingDir(root.rootPath, finalGrants);
        }
      }
      return result;
    }

    if (session.referenceOnly) {
      this.#requireValidSessionForLocalTools(session, activeTurnId);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `DENIED: Tool "${toolName}" is not permitted in reference-only gateway sessions`,
          },
        ],
      };
    }

    const { conn, client } = this.#requireValidSessionForUpstream(
      session,
      activeTurnId,
    );

    let catalog: ConnectionCatalog;
    try {
      catalog = await this.#ensureCatalog(conn);
    } catch (err) {
      if (this.#isConnectionAbortRetryable(err, conn)) {
        this.#requireValidSessionForUpstream(session, activeTurnId);
        catalog = await this.#ensureCatalog(conn);
      } else {
        throw err;
      }
    }
    this.#requireValidSessionForUpstream(session, activeTurnId);

    const observeResponseCatalog = async (
      headers?: Headers,
      rpcResult?: unknown,
    ): Promise<void> => {
      const drifted = session.upstreamClient
        ? this.#observeRunPrincipalCatalogVersion(
            conn,
            session,
            this.#extractObservedCatalogVersion(headers, rpcResult),
          ) === "drifted"
        : this.#observeCatalogVersion(
            conn.id,
            catalog.catalogVersion,
            headers,
            rpcResult,
          );
      if (drifted) {
        const latestConn = this.#registry.getConnection(conn.id);
        if (
          latestConn &&
          latestConn.status === "connected" &&
          latestConn.memberId === session.memberId &&
          latestConn.generation === session.generation
        ) {
          await this.#ensureCatalog(latestConn).catch(() => {});
        }
      }
    };

    // 1. Progressive discovery meta-tools (actions_search, actions_describe)
    if (toolName === "actions_search") {
      this.#requireValidSessionForUpstream(session, activeTurnId);
      let observedHeaders: Headers | undefined;
      const upstream = await client.callMcp<{
        result?: unknown;
        error?: { message?: string };
      }>(
        {
          jsonrpc: "2.0",
          id: rpcId,
          method: "tools/call",
          params: { name: toolName, arguments: rawArgs },
        },
        {
          tools: "hybrid",
          onResponseHeaders: (headers) => {
            observedHeaders = headers;
          },
        },
      );
      await observeResponseCatalog(observedHeaders, upstream?.result);
      if (upstream?.error) {
        return {
          isError: true,
          content: [{ type: "text", text: upstream.error.message ?? "Search failed" }],
        };
      }
      return this.#filterToolCallResultPayload(
        toolName,
        upstream?.result,
        session,
        catalog,
      );
    }

    if (toolName === "actions_describe") {
      const requested = Array.isArray(rawArgs["actions"])
        ? rawArgs["actions"].filter((a): a is string => typeof a === "string")
        : [];
      const permitted: string[] = [];
      const blocked: string[] = [];
      for (const act of requested) {
        const block = evaluateHardBlock(
          act,
          session.principalKind,
          session.triggerKind,
        );
        if (block.blocked || !this.#lookupCatalogAction(catalog, act)) {
          blocked.push(act);
        } else {
          permitted.push(act);
        }
      }
      if (permitted.length === 0) {
        const data = { actions: [], notFound: blocked };
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }
      this.#requireValidSessionForUpstream(session, activeTurnId);
      let observedHeaders: Headers | undefined;
      const upstream = await client.callMcp<{
        result?: unknown;
        error?: { message?: string };
      }>(
        {
          jsonrpc: "2.0",
          id: rpcId,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: { ...rawArgs, actions: permitted },
          },
        },
        {
          tools: "hybrid",
          onResponseHeaders: (headers) => {
            observedHeaders = headers;
          },
        },
      );
      await observeResponseCatalog(observedHeaders, upstream?.result);
      if (upstream?.error) {
        return {
          isError: true,
          content: [{ type: "text", text: upstream.error.message ?? "Describe failed" }],
        };
      }
      return this.#filterToolCallResultPayload(
        toolName,
        upstream?.result,
        session,
        catalog,
        blocked,
      );
    }

    // 2. Resolve target action, input, retryKey, and viaTool
    let targetActionName = toolName;
    let actionInput: unknown = rawArgs;
    let suppliedRetryKey: string | undefined;
    const viaTool = toolName;

    if (toolName === "actions_read") {
      targetActionName =
        typeof rawArgs["action"] === "string" ? rawArgs["action"].trim() : "";
      actionInput = rawArgs["input"] ?? {};
    } else if (
      toolName === "actions_run" ||
      toolName === "actions_run_destructive"
    ) {
      targetActionName =
        typeof rawArgs["action"] === "string" ? rawArgs["action"].trim() : "";
      actionInput = rawArgs["input"];
      suppliedRetryKey =
        typeof rawArgs["retryKey"] === "string"
          ? rawArgs["retryKey"].trim()
          : undefined;
    }

    // 3. Hard-block check on requested action name before catalog lookup
    const initialBlock = evaluateHardBlock(
      targetActionName,
      session.principalKind,
      session.triggerKind,
    );
    if (initialBlock.blocked) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `BLOCKED: ${initialBlock.reason ?? "Action is not permitted"}`,
          },
        ],
      };
    }

    // 4. Lookup in full canonical catalog (fail closed on unknown action)
    let resolvedMeta = this.#lookupCatalogAction(catalog, targetActionName);
    if (!resolvedMeta) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `UNKNOWN_ACTION: Action "${targetActionName}" is not present in the workspace catalog and failed closed`,
          },
        ],
      };
    }

    // Handle direct mutation wrapper { retryKey, input }
    if (
      toolName !== "actions_read" &&
      toolName !== "actions_run" &&
      toolName !== "actions_run_destructive" &&
      resolvedMeta.mutation
    ) {
      if (
        Object.hasOwn(rawArgs, "input") &&
        (typeof rawArgs["retryKey"] === "string" ||
          Object.keys(rawArgs).length <= 2)
      ) {
        actionInput = rawArgs["input"];
      }
      if (typeof rawArgs["retryKey"] === "string") {
        suppliedRetryKey = rawArgs["retryKey"].trim();
      }
    }

    // Resolve delegated workspace.externalTool.invoke -> ext.<appSlug>.<toolName>
    let unwrappedHashInput: unknown = actionInput;
    let isDelegatedExternalInvoke = false;
    for (const norm of normalizeActionForms(resolvedMeta.canonicalName)) {
      if (
        norm === "workspace_external_tool_invoke" ||
        norm === "workspace_externaltool_invoke"
      ) {
        isDelegatedExternalInvoke = true;
        const inp =
          actionInput &&
          typeof actionInput === "object" &&
          !Array.isArray(actionInput)
            ? (actionInput as Record<string, unknown>)
            : null;
        const appSlug =
          inp && typeof inp["appSlug"] === "string"
            ? inp["appSlug"].trim()
            : "";
        const extToolName =
          inp && typeof inp["toolName"] === "string"
            ? inp["toolName"].trim()
            : "";
        const rawToolField =
          inp && typeof inp["tool"] === "string" ? inp["tool"].trim() : "";

        let lookupTarget = "";
        if (appSlug && extToolName) {
          lookupTarget = `ext.${appSlug}.${extToolName}`;
        } else if (rawToolField) {
          lookupTarget =
            rawToolField.startsWith("ext.") ||
            rawToolField.startsWith("ext:") ||
            rawToolField.startsWith("ext_")
              ? rawToolField
              : `ext.${rawToolField}`;
        }

        if (!lookupTarget) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "UNKNOWN_ACTION: workspace.externalTool.invoke requires (appSlug + toolName) or tool present in catalog",
              },
            ],
          };
        }

        const extLookup = this.#lookupCatalogAction(catalog, lookupTarget);
        if (!extLookup) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `UNKNOWN_ACTION: External tool "${lookupTarget}" is absent from workspace catalog and failed closed`,
              },
            ],
          };
        }
        resolvedMeta = extLookup;
        if (inp && Object.hasOwn(inp, "input")) {
          unwrappedHashInput = inp["input"];
          if (!appSlug && !extToolName && rawToolField) {
            const parts = extLookup.canonicalName.split(".");
            if (parts.length >= 3 && parts[0] === "ext") {
              actionInput = {
                appSlug: parts[1],
                toolName: parts.slice(2).join("."),
                input: inp["input"] ?? {},
              };
            }
          }
        }
        break;
      }
    }

    // Re-run hard block on resolved canonical name
    const canonicalBlock = evaluateHardBlock(
      resolvedMeta.canonicalName,
      session.principalKind,
      session.triggerKind,
    );
    if (canonicalBlock.blocked) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `BLOCKED: ${canonicalBlock.reason ?? "Action is not permitted"}`,
          },
        ],
      };
    }

    // Guard hybrid runner read/write semantics before dispatch
    if (toolName === "actions_read" && resolvedMeta.mutation) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `INVALID_INPUT: "${resolvedMeta.canonicalName}" is a mutation and cannot be called via actions_read`,
          },
        ],
      };
    }
    if (
      (toolName === "actions_run" || toolName === "actions_run_destructive") &&
      !resolvedMeta.mutation &&
      !isDelegatedExternalInvoke
    ) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `INVALID_INPUT: "${resolvedMeta.canonicalName}" is read-only and must be called via actions_read`,
          },
        ],
      };
    }

    // 5. Determine effective RiskTier and pre-dispatch TierDecision
    let effectiveRiskTier: RiskTier = resolvedMeta.riskTier;
    if (resolvedMeta.external && !resolvedMeta.mutation) {
      if (this.#externalReadPolicy === "external_effect") {
        effectiveRiskTier = "external_effect";
      } else {
        effectiveRiskTier = "read";
      }
    } else if (
      resolvedMeta.external &&
      resolvedMeta.mutation &&
      effectiveRiskTier !== "destructive"
    ) {
      effectiveRiskTier = "external_effect";
    }
    const scheduleOrPublish = isScheduleMutationOrPublishAction(
      resolvedMeta.canonicalName,
    );
    if (scheduleOrPublish) {
      effectiveRiskTier = "admin";
    }

    const rawPolicyDecision =
      session.executionPolicy.workspaceAuthority[effectiveRiskTier];
    if (
      typeof rawPolicyDecision !== "string" ||
      !VALID_TIER_DECISIONS.has(rawPolicyDecision as TierDecision)
    ) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `DENIED: Invalid workspaceAuthority value for "${effectiveRiskTier}"; failing closed`,
          },
        ],
      };
    }
    let decision: TierDecision = rawPolicyDecision as TierDecision;
    if (
      resolvedMeta.external &&
      !resolvedMeta.mutation &&
      this.#externalReadPolicy === "confirm" &&
      decision === "allow"
    ) {
      decision = "confirm";
    }
    // Never upgrade "deny" -> "confirm"; only clamp "allow" -> "confirm" for schedule/publish.
    if (scheduleOrPublish && decision === "allow") {
      decision = "confirm";
    }

    if (decision === "deny") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `DENIED: Action "${resolvedMeta.canonicalName}" (${effectiveRiskTier}) is denied by execution policy`,
          },
        ],
      };
    }

    const isGatedExecution = resolvedMeta.mutation || decision === "confirm";
    const toolCallId =
      typeof params._meta?.["toolCallId"] === "string" &&
      params._meta["toolCallId"].trim()
        ? params._meta["toolCallId"].trim()
        : typeof rpcId === "string" || typeof rpcId === "number"
          ? String(rpcId)
          : randomUUID();
    const retryKey =
      suppliedRetryKey && suppliedRetryKey.length > 0
        ? suppliedRetryKey
        : `dt:${sha256Hex(`${activeTurnId}:${toolCallId}`).slice(0, 24)}`;
    const argsHash = sha256Hex(
      stableStringify({
        canonicalAction: resolvedMeta.canonicalName,
        input: unwrappedHashInput ?? {},
      }),
    );

    const buildUpstreamParams = () => {
      if (toolName === "actions_read") {
        return {
          name: "actions_read",
          arguments: {
            action: isDelegatedExternalInvoke
              ? "workspace.externalTool.invoke"
              : resolvedMeta.canonicalName,
            input: actionInput ?? {},
          },
        };
      }
      if (
        toolName === "actions_run" ||
        toolName === "actions_run_destructive"
      ) {
        return {
          name: toolName,
          arguments: {
            action: isDelegatedExternalInvoke
              ? "workspace.externalTool.invoke"
              : resolvedMeta.canonicalName,
            retryKey,
            input: actionInput ?? {},
          },
        };
      }
      if (resolvedMeta.mutation) {
        return {
          name: toolName,
          arguments: {
            retryKey,
            input: actionInput ?? {},
          },
        };
      }
      return {
        name: toolName,
        arguments: actionInput ?? {},
      };
    };

    if (!isGatedExecution) {
      // Permitted read action
      const initialLive = this.#requireValidSessionForUpstream(
        session,
        activeTurnId,
      );
      let observedHeaders: Headers | undefined;
      const upstream = await client.callMcp<{
        result?: unknown;
        error?: { message?: string };
      }>(
        {
          jsonrpc: "2.0",
          id: rpcId,
          method: "tools/call",
          params: buildUpstreamParams(),
        },
        {
          tools: "hybrid",
          onResponseHeaders: (headers) => {
            observedHeaders = headers;
          },
        },
      );
      await observeResponseCatalog(observedHeaders, upstream?.result);
      if (upstream?.error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: upstream.error.message ?? "Upstream tool call failed",
            },
          ],
        };
      }
      const readResult = upstream?.result as
        | { isError?: boolean; content?: unknown; structuredContent?: unknown }
        | undefined;
      if (readResult && readResult.isError !== true) {
        const refs = extractRecordReferences(
          resolvedMeta.canonicalName,
          readResult,
        );
        if (refs.length > 0) {
          const workspaceId =
            this.#registry.getConnection(session.workspaceConnectionId)
              ?.installationId ?? initialLive.conn.installationId;
          for (const ref of refs) {
            try {
              const attached = await this.#store.upsertThreadRecord({
                threadId: session.threadId,
                workspaceId,
                module: ref.module,
                entity: ref.type,
                recordId: ref.id,
                label: ref.label ?? `${ref.type} ${ref.id}`,
                linkRole: "referenced",
              });
              this.#hooks.onThreadEvent?.(attached.event);
            } catch {
              // Best-effort record attachment
            }
          }
        }
      }
      return upstream?.result ?? { content: [] };
    }

    // Check duplicate retryKey cleanly before write-ahead insert
    const handleDuplicateRetryKey = (
      existing: import("../types.ts").ToolExecution,
    ): unknown => {
      const priorArgsHash =
        existing.argsHash ??
        (existing.inputSummary &&
        typeof existing.inputSummary["_argsHash"] === "string"
          ? existing.inputSummary["_argsHash"]
          : null);
      if (
        existing.canonicalAction !== resolvedMeta.canonicalName ||
        (priorArgsHash && priorArgsHash !== argsHash)
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `CONFLICT: retryKey "${retryKey}" was already used for "${existing.canonicalAction}" with different arguments`,
            },
          ],
        };
      }
      if (existing.status === "succeeded" && existing.receipt) {
        if (
          Object.hasOwn(existing.receipt, "result") &&
          existing.receipt["result"] !== undefined
        ) {
          return existing.receipt["result"];
        }
        return {
          content: [
            { type: "text", text: JSON.stringify(existing.receipt) },
          ],
          structuredContent: existing.receipt,
        };
      }
      if (
        existing.status === "unknown_outcome" ||
        existing.status === "dispatched" ||
        existing.status === "confirmed"
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `UNCERTAIN_OUTCOME: Action ${existing.canonicalAction} with retryKey "${retryKey}" already has status "${existing.status}". Reconcile before retrying.`,
            },
          ],
        };
      }
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `DUPLICATE_RETRY_KEY: Action ${existing.canonicalAction} with retryKey "${retryKey}" already has status "${existing.status}"${existing.errorMessage ? ` (${existing.errorMessage})` : ""}`,
          },
        ],
      };
    };

    const existingSnap = await this.#store.getThreadSnapshot(session.threadId);
    const existingExec = existingSnap.toolExecutions.find(
      (e) => e.retryKey === retryKey,
    );
    if (existingExec) {
      return handleDuplicateRetryKey(existingExec);
    }

    // 6. Write-ahead persistence: intent_logged synchronously BEFORE interaction
    const executionId = `te-${randomUUID()}`;
    const inputSummary = {
      ...summarizeInput(unwrappedHashInput),
      _argsHash: argsHash,
    };
    const resolvedActorKind: "user" | "agent" =
      session.actorKind === "agent" ||
      (session.principalKind === "automation" &&
        session.triggerKind === "agent_run")
        ? "agent"
        : "user";
    try {
      await this.#store.logToolIntent({
        id: executionId,
        threadId: session.threadId,
        turnId: activeTurnId,
        workspaceConnectionId: session.workspaceConnectionId,
        canonicalAction: resolvedMeta.canonicalName,
        viaTool,
        riskTier: effectiveRiskTier,
        retryKey,
        argsHash,
        inputSummary,
        status: "intent_logged",
        actorKind: resolvedActorKind,
        agentId: session.agentId ?? null,
        runId: session.runId ?? null,
      });
    } catch (err) {
      const msgText = err instanceof Error ? err.message : "";
      if (/UNIQUE constraint/i.test(msgText)) {
        const snap = await this.#store.getThreadSnapshot(session.threadId);
        const dup = snap.toolExecutions.find((e) => e.retryKey === retryKey);
        if (dup) {
          return handleDuplicateRetryKey(dup);
        }
      }
      throw err;
    }

    // Track socket disconnect across confirmation wait
    const unregisterDisconnect = connTracker.onDisconnect(() => {
      const activePending = Array.from(this.#pendingConfirmations.values()).find(
        (p) => p.executionId === executionId && !p.settled,
      );
      if (activePending) {
        this.#expirePendingConfirmation(activePending, "client_disconnected");
      }
    });

    try {
      if (decision === "confirm") {
        if (connTracker.isDisconnected() || session.revoked) {
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "denied",
            errorMessage: "MCP request disconnected before confirmation",
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "DENIED: Request disconnected before desktop confirmation",
              },
            ],
          };
        }

        const interactionId = `dc-${randomUUID()}`;
        let resolveWait!: (outcome: {
          readonly approved: boolean;
          readonly expired?: boolean;
          readonly note?: string | undefined;
        }) => void;
        const waitPromise = new Promise<{
          readonly approved: boolean;
          readonly expired?: boolean;
          readonly note?: string | undefined;
        }>((resolve) => {
          resolveWait = resolve;
        });

        const pendingEntry: PendingConfirmation = {
          interactionId,
          executionId,
          threadId: session.threadId,
          turnId: activeTurnId,
          sessionId: session.sessionId,
          canonicalAction: resolvedMeta.canonicalName,
          argsHash,
          retryKey,
          settled: false,
          resolve: resolveWait,
        };
        const hadPendingForTurn = this.#hasActiveConfirmationForTurn(activeTurnId);
        this.#pendingConfirmations.set(interactionId, pendingEntry);
        if (!hadPendingForTurn) {
          this.#emitTurnWaitingChanged({
            threadId: session.threadId,
            turnId: activeTurnId,
            sessionId: session.sessionId,
            waiting: true,
          });
        }

        try {
          const created = await this.#store.createInteraction({
            id: interactionId,
            threadId: session.threadId,
            turnId: activeTurnId,
            kind: "desktop_confirmation",
            title: `Confirm ${resolvedMeta.canonicalName} (${effectiveRiskTier})`,
            payload: {
              executionId,
              canonicalAction: resolvedMeta.canonicalName,
              viaTool,
              riskTier: effectiveRiskTier,
              retryKey,
              argsHash,
              inputSummary,
              workspaceConnectionId: session.workspaceConnectionId,
            },
            transitionTurnToWaiting: true,
          });
          this.#hooks.onThreadEvent?.(created.event);
        } catch (err) {
          pendingEntry.settled = true;
          this.#pendingConfirmations.delete(interactionId);
          if (!this.#hasActiveConfirmationForTurn(activeTurnId)) {
            this.#emitTurnWaitingChanged({
              threadId: session.threadId,
              turnId: activeTurnId,
              sessionId: session.sessionId,
              waiting: false,
            });
          }
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "denied",
            errorMessage:
              err instanceof Error
                ? err.message
                : "Failed to persist desktop confirmation",
          });
          throw err;
        }

        if (connTracker.isDisconnected() || session.revoked) {
          this.#expirePendingConfirmation(pendingEntry, "client_disconnected");
        }

        const outcome = await waitPromise;
        if (
          !outcome.approved ||
          outcome.expired ||
          connTracker.isDisconnected() ||
          session.revoked
        ) {
          if (!outcome.expired) {
            await this.#updateToolExecutionAndEmit({
              id: executionId,
              status: "denied",
              errorMessage:
                outcome.note?.trim() || "Denied by desktop user confirmation",
            });
          }
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: outcome.expired
                  ? "DENIED: Confirmation expired because client disconnected or session was revoked"
                  : `DENIED: User declined ${resolvedMeta.canonicalName}${outcome.note ? ` (${outcome.note})` : ""}`,
              },
            ],
          };
        }
      }

      // Pre-dispatch liveness check (principal/token/turn/socket)
      const isLiveForDispatch = () => {
        const liveConn = this.#registry.getConnection(
          session.workspaceConnectionId,
        );
        const liveRegistryClient = this.#registry.getClient(
          session.workspaceConnectionId,
          {
            memberId: session.memberId,
            generation: session.generation,
          },
        );
        const turnFenced =
          session.turnId !== activeTurnId ||
          Boolean(this.#fencedTurns.get(session.sessionId)?.has(activeTurnId)) ||
          this.#fencedTurnIds.has(activeTurnId);
        if (
          connTracker.isDisconnected() ||
          session.revoked ||
          turnFenced ||
          this.#sessions.get(session.sessionId) !== session ||
          !liveConn ||
          !liveRegistryClient ||
          liveConn.status !== "connected" ||
          liveConn.memberId !== session.memberId ||
          liveConn.generation !== session.generation
        ) {
          return null;
        }
        return {
          conn: liveConn,
          dispatchClient: session.upstreamClient ?? liveRegistryClient,
        };
      };

      const dispatchAbortController = new AbortController();
      let resolveDispatchDone!: () => void;
      const dispatchDone = new Promise<void>((resolve) => {
        resolveDispatchDone = resolve;
      });
      const dispatchEntry = {
        executionId,
        sessionId: session.sessionId,
        abortController: dispatchAbortController,
        done: dispatchDone,
        phase: "pre_dispatch" as "pre_dispatch" | "dispatched",
      };
      let inflightSet = this.#inflightDispatches.get(activeTurnId);
      if (!inflightSet) {
        inflightSet = new Set();
        this.#inflightDispatches.set(activeTurnId, inflightSet);
      }
      inflightSet.add(dispatchEntry);

      try {
        const preCommitLive = isLiveForDispatch();
        if (!preCommitLive || dispatchAbortController.signal.aborted) {
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "denied",
            errorMessage:
              "Session, turn, or connection invalidated before dispatch",
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "DENIED: Session, turn, or workspace connection became invalid before dispatch",
              },
            ],
          };
        }

        // Write-ahead step 2 -> 3: commit 'confirmed' then check fence before 'dispatched' & upstream HTTP call
        await this.#updateToolExecutionAndEmit({
          id: executionId,
          status: "confirmed",
        });

        const midLive = isLiveForDispatch();
        if (!midLive || dispatchAbortController.signal.aborted) {
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "denied",
            errorMessage:
              "Session, turn, or connection fenced after confirmation before dispatch",
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "DENIED: Session, turn, or workspace connection invalidated before dispatch",
              },
            ],
          };
        }

        const inputScheduleId = extractScheduleIdAndRunTargets(
          resolvedMeta.canonicalName,
          actionInput,
        );
        if (inputScheduleId) {
          await this.#invalidateGrantsForConnection(
            midLive.conn,
            inputScheduleId,
          );
        }

        const immediateLive = isLiveForDispatch();
        if (!immediateLive || dispatchAbortController.signal.aborted) {
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "denied",
            errorMessage:
              "Session, principal, turn, or socket invalidated immediately before upstream HTTP call",
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "DENIED: Session, principal, turn, or socket invalidated immediately before upstream dispatch",
              },
            ],
          };
        }

        dispatchEntry.phase = "dispatched";
        await this.#updateToolExecutionAndEmit({
          id: executionId,
          status: "dispatched",
        });

        // Dispatch upstream
        let upstream: {
          result?: unknown;
          error?: { message?: string };
        };
        let observedHeaders: Headers | undefined;
        try {
          upstream = await immediateLive.dispatchClient.callMcp<{
            result?: unknown;
            error?: { message?: string };
          }>(
            {
              jsonrpc: "2.0",
              id: rpcId,
              method: "tools/call",
              params: buildUpstreamParams(),
            },
            {
              tools: "hybrid",
              signal: dispatchAbortController.signal,
              onResponseHeaders: (headers) => {
                observedHeaders = headers;
              },
            },
          );
          await observeResponseCatalog(observedHeaders, upstream?.result);
        } catch (err) {
          await observeResponseCatalog(observedHeaders);
          const message =
            err instanceof Error ? err.message : "Upstream MCP dispatch failed";
          const isDeterministic4xx =
            !dispatchAbortController.signal.aborted &&
            err instanceof WorkspaceActionError &&
            err.status >= 400 &&
            err.status < 500 &&
            err.status !== 408 &&
            err.status !== 429;
          if (isDeterministic4xx) {
            await this.#updateToolExecutionAndEmit({
              id: executionId,
              status: "failed",
              errorMessage: message,
            });
            return {
              isError: true,
              content: [{ type: "text", text: `UPSTREAM_ERROR: ${message}` }],
            };
          }
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "unknown_outcome",
            errorMessage: dispatchAbortController.signal.aborted
              ? "Turn was interrupted while upstream mutation dispatch was in flight"
              : message,
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `UNCERTAIN_OUTCOME: Dispatch for ${resolvedMeta.canonicalName} (${retryKey}) may have executed upstream (${message}). Recorded as unknown_outcome; reconcile audit receipt before retrying.`,
              },
            ],
          };
        }

        if (upstream?.error) {
          const message = upstream.error.message ?? "Upstream MCP error";
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "failed",
            errorMessage: message,
          });
          return {
            isError: true,
            content: [{ type: "text", text: message }],
          };
        }

        const rawRes = upstream?.result;
        const resObj =
          rawRes !== undefined &&
          rawRes !== null &&
          typeof rawRes === "object" &&
          !Array.isArray(rawRes)
            ? (rawRes as Record<string, unknown>)
            : null;
        const structured = resObj?.["structuredContent"];
        const hasValidStructured =
          typeof structured === "object" &&
          structured !== null &&
          !Array.isArray(structured);
        const hasValidCallToolShape =
          resObj !== null &&
          (Array.isArray(resObj["content"]) || hasValidStructured);
        if (!hasValidCallToolShape) {
          const message =
            "Upstream MCP tool call returned missing or malformed CallToolResult";
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "unknown_outcome",
            errorMessage: message,
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `UNCERTAIN_OUTCOME: ${message} (${retryKey}); reconcile audit receipt before retrying.`,
              },
            ],
          };
        }

        const toolResult = rawRes as {
          isError?: boolean;
          content?: unknown;
          structuredContent?: unknown;
        };
        if (toolResult.isError === true) {
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "failed",
            receipt: {
              retryKey,
              result: toolResult,
            },
            errorMessage: "Upstream tool returned isError=true",
          });
          return toolResult;
        }

        const resultScheduleId = extractScheduleIdAndRunTargets(
          resolvedMeta.canonicalName,
          actionInput,
          toolResult,
        );
        if (resultScheduleId && resultScheduleId !== inputScheduleId) {
          await this.#invalidateGrantsForConnection(
            immediateLive.conn,
            resultScheduleId,
          );
        }

        const refs = extractRecordReferences(
          resolvedMeta.canonicalName,
          toolResult,
        );
        for (const ref of refs) {
          try {
            const attached = await this.#store.upsertThreadRecord({
              threadId: session.threadId,
              workspaceId: immediateLive.conn.installationId,
              module: ref.module,
              entity: ref.type,
              recordId: ref.id,
              label: ref.label ?? `${ref.type} ${ref.id}`,
              linkRole: "referenced",
            });
            this.#hooks.onThreadEvent?.(attached.event);
          } catch {
            // Best-effort record attachment
          }
        }

        const pendingApprovalId =
          resolvedMeta.riskTier !== "read"
            ? extractPendingApprovalId(toolResult)
            : null;
        if (pendingApprovalId) {
          await this.#updateToolExecutionAndEmit({
            id: executionId,
            status: "pending_approval",
            receipt: {
              retryKey,
              approvalId: pendingApprovalId,
              canonicalAction: resolvedMeta.canonicalName,
              result: toolResult,
            },
          });
          try {
            await this.#hooks.onPendingApprovalCreated?.({
              threadId: session.threadId,
              turnId: session.turnId,
              workspaceConnectionId: session.workspaceConnectionId,
              workspaceName: immediateLive.conn.name,
              approvalId: pendingApprovalId,
              canonicalAction: resolvedMeta.canonicalName,
              viaTool,
              riskTier: resolvedMeta.riskTier,
              inputSummary: summarizeInput(actionInput),
            });
          } catch {
            // Best-effort inline approval link notification
          }
          return toolResult;
        }

        await this.#updateToolExecutionAndEmit({
          id: executionId,
          status: "succeeded",
          receipt: {
            retryKey,
            canonicalAction: resolvedMeta.canonicalName,
            result: redactToolReceiptValue(
              resolvedMeta.canonicalName,
              toolResult,
            ),
          },
        });

        return toolResult;
      } finally {
        inflightSet.delete(dispatchEntry);
        if (inflightSet.size === 0) {
          this.#inflightDispatches.delete(activeTurnId);
        }
        resolveDispatchDone();
      }
    } finally {
      unregisterDisconnect();
    }
  }

  async #invalidateGrantsForConnection(
    conn: WorkspaceConnectionRecord,
    scheduleId: string,
  ): Promise<void> {
    await this.#store.invalidateDeviceExecutionGrantsForScheduleMutation({
      workspaceId: conn.id,
      scheduleId,
    });
    if (conn.installationId && conn.installationId !== conn.id) {
      await this.#store.invalidateDeviceExecutionGrantsForScheduleMutation({
        workspaceId: conn.installationId,
        scheduleId,
      });
    }
  }
}
