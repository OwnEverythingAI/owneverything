import { createHash } from "node:crypto";
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalToolPort,
  PendingApprovalOutcome,
  type ExternalToolDescriptor,
  type ExternalToolService,
} from "@owneverything/contracts";
import {
  ActionError,
  CONNECTION_MANAGE,
  CONNECTION_READ,
  EXTERNAL_TOOL_INVOKE_ACTION,
  agentCallableActions,
  agentCallableActionsForPrincipal,
  agentPromptsFor,
  personalAiCallableActions,
  personalAiCallableActionsForPrincipal,
  resolveExternalToolAutonomyDecision,
  type ActionRegistry,
  type ActionRuntime,
  type AgentPromptRegistry,
  type PortRegistry,
  type Principal,
} from "@owneverything/core";
import {
  buildExternalCatalogEntries,
  buildHybridMetaTools,
  buildNativeCatalogEntries,
  callViaForTool,
  describeHybridCatalog,
  HYBRID_DIRECT_ACTIONS,
  HYBRID_META_TOOL_NAMES,
  HYBRID_META_TOOL_SET,
  HybridReadArguments,
  HybridRunArguments,
  resolveHybridMode,
  searchHybridCatalog,
  type ToolDisclosureMode,
} from "./hybrid.ts";

export const SERVER_NAME = "owneverything";
export const SERVER_VERSION = "0.5.0";
/** The full action contract, including mutations this server cannot call. */
export const ACTIONS_RESOURCE_URI = "owneverything://actions";
/** Every prompt's one argument: what the member wants, in their words. */
export const PROMPT_REQUEST = "request";

/** What the server needs from a composed platform; `createPlatform` returns a superset. */
export interface ReadOnlyPlatform {
  actions: ActionRegistry;
  runtime: ActionRuntime;
  db?: unknown;
  ports?: PortRegistry;
  /** Requests a member's AI client can start from (ADR 0074). */
  prompts?: AgentPromptRegistry;
}

export interface ServerOptions {
  /** Receives one JSON audit line per call. Defaults to stderr; stdout carries the MCP transport. */
  audit?: (line: string) => void;
  /** Extra fields on every audit line, such as the transport and credential version. */
  auditFields?: Record<string, unknown>;
  /**
   * Namespace retry keys by the actor's run ID as well as the agent (ADR 0044),
   * so a key repeated within one run replays and the same key in another run is
   * a separate request.
   */
  scopeReceiptsToRun?: boolean;
  /**
   * Enabled workspace app IDs for filtering `tools/list` and `owneverything://actions` (F16).
   * When omitted, all installed apps are treated as enabled.
   */
  enabledApps?: readonly string[];
  /** Optional external tool capability port override for federated `ext_*` tools (ADR 0070 + ADR 0072). */
  externalTools?: ExternalToolService;
  /** Optional database handle passed to `ExternalToolService` when not provided on `platform.db`. */
  db?: unknown;
  /**
   * Controls how `tools/list` presents permitted actions (ADR 0077).
   * Defaults to `"auto"` (Hybrid for Personal AI Connections above threshold;
   * direct listing for smaller fixtures and Autonomous Agents).
   */
  toolDisclosure?: ToolDisclosureMode;
  /**
   * Optional override for the action names kept directly in `tools/list` during
   * Hybrid mode (ADR 0077). Actions marked `agent.alwaysLoad` are always kept.
   */
  directActions?: readonly string[];
  /**
   * When true, attaches `_meta["owneverything/action"]` on every tool and
   * `_meta["owneverything/catalogVersion"]` on `tools/list`. Defaults to `false`.
   */
  includeActionMeta?: boolean;
}

export type DesktopActionRiskTier =
  | "read"
  | "internal_write"
  | "external_effect"
  | "destructive"
  | "admin";

export interface McpActionMeta {
  canonicalName: string;
  riskTier: DesktopActionRiskTier;
  mutation: boolean;
  destructive: boolean;
  external: boolean;
}

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const externalReadAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const externalWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const DESTRUCTIVE_ACTION_PATTERN =
  /\.(delete|remove|archive|revoke|disconnect|cancel|reject|approve|batchApprove|bulkUpdate|restore)$/;

const EXTERNAL_DESTRUCTIVE_VERBS = new Set([
  "delete",
  "remove",
  "archive",
  "revoke",
  "disconnect",
  "cancel",
  "destroy",
  "purge",
]);

function isDestructiveExternalTool(tool: ExternalToolDescriptor): boolean {
  if (tool.riskTier === "read") return false;
  if (DESTRUCTIVE_ACTION_PATTERN.test(tool.canonicalName)) return true;
  const tokens = tool.toolName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some((token) => EXTERNAL_DESTRUCTIVE_VERBS.has(token));
}

function actionMetaForNative(
  action: ReturnType<ActionRegistry["describe"]>[number],
): McpActionMeta {
  if (!action.mutation) {
    return {
      canonicalName: action.name,
      riskTier: "read",
      mutation: false,
      destructive: false,
      external: false,
    };
  }
  const destructive = DESTRUCTIVE_ACTION_PATTERN.test(action.name);
  let riskTier: DesktopActionRiskTier;
  if (action.riskTier === "admin") {
    riskTier = "admin";
  } else if (action.riskTier === "external_effect") {
    riskTier = "external_effect";
  } else {
    riskTier = destructive ? "destructive" : "internal_write";
  }
  return {
    canonicalName: action.name,
    riskTier,
    mutation: true,
    destructive,
    external: false,
  };
}

function actionMetaForExternal(tool: ExternalToolDescriptor): McpActionMeta {
  if (tool.riskTier === "read") {
    return {
      canonicalName: tool.canonicalName,
      riskTier: "read",
      mutation: false,
      destructive: false,
      external: true,
    };
  }
  const destructive = isDestructiveExternalTool(tool);
  return {
    canonicalName: tool.canonicalName,
    riskTier: destructive ? "destructive" : "external_effect",
    mutation: true,
    destructive,
    external: true,
  };
}

function computeCatalogVersion(
  actions: readonly ReturnType<ActionRegistry["describe"]>[number][],
  externalDescriptors: readonly ExternalToolDescriptor[],
): string {
  const entries = [
    ...actions.map((action) => ({
      toolName: toMcpToolName(action.name),
      ...actionMetaForNative(action),
    })),
    ...externalDescriptors.map((tool) => ({
      toolName: tool.mcpName,
      ...actionMetaForExternal(tool),
    })),
  ].sort((a, b) => a.canonicalName.localeCompare(b.canonicalName));
  return shortHash(JSON.stringify(entries));
}

function annotationsForAction(
  action: ReturnType<ActionRegistry["describe"]>[number],
) {
  if (!action.mutation) return readAnnotations;
  const openWorldHint =
    action.riskTier === "external_effect" ||
    action.name === "workspace.approval.approve" ||
    action.name === "workspace.approval.batchApprove";
  const destructiveHint =
    action.riskTier === "external_effect" ||
    action.riskTier === "admin" ||
    DESTRUCTIVE_ACTION_PATTERN.test(action.name);
  return {
    readOnlyHint: false,
    destructiveHint,
    idempotentHint: true,
    openWorldHint,
  } as const;
}

/** Every registered action that does not mutate state, in registration order. */
export function readOnlyActions(actions: ActionRegistry) {
  return actions.describe().filter((action) => !action.mutation);
}

/** Read actions plus mutations marked `agentInvocable` (ADR 0039). */
export const agentActions = agentCallableActions;

/** A mutation tool's arguments: the client's retry key and the action input. */
export const MutationArguments = z.strictObject({
  retryKey: z.string().min(1).max(128),
  input: z.unknown(),
});

/** Schema keywords whose values are data, not schemas. */
const SCHEMA_DATA = new Set(["default", "const", "enum", "examples"]);

/**
 * A tool's input schema without what a model cannot use (ADR 0074): a
 * `pattern` that only restates the `format` beside it, such as the expression
 * for a UUID or a date, and the safe-integer bounds every JSON integer already
 * has. Together they are about a quarter of a default installation's tool
 * list. The runtime still validates every call with the action's own schema.
 */
export function leanSchema<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map(leanSchema) as T;
  if (typeof schema !== "object" || schema === null) return schema;
  const source = schema as Record<string, unknown>;
  const restated =
    typeof source["format"] === "string" && typeof source["pattern"] === "string";
  const lean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "pattern" && restated) continue;
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === "minimum" && value === Number.MIN_SAFE_INTEGER) continue;
    lean[key] = SCHEMA_DATA.has(key) ? value : leanSchema(value);
  }
  return lean as T;
}

function objectSchema(name: string, schema: unknown) {
  const inputSchema = schema as Tool["inputSchema"];
  if (inputSchema.type !== "object")
    throw new Error(
      `${name} cannot be an MCP tool: its input schema is not a JSON object`,
    );
  return inputSchema;
}

/**
 * Converts a canonical dotted action name (e.g. `memory.entry.search`) into
 * an MCP tool name containing only `[A-Za-z0-9_-]` (e.g. `memory_entry_search`)
 * so MCP clients that disallow `.` in tool names accept every tool schema.
 */
export function toMcpToolName(actionName: string): string {
  return actionName.replace(/[^A-Za-z0-9_-]/g, "_");
}

function buildToolNameMap(
  actions: readonly ReturnType<ActionRegistry["describe"]>[number][],
): Map<string, string> {
  const normalizedOwners = new Map<string, string>();
  const map = new Map<string, string>();
  for (const action of actions) {
    const mcpName = toMcpToolName(action.name);
    if (HYBRID_META_TOOL_SET.has(mcpName)) {
      throw new Error(
        `MCP tool name collision: "${action.name}" normalizes to reserved meta-tool name "${mcpName}"`,
      );
    }
    const existing = normalizedOwners.get(mcpName);
    if (existing !== undefined && existing !== action.name) {
      throw new Error(
        `MCP tool name collision: "${existing}" and "${action.name}" both normalize to "${mcpName}"`,
      );
    }
    normalizedOwners.set(mcpName, action.name);
    map.set(mcpName, action.name);
    map.set(action.name, action.name);
  }
  return map;
}

/** The argument a presented tool takes beside the action's input (ADR 0076). */
export const DETAIL_ARGUMENT = "detail";

/**
 * A read tool's input as an AI client sees it (ADR 0076): the action's input
 * with the defaults the action declares for AI callers, and `detail` when the
 * action presents a concise result.
 */
function presentedInput(
  action: ReturnType<ActionRegistry["describe"]>[number],
  schema: Tool["inputSchema"],
): Tool["inputSchema"] {
  const defaults = Object.entries(action.agent.defaults);
  if (!defaults.length && !action.agent.presents) return schema;
  const properties: Record<string, unknown> = {
    ...(schema.properties as Record<string, unknown> | undefined),
  };
  for (const [key, value] of defaults)
    properties[key] = { ...(properties[key] as object), default: value };
  if (action.agent.presents)
    properties[DETAIL_ARGUMENT] = {
      type: "string",
      enum: ["concise", "detailed"],
      default: "concise",
      description:
        "concise returns what most questions need; detailed adds the remaining fields, including IDs for follow-up calls.",
    };
  return { ...schema, properties } as Tool["inputSchema"];
}

/**
 * What a presented tool returns (ADR 0076). Only a tool a module has shaped
 * for a model declares its result: that schema is small by design, where
 * declaring every read's output would grow a default installation's tool list
 * by about three quarters. It is declared when it is a JSON object, which
 * every MCP revision accepts.
 */
function presentedOutput(
  action: ReturnType<ActionRegistry["describe"]>[number],
): Pick<Tool, "outputSchema"> {
  if (!action.agent.outputSchema) return {};
  const schema = leanSchema(action.agent.outputSchema) as { type?: unknown };
  return schema.type === "object"
    ? { outputSchema: schema as NonNullable<Tool["outputSchema"]> }
    : {};
}

/** Asks a client that defers tool definitions to keep this one loaded. */
const ALWAYS_LOAD_META = { "anthropic/alwaysLoad": true } as const;

function toMcpTool(
  action: ReturnType<ActionRegistry["describe"]>[number],
  includeActionMeta = false,
): Tool {
  const toolName = toMcpToolName(action.name);
  const schema = leanSchema(objectSchema(action.name, action.inputSchema));
  const annotations = annotationsForAction(action);
  const baseMeta = action.agent.alwaysLoad ? ALWAYS_LOAD_META : undefined;
  const metaRecord = includeActionMeta
    ? {
        ...(baseMeta ?? {}),
        "owneverything/action": actionMetaForNative(action),
      }
    : baseMeta;
  const meta = metaRecord ? { _meta: metaRecord } : {};
  if (!action.mutation)
    return {
      name: toolName,
      description: action.description,
      inputSchema: presentedInput(action, schema),
      ...presentedOutput(action),
      annotations,
      ...meta,
    };
  const { $schema, ...input } = schema as Record<string, unknown>;
  return {
    name: toolName,
    description: `${action.description} Send the action input as \`input\` and a unique \`retryKey\`; repeat the same key to retry safely.`,
    inputSchema: objectSchema(action.name, {
      ...($schema ? { $schema } : {}),
      type: "object",
      properties: {
        retryKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Chosen by the client. Reusing it returns the first result instead of repeating the change.",
        },
        input,
      },
      required: ["retryKey", "input"],
      additionalProperties: false,
    }),
    annotations,
    ...meta,
  };
}

function toExternalMcpTool(
  tool: ExternalToolDescriptor,
  includeActionMeta = false,
): Tool {
  const schema = objectSchema(tool.canonicalName, tool.inputSchema);
  const meta = includeActionMeta
    ? { _meta: { "owneverything/action": actionMetaForExternal(tool) } }
    : {};
  if (tool.riskTier === "read") {
    return {
      name: tool.mcpName,
      description: tool.description,
      inputSchema: schema,
      annotations: externalReadAnnotations,
      ...meta,
    };
  }
  const { $schema, ...input } = schema as Record<string, unknown>;
  return {
    name: tool.mcpName,
    description: `${tool.description} Send the action input as \`input\` and a unique \`retryKey\`; repeat the same key to retry safely.`,
    inputSchema: objectSchema(tool.canonicalName, {
      ...($schema ? { $schema } : {}),
      type: "object",
      properties: {
        retryKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Chosen by the client. Reusing it returns the first result instead of repeating the change.",
        },
        input,
      },
      required: ["retryKey", "input"],
      additionalProperties: false,
    }),
    annotations: externalWriteAnnotations,
    ...meta,
  };
}

function mapToMcpTools(
  actions: readonly ReturnType<ActionRegistry["describe"]>[number][],
  includeActionMeta = false,
): Tool[] {
  buildToolNameMap(actions);
  return actions.map((action) => toMcpTool(action, includeActionMeta));
}

/**
 * MCP tool definitions: underscore-normalized action names (`toMcpToolName`)
 * and the action's own description. A read tool's input schema is the action's
 * input JSON Schema exactly as `describe()` publishes it. A mutation tool wraps
 * it as `{ retryKey, input }`.
 */
export function agentTools(actions: ActionRegistry): Tool[] {
  return mapToMcpTools(agentActions(actions));
}

/**
 * Role-, policy-, and app-scoped MCP tool definitions for one agent principal (F16).
 */
export function agentToolsForPrincipal(
  actions: ActionRegistry,
  principal: Principal,
  enabledApps?: readonly string[],
): Tool[] {
  return mapToMcpTools(
    agentCallableActionsForPrincipal(actions, principal, enabledApps),
  );
}

/**
 * Role- and app-scoped MCP tool definitions for a Personal AI Connection principal (ADR 0062).
 */
export function personalAiToolsForPrincipal(
  actions: ActionRegistry,
  principal: Principal,
  enabledApps?: readonly string[],
): Tool[] {
  return mapToMcpTools(
    personalAiCallableActionsForPrincipal(actions, principal, enabledApps),
  );
}

/** Read tools only; kept for callers of the ADR 0016 API. */
export function readOnlyTools(actions: ActionRegistry): Tool[] {
  return agentTools(actions).filter((tool) => tool.annotations?.readOnlyHint);
}

const shortHash = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 16);

/** Agent retry keys share the workspace receipt table, namespaced per agent and optionally per run. */
export function agentReceiptKey(
  agentId: string,
  retryKey: string,
  runId?: string,
) {
  const agent = shortHash(agentId);
  return runId === undefined
    ? `mcp:${agent}:${retryKey}`
    : `mcp:${agent}:run:${shortHash(runId)}:${retryKey}`;
}

/** Personal AI Connection retry keys share the workspace receipt table, namespaced per user and token. */
export function personalReceiptKey(
  userId: string,
  tokenId: string,
  retryKey: string,
) {
  return `mcp:user:${shortHash(userId)}:${shortHash(tokenId)}:${retryKey}`;
}

/** Which fields were rejected and why, by path. At most eight, without values. */
export function invalidInputMessage(error: z.ZodError): string {
  const issues = error.issues.slice(0, 8).map((issue) => {
    const path = issue.path.join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  const more = error.issues.length - issues.length;
  return `${issues.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

function errorResult(error: unknown): {
  outcome: string;
  result: CallToolResult;
} {
  // Action errors are safe to show and anything unexpected is sanitized, as in
  // the browser. Rejected input names each field and what is wrong with it,
  // never a value: a model cannot see the form, so it corrects itself from this.
  const [code, message] =
    error instanceof ActionError
      ? [error.code, error.message]
      : error instanceof z.ZodError
        ? ["INVALID_INPUT", invalidInputMessage(error)]
        : ["ERROR", "Unable to complete the action"];
  return {
    outcome: code,
    result: {
      isError: true,
      content: [{ type: "text", text: `${code}: ${message}` }],
    },
  };
}

/** The first sentence of a description, for a one-line pointer. */
const firstSentence = (text: string) => /^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;

export interface ServerInstructionsOptions {
  /** When true, instructions explain Hybrid progressive discovery (ADR 0077). */
  hybrid?: boolean;
  /** All app prefixes available to the caller (including actions reached via meta-tools). */
  allApps?: readonly string[];
  /** Total permitted action count when Hybrid mode summarizes a larger catalog. */
  totalActions?: number;
}

/**
 * What a client is told before it sees any tool (ADR 0076, ADR 0077): what the
 * server is, how its tools are named and which apps this caller has, where to
 * start, and how reading and changing work. A client that defers tool
 * definitions reads this to decide when to search for them, and Claude Code
 * cuts it at 4,096 characters, so the order is most useful first and it stays
 * short.
 */
export function serverInstructions(
  tools: readonly Tool[],
  personalAi: boolean,
  options: ServerInstructionsOptions = {},
): string {
  const hybrid = options.hybrid === true;
  const directDomainTools = hybrid
    ? tools.filter((tool) => !HYBRID_META_TOOL_SET.has(tool.name))
    : tools;
  const apps = options.allApps?.length
    ? [...new Set(options.allApps)].sort()
    : [
        ...new Set(
          directDomainTools.map((tool) => tool.name.split("_")[0]!),
        ),
      ].sort();
  const pinned = directDomainTools.filter(
    (tool) => tool._meta?.["anthropic/alwaysLoad"] === true,
  );
  const example = (suffix: string, fallback: string) =>
    directDomainTools.find((tool) => tool.name.endsWith(suffix))?.name ??
    fallback;
  return [
    personalAi
      ? "OwnEverything: one workspace's business records, work and shared memory. Tools act as you, with your current role and access."
      : "OwnEverything: one workspace's business records, work and shared memory. Tools run with the fixed permissions granted to this agent.",
    hybrid
      ? `Apps available to you: ${apps.join(", ")}. Common tools are listed directly; all ${options.totalActions ?? directDomainTools.length} permitted workspace actions (and any enabled integration tools) are immediately available without changing settings. Use ${HYBRID_META_TOOL_NAMES.search} to find any action by keyword or app, ${HYBRID_META_TOOL_NAMES.describe} to inspect its input schema, and ${HYBRID_META_TOOL_NAMES.read}, ${HYBRID_META_TOOL_NAMES.run}, or ${HYBRID_META_TOOL_NAMES.runDestructive} to run it.`
      : `Tools are named <app>_<thing>_<verb>, such as ${example("_search", "crm_deal_search")} or ${example("_create", "projects_task_create")}. Apps available to you: ${apps.join(", ")}. To find a record, use the app's search tool, then read one in full with its get tool.`,
    ...(pinned.length
      ? [
          `Start with:\n${pinned
            .map((tool) => `- ${tool.name}: ${firstSentence(tool.description ?? "")}`)
            .join("\n")}`,
        ]
      : []),
    'Reading: a search returns one page and says when there are more. Where a tool takes detail, "concise" is the default and "detailed" adds every field, including IDs for follow-up calls.',
    personalAi
      ? "Changing: a tool that changes something takes { retryKey, input }. Use a new retryKey for each change and repeat it to retry safely. An update takes the record's version as expectedVersion. Team roles, secrets, credentials, budgets and app installs stay in the browser."
      : "Changing: a tool that changes something appears only when its action is agent-invocable, and takes { retryKey, input }. Use a new retryKey for each change and repeat it to retry safely. Some changes wait for a person's approval and return a pending approval instead of a result.",
    ...(personalAi
      ? ["Prompts: the server's prompts are ready-made starts for common work, such as creating an automation or adding CRM records."]
      : []),
    `${ACTIONS_RESOURCE_URI} lists every action's contract.`,
  ].join("\n\n");
}

function resolveScopedActionsForPrincipal(
  platform: ReadOnlyPlatform,
  principal: Principal,
  enabledApps?: readonly string[],
): {
  isPersonalAi: boolean;
  toolToAction: Map<string, string>;
  callableAll: ReturnType<ActionRegistry["describe"]>;
  scopedActions: ReturnType<ActionRegistry["describe"]>;
} {
  const personalAi =
    principal.actor.kind === "user" ? principal.actor.personalAi : undefined;
  const isPersonalAi = principal.actor.kind === "user" && Boolean(personalAi);
  const isAgent = principal.actor.kind === "agent";
  if (!isAgent && !isPersonalAi)
    throw new Error(
      "The MCP server serves an agent principal or Personal AI Connection only",
    );
  const callableAll = isPersonalAi
    ? personalAiCallableActions(platform.actions)
    : agentActions(platform.actions).filter(
        (action) =>
          action.agentInvocable &&
          (!principal.managedAgent || action.managedAgentCallable),
      );
  const toolToAction = buildToolNameMap(callableAll);
  const scopedActions = isPersonalAi
    ? personalAiCallableActionsForPrincipal(
        platform.actions,
        principal,
        enabledApps,
      )
    : agentCallableActionsForPrincipal(
        platform.actions,
        principal,
        enabledApps,
      );
  return { isPersonalAi, toolToAction, callableAll, scopedActions };
}

async function discoverPermittedExternalDescriptors(params: {
  externalTools: ExternalToolService | undefined;
  externalDb: unknown;
  principal: Principal;
  isPersonalAi: boolean;
  toolToAction: ReadonlyMap<string, string>;
}): Promise<ExternalToolDescriptor[]> {
  if (!params.externalTools) return [];
  const discovered = await params.externalTools.listEnabledTools(
    params.externalDb,
    params.principal.organizationId,
  );
  const descriptors: ExternalToolDescriptor[] = [];
  const usedNames = new Set<string>(HYBRID_META_TOOL_SET);
  const canReadExternal = params.principal.permissions.includes(CONNECTION_READ);
  const canWriteExternal =
    params.principal.permissions.includes(CONNECTION_MANAGE) &&
    (!params.principal.allowedActions ||
      params.principal.allowedActions.includes(EXTERNAL_TOOL_INVOKE_ACTION));
  const autonomyPolicy =
    params.principal.autonomyPolicy ?? DEFAULT_AGENT_AUTONOMY_POLICY;
  for (const tool of discovered) {
    if (tool.requiresReconfirmation === true) continue;
    const isRead = tool.riskTier === "read";
    if (isRead) {
      if (!canReadExternal) continue;
    } else {
      if (!canWriteExternal) continue;
      if (!params.isPersonalAi) {
        const decision = resolveExternalToolAutonomyDecision(
          autonomyPolicy,
          { name: EXTERNAL_TOOL_INVOKE_ACTION, riskTier: tool.riskTier },
          tool.canonicalName,
          tool,
        );
        if (decision === "deny") continue;
      }
    }
    if (
      usedNames.has(tool.mcpName) ||
      params.toolToAction.has(tool.mcpName) ||
      params.toolToAction.has(tool.canonicalName)
    ) {
      continue;
    }
    usedNames.add(tool.mcpName);
    descriptors.push(tool);
  }
  return descriptors;
}

/**
 * Computes the deterministic catalog version hash for a principal's permitted
 * native and external MCP tools. Matches `_meta["owneverything/catalogVersion"]`.
 */
export async function resolveMcpCatalogVersion(
  platform: ReadOnlyPlatform,
  principal: Principal,
  options: Pick<ServerOptions, "enabledApps" | "externalTools" | "db"> = {},
): Promise<string> {
  const { isPersonalAi, toolToAction, scopedActions } =
    resolveScopedActionsForPrincipal(platform, principal, options.enabledApps);
  const externalTools =
    options.externalTools ?? platform.ports?.get(ExternalToolPort);
  const externalDb = options.db ?? platform.db;
  const descriptors = await discoverPermittedExternalDescriptors({
    externalTools,
    externalDb,
    principal,
    isPersonalAi,
    toolToAction,
  });
  return computeCatalogVersion(scopedActions, descriptors);
}

/**
 * Builds an MCP server for one fixed agent principal (ADRs 0016 and 0039).
 * Read actions and mutations marked `agentInvocable` become tools; each call
 * goes through the ordinary `ActionRuntime`, which checks the permission,
 * validates the input, runs read actions in a read-only transaction and
 * records a receipt for mutations. The stdio and HTTP transports both serve
 * this server, so they expose identical tools.
 */
export function createAgentMcpServer(
  platform: ReadOnlyPlatform,
  principal: Principal,
  options: ServerOptions = {},
): McpServer {
  const { isPersonalAi, toolToAction, callableAll, scopedActions } =
    resolveScopedActionsForPrincipal(platform, principal, options.enabledApps);
  const personalAi =
    principal.actor.kind === "user" ? principal.actor.personalAi : undefined;
  const actorAgentId = principal.actor.kind === "agent" ? principal.actor.id : null;
  const runId =
    principal.actor.kind === "agent" ? (principal.actor.runId ?? null) : null;
  const audit =
    options.audit ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const identityAuditFields: Record<string, unknown> = isPersonalAi
    ? {
        channel: "personal_ai",
        userId: principal.actor.id,
        tokenId: personalAi!.tokenId,
        authMethod: personalAi!.authMethod,
      }
    : {
        agentId: actorAgentId,
        runId,
      };
  const record = (fields: Record<string, unknown>) =>
    audit(
      JSON.stringify({
        time: new Date().toISOString(),
        organizationId: principal.organizationId,
        ...identityAuditFields,
        ...options.auditFields,
        ...fields,
      }),
    );

  const actionByCanonicalName = new Map(
    callableAll.map((action) => [action.name, action]),
  );
  const includeActionMeta = options.includeActionMeta === true;
  const tools = mapToMcpTools(scopedActions, includeActionMeta);
  const toolsByCanonicalName = new Map<string, Tool>(
    scopedActions.map((action, index) => [action.name, tools[index]!]),
  );
  const mutations = new Set(
    callableAll
      .filter((action) => action.mutation)
      .map((action) => action.name),
  );
  const isHybrid = resolveHybridMode(
    options.toolDisclosure,
    isPersonalAi,
    tools.length,
  );
  const configuredDirect = new Set(
    options.directActions ?? HYBRID_DIRECT_ACTIONS,
  );
  const directActionNames = new Set(
    scopedActions
      .filter(
        (action) =>
          action.agent.alwaysLoad || configuredDirect.has(action.name),
      )
      .map((action) => action.name),
  );
  const directNativeTools = isHybrid
    ? scopedActions
        .filter((action) => directActionNames.has(action.name))
        .map((action) => toolsByCanonicalName.get(action.name)!)
    : tools;
  const nativeCatalogEntries = isHybrid
    ? buildNativeCatalogEntries(
        scopedActions,
        toolsByCanonicalName,
        directActionNames,
      )
    : [];
  const allNativeApps = [
    ...new Set(scopedActions.map((action) => action.name.split(".")[0]!)),
  ].sort();
  const instructions = serverInstructions(
    directNativeTools,
    isPersonalAi,
    isHybrid
      ? {
          hybrid: true,
          allApps: allNativeApps,
          totalActions: scopedActions.length,
        }
      : {},
  );
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions },
  );

  const externalTools =
    options.externalTools ?? platform.ports?.get(ExternalToolPort);
  const externalDb = options.db ?? platform.db;

  async function listPermittedExternalTools(): Promise<{
    descriptors: ExternalToolDescriptor[];
    tools: Tool[];
    byMcpName: Map<string, Tool>;
  }> {
    const descriptors = await discoverPermittedExternalDescriptors({
      externalTools,
      externalDb,
      principal,
      isPersonalAi,
      toolToAction,
    });
    const extTools: Tool[] = [];
    const byMcpName = new Map<string, Tool>();
    for (const tool of descriptors) {
      const mcpTool = toExternalMcpTool(tool, includeActionMeta);
      extTools.push(mcpTool);
      byMcpName.set(tool.mcpName, mcpTool);
    }
    return { descriptors, tools: extTools, byMcpName };
  }

  async function buildFullHybridCatalog() {
    const ext = await listPermittedExternalTools();
    const extEntries = buildExternalCatalogEntries(
      ext.descriptors,
      ext.byMcpName,
    );
    return [...nativeCatalogEntries, ...extEntries];
  }

  function receiptKeyFor(retryKey: string): string {
    return isPersonalAi
      ? personalReceiptKey(
          principal.actor.id,
          personalAi!.tokenId,
          retryKey,
        )
      : agentReceiptKey(
          actorAgentId!,
          retryKey,
          options.scopeReceiptsToRun ? (runId ?? undefined) : undefined,
        );
  }

  async function executeNativeRead(
    actionName: string,
    rawInput: Record<string, unknown>,
  ): Promise<unknown> {
    // A read is presented for a model (ADR 0076): the action's AI
    // defaults fill what the caller left out, and a concise result
    // replaces the action's output unless the caller asks for more.
    const presentation = platform.actions.get(actionName).agent;
    const { [DETAIL_ARGUMENT]: asked, ...given } = rawInput;
    const presents = Boolean(presentation?.present);
    if (
      presents &&
      asked !== undefined &&
      asked !== "concise" &&
      asked !== "detailed"
    )
      throw new ActionError(
        "INVALID_INPUT",
        'detail: expected "concise" or "detailed"',
      );
    const input = {
      ...(presentation?.defaults as Record<string, unknown> | undefined),
      ...(presents ? given : rawInput),
    };
    const raw = await platform.runtime.execute(actionName, input, principal);
    return presentation?.present
      ? presentation.present(raw, {
          detail: asked === "detailed" ? "detailed" : "concise",
          input,
        })
      : raw;
  }

  async function executeNativeMutation(
    actionName: string,
    input: unknown,
    retryKey: string,
  ): Promise<unknown> {
    return platform.runtime.execute(
      actionName,
      input,
      principal,
      receiptKeyFor(retryKey),
    );
  }

  function unknownToolError(toolName: string): ProtocolError {
    return new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      isPersonalAi
        ? `Unknown or unavailable tool: ${toolName}. Security-administration actions remain browser- or CLI-only.`
        : `Unknown or unavailable tool: ${toolName}. This server exposes read actions and agent-invocable mutations only.`,
    );
  }

  async function findExternalTool(
    name: string,
  ): Promise<ExternalToolDescriptor | undefined> {
    if (!externalTools) return undefined;
    const discovered = await externalTools.listEnabledTools(
      externalDb,
      principal.organizationId,
    );
    return discovered.find(
      (tool) =>
        (tool.mcpName === name || tool.canonicalName === name) &&
        !toolToAction.has(tool.mcpName) &&
        !toolToAction.has(tool.canonicalName),
    );
  }

  async function executeExternalRead(
    externalTool: ExternalToolDescriptor,
    rawArgs: unknown,
  ): Promise<
    { ok: true; result: unknown } | { ok: false; error: string }
  > {
    if (!principal.permissions.includes(CONNECTION_READ)) {
      throw new ActionError(
        "FORBIDDEN",
        "Permission connection:read is required to invoke external read tools",
      );
    }
    if (externalTool.requiresReconfirmation === true) {
      throw new ActionError(
        "CONFLICT",
        `External MCP tool "${externalTool.appSlug}.${externalTool.toolName}" definition changed upstream; a workspace owner must re-confirm it before invocation`,
      );
    }
    if (
      typeof rawArgs !== "object" ||
      rawArgs === null ||
      Array.isArray(rawArgs)
    ) {
      throw new ActionError(
        "INVALID_INPUT",
        "External tool arguments must be a JSON object",
      );
    }
    const execResult = await externalTools!.executeReadTool(
      externalDb,
      principal.organizationId,
      {
        appSlug: externalTool.appSlug,
        toolName: externalTool.toolName,
        input: rawArgs as Record<string, unknown>,
        actor: principal.actor,
      },
    );
    if (!execResult.ok) {
      return { ok: false, error: execResult.error };
    }
    return { ok: true, result: execResult.result };
  }

  async function executeExternalWrite(
    externalTool: ExternalToolDescriptor,
    input: unknown,
    retryKey: string,
  ): Promise<unknown> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw new ActionError(
        "INVALID_INPUT",
        "External tool input must be a JSON object",
      );
    }
    return platform.runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      {
        appSlug: externalTool.appSlug,
        toolName: externalTool.toolName,
        input: input as Record<string, unknown>,
      },
      principal,
      receiptKeyFor(retryKey),
    );
  }

  // Tools are served from the action contract through the SDK's low-level
  // request handlers rather than `registerTool`, which converts each schema
  // itself and validates (and applies defaults to) arguments before the
  // handler runs. Here the published 2020-12 schema is the tool schema, the
  // runtime is the only validator, and every call, including a rejected one,
  // reaches the audit log.
  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler("tools/list", async () => {
    if (isHybrid) {
      const ext = await listPermittedExternalTools();
      const extEntries = buildExternalCatalogEntries(
        ext.descriptors,
        ext.byMcpName,
      );
      const catalog = [...nativeCatalogEntries, ...extEntries];
      const hasSafeWrites = catalog.some(
        (entry) => entry.callVia === HYBRID_META_TOOL_NAMES.run,
      );
      const hasDestructiveWrites = catalog.some(
        (entry) => entry.callVia === HYBRID_META_TOOL_NAMES.runDestructive,
      );
      const availableApps = [...new Set(catalog.map((e) => e.app))].sort();
      const metaTools = buildHybridMetaTools({
        hasSafeWrites,
        hasDestructiveWrites,
        availableApps,
      });
      return {
        tools: [...metaTools, ...directNativeTools],
        ...(includeActionMeta
          ? {
              _meta: {
                "owneverything/catalogVersion": computeCatalogVersion(
                  scopedActions,
                  ext.descriptors,
                ),
              },
            }
          : {}),
      };
    }
    if (!externalTools) {
      return {
        tools,
        ...(includeActionMeta
          ? {
              _meta: {
                "owneverything/catalogVersion": computeCatalogVersion(
                  scopedActions,
                  [],
                ),
              },
            }
          : {}),
      };
    }
    const ext = await listPermittedExternalTools();
    return {
      tools: [...tools, ...ext.tools],
      ...(includeActionMeta
        ? {
            _meta: {
              "owneverything/catalogVersion": computeCatalogVersion(
                scopedActions,
                ext.descriptors,
              ),
            },
          }
        : {}),
    };
  });
  server.server.setRequestHandler(
    "tools/call",
    async (request): Promise<CallToolResult> => {
      const started = performance.now();
      const name = request.params.name;
      const args = request.params.arguments ?? {};
      const inputBytes = Buffer.byteLength(JSON.stringify(args));
      let outcome = "ok";
      let auditedTool = name;
      let via: string | undefined;
      try {
        let result: unknown;
        if (isHybrid && name === HYBRID_META_TOOL_NAMES.search) {
          auditedTool = "actions.search";
          result = searchHybridCatalog(await buildFullHybridCatalog(), args);
        } else if (isHybrid && name === HYBRID_META_TOOL_NAMES.describe) {
          auditedTool = "actions.describe";
          result = describeHybridCatalog(await buildFullHybridCatalog(), args);
        } else if (isHybrid && name === HYBRID_META_TOOL_NAMES.read) {
          via = name;
          const call = HybridReadArguments.parse(args);
          const actionName = toolToAction.get(call.action);
          if (actionName) {
            auditedTool = actionName;
            if (mutations.has(actionName)) {
              const target = actionByCanonicalName.get(actionName)!;
              const runner = callViaForTool(toMcpTool(target));
              throw new ActionError(
                "INVALID_INPUT",
                `${call.action} changes state; call ${runner} instead of ${HYBRID_META_TOOL_NAMES.read}`,
              );
            }
            result = await executeNativeRead(actionName, call.input ?? {});
          } else {
            const externalTool = await findExternalTool(call.action);
            if (!externalTool) {
              outcome = "UNKNOWN_TOOL";
              throw unknownToolError(call.action);
            }
            auditedTool = externalTool.canonicalName;
            if (externalTool.riskTier !== "read") {
              throw new ActionError(
                "INVALID_INPUT",
                `${call.action} is an external write tool; call ${HYBRID_META_TOOL_NAMES.runDestructive} instead of ${HYBRID_META_TOOL_NAMES.read}`,
              );
            }
            const execResult = await executeExternalRead(
              externalTool,
              call.input ?? {},
            );
            if (!execResult.ok) {
              outcome = "EXTERNAL_TOOL_ERROR";
              return server.server.projectCallToolResult(
                {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `EXTERNAL_TOOL_ERROR: ${execResult.error}`,
                    },
                  ],
                },
                undefined,
              );
            }
            result = execResult.result;
          }
        } else if (
          isHybrid &&
          (name === HYBRID_META_TOOL_NAMES.run ||
            name === HYBRID_META_TOOL_NAMES.runDestructive)
        ) {
          via = name;
          const allowDestructive =
            name === HYBRID_META_TOOL_NAMES.runDestructive;
          const call = HybridRunArguments.parse(args);
          const actionName = toolToAction.get(call.action);
          if (actionName) {
            auditedTool = actionName;
            if (!mutations.has(actionName)) {
              throw new ActionError(
                "INVALID_INPUT",
                `${call.action} is read-only; call ${HYBRID_META_TOOL_NAMES.read} instead of ${name}`,
              );
            }
            if (!allowDestructive) {
              const target = actionByCanonicalName.get(actionName)!;
              const runner = callViaForTool(toMcpTool(target));
              if (runner === HYBRID_META_TOOL_NAMES.runDestructive) {
                throw new ActionError(
                  "INVALID_INPUT",
                  `${call.action} is destructive or has external effects; call ${HYBRID_META_TOOL_NAMES.runDestructive} instead of ${HYBRID_META_TOOL_NAMES.run}`,
                );
              }
            }
            result = await executeNativeMutation(
              actionName,
              call.input,
              call.retryKey,
            );
            if (PendingApprovalOutcome.safeParse(result).success) {
              outcome = "pending_approval";
            }
          } else {
            const externalTool = await findExternalTool(call.action);
            if (!externalTool) {
              outcome = "UNKNOWN_TOOL";
              throw unknownToolError(call.action);
            }
            auditedTool = externalTool.canonicalName;
            if (externalTool.riskTier === "read") {
              throw new ActionError(
                "INVALID_INPUT",
                `${call.action} is read-only; call ${HYBRID_META_TOOL_NAMES.read} instead of ${name}`,
              );
            }
            if (!allowDestructive) {
              throw new ActionError(
                "INVALID_INPUT",
                `${call.action} is an external write tool; call ${HYBRID_META_TOOL_NAMES.runDestructive} instead of ${HYBRID_META_TOOL_NAMES.run}`,
              );
            }
            result = await executeExternalWrite(
              externalTool,
              call.input,
              call.retryKey,
            );
            if (PendingApprovalOutcome.safeParse(result).success) {
              outcome = "pending_approval";
            }
          }
        } else {
          const actionName = toolToAction.get(name);
          if (actionName) {
            auditedTool = actionName;
            if (mutations.has(actionName)) {
              const call = MutationArguments.parse(args);
              result = await executeNativeMutation(
                actionName,
                call.input,
                call.retryKey,
              );
            } else {
              result = await executeNativeRead(actionName, args);
            }
            if (PendingApprovalOutcome.safeParse(result).success) {
              outcome = "pending_approval";
            }
          } else {
            const externalTool = await findExternalTool(name);
            if (!externalTool) {
              outcome = "UNKNOWN_TOOL";
              throw unknownToolError(name);
            }
            auditedTool = externalTool.canonicalName;
            if (externalTool.riskTier === "read") {
              const execResult = await executeExternalRead(externalTool, args);
              if (!execResult.ok) {
                outcome = "EXTERNAL_TOOL_ERROR";
                return server.server.projectCallToolResult(
                  {
                    isError: true,
                    content: [
                      {
                        type: "text",
                        text: `EXTERNAL_TOOL_ERROR: ${execResult.error}`,
                      },
                    ],
                  },
                  undefined,
                );
              }
              result = execResult.result;
            } else {
              const call = MutationArguments.parse(args);
              result = await executeExternalWrite(
                externalTool,
                call.input,
                call.retryKey,
              );
              if (PendingApprovalOutcome.safeParse(result).success) {
                outcome = "pending_approval";
              }
            }
          }
        }
        const structuredContent =
          result !== null && typeof result === "object" && !Array.isArray(result)
            ? (result as Record<string, unknown>)
            : undefined;
        // Low-level handlers project results for the negotiated protocol revision.
        return server.server.projectCallToolResult(
          {
            content: [{ type: "text", text: JSON.stringify(result) }],
            ...(structuredContent ? { structuredContent } : {}),
          },
          undefined,
        );
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        const failure = errorResult(error);
        outcome = failure.outcome;
        return server.server.projectCallToolResult(failure.result, undefined);
      } finally {
        record({
          event: "mcp.tool.call",
          tool: auditedTool,
          ...(via ? { via } : {}),
          inputBytes,
          outcome,
          durationMs: Math.round(performance.now() - started),
        });
      }
    },
  );

  // Prompts are for a member's own client, which lists them as commands. An
  // Autonomous Agent has nobody to choose one.
  if (isPersonalAi) {
    const offered = agentPromptsFor(
      platform.prompts?.list() ?? [],
      principal.permissions,
      options.enabledApps,
    );
    server.server.registerCapabilities({ prompts: {} });
    server.server.setRequestHandler("prompts/list", async () => ({
      prompts: offered.map((prompt) => ({
        name: toMcpToolName(prompt.name),
        title: prompt.title,
        description: prompt.description,
        arguments: [
          {
            name: PROMPT_REQUEST,
            description: "What you want, in your own words.",
            required: false,
          },
        ],
      })),
    }));
    server.server.setRequestHandler("prompts/get", async (request) => {
      const name = request.params.name;
      const prompt = offered.find(
        (p) => p.name === name || toMcpToolName(p.name) === name,
      );
      record({
        event: "mcp.prompt.get",
        prompt: prompt?.name ?? name,
        outcome: prompt ? "ok" : "UNKNOWN_PROMPT",
      });
      if (!prompt)
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Unknown prompt: ${name}`,
        );
      return {
        description: prompt.description,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: prompt.render(request.params.arguments?.[PROMPT_REQUEST] ?? ""),
            },
          },
        ],
      };
    });
  }

  server.registerResource(
    "actions",
    ACTIONS_RESOURCE_URI,
    {
      title: "Action contract",
      description: isPersonalAi
        ? "Registered actions callable through this Personal AI Connection with your live role and enabled apps."
        : "Every registered action with its permission, mutation and agentInvocable flags and JSON Schemas. Mutations without agentInvocable are listed for reference only.",
      mimeType: "application/json",
    },
    async (uri) => {
      record({ event: "mcp.resource.read", resource: uri.href, outcome: "ok" });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({
              actions: isPersonalAi
                ? personalAiCallableActionsForPrincipal(
                    platform.actions,
                    principal,
                    options.enabledApps,
                  )
                : agentCallableActionsForPrincipal(
                    platform.actions,
                    principal,
                    options.enabledApps,
                  ),
            }),
          },
        ],
      };
    },
  );
  return server;
}

/** Alias covering both agent principals and Personal AI Connections (ADR 0062). */
export const createMcpServer = createAgentMcpServer;

/** The ADR 0016 name. It now also serves agent-invocable mutations. */
export const createReadOnlyMcpServer = createAgentMcpServer;
