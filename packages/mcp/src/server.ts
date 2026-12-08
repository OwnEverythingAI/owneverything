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
  personalAiCallableActions,
  personalAiCallableActionsForPrincipal,
  resolveExternalToolAutonomyDecision,
  type ActionRegistry,
  type ActionRuntime,
  type PortRegistry,
  type Principal,
} from "@owneverything/core";

export const SERVER_NAME = "owneverything";
export const SERVER_VERSION = "0.5.0";
/** The full action contract, including mutations this server cannot call. */
export const ACTIONS_RESOURCE_URI = "owneverything://actions";

/** What the server needs from a composed platform; `createPlatform` returns a superset. */
export interface ReadOnlyPlatform {
  actions: ActionRegistry;
  runtime: ActionRuntime;
  db?: unknown;
  ports?: PortRegistry;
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

function toMcpTool(
  action: ReturnType<ActionRegistry["describe"]>[number],
): Tool {
  const toolName = toMcpToolName(action.name);
  const schema = objectSchema(action.name, action.inputSchema);
  const annotations = annotationsForAction(action);
  if (!action.mutation)
    return {
      name: toolName,
      description: action.description,
      inputSchema: schema,
      annotations,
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
  };
}

function toExternalMcpTool(tool: ExternalToolDescriptor): Tool {
  const schema = objectSchema(tool.canonicalName, tool.inputSchema);
  if (tool.riskTier === "read") {
    return {
      name: tool.mcpName,
      description: tool.description,
      inputSchema: schema,
      annotations: externalReadAnnotations,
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
  };
}

function mapToMcpTools(
  actions: readonly ReturnType<ActionRegistry["describe"]>[number][],
): Tool[] {
  buildToolNameMap(actions);
  return actions.map(toMcpTool);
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

function errorResult(error: unknown): {
  outcome: string;
  result: CallToolResult;
} {
  // Mirrors the browser transport: action errors are safe to show, anything else is sanitized.
  const [code, message] =
    error instanceof ActionError
      ? [error.code, error.message]
      : error instanceof z.ZodError
        ? ["INVALID_INPUT", "Check the submitted fields"]
        : ["ERROR", "Unable to complete the action"];
  return {
    outcome: code,
    result: {
      isError: true,
      content: [{ type: "text", text: `${code}: ${message}` }],
    },
  };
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
  const personalAi =
    principal.actor.kind === "user" ? principal.actor.personalAi : undefined;
  const isPersonalAi = principal.actor.kind === "user" && Boolean(personalAi);
  const isAgent = principal.actor.kind === "agent";
  if (!isAgent && !isPersonalAi)
    throw new Error(
      "The MCP server serves an agent principal or Personal AI Connection only",
    );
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

  const callableAll = isPersonalAi
    ? personalAiCallableActions(platform.actions)
    : agentActions(platform.actions);
  const toolToAction = buildToolNameMap(callableAll);
  const tools = isPersonalAi
    ? personalAiToolsForPrincipal(
        platform.actions,
        principal,
        options.enabledApps,
      )
    : agentToolsForPrincipal(
        platform.actions,
        principal,
        options.enabledApps,
      );
  const mutations = new Set(
    callableAll
      .filter((action) => action.mutation)
      .map((action) => action.name),
  );
  const instructions = isPersonalAi
    ? "OwnEverything actions for one workspace through your Personal AI Connection. Tools run with your live workspace role and private resource access. " +
      "MCP tool names replace '.' with '_' (for example, memory_entry_search calls memory.entry.search). " +
      "Mutations take { retryKey, input }; repeat retryKey to replay safely. Approval resolution requires expectedVersion. Security-administration actions remain browser- or CLI-only. " +
      `Read ${ACTIONS_RESOURCE_URI} for the canonical action contract.`
    : "OwnEverything actions for one workspace. Every tool runs with the fixed permissions granted to this agent. " +
      "MCP tool names replace '.' with '_' (for example, memory_entry_search calls memory.entry.search). " +
      "Read actions are always available; mutations appear only when an action is marked agent-invocable and take { retryKey, input }. " +
      `Read ${ACTIONS_RESOURCE_URI} for the full canonical action contract, including mutations this server does not expose.`;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions },
  );

  const externalTools =
    options.externalTools ?? platform.ports?.get(ExternalToolPort);
  const externalDb = options.db ?? platform.db;

  // Tools are served from the action contract through the SDK's low-level
  // request handlers rather than `registerTool`, which converts each schema
  // itself and validates (and applies defaults to) arguments before the
  // handler runs. Here the published 2020-12 schema is the tool schema, the
  // runtime is the only validator, and every call, including a rejected one,
  // reaches the audit log.
  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler("tools/list", async () => {
    if (!externalTools) return { tools };
    const discovered = await externalTools.listEnabledTools(
      externalDb,
      principal.organizationId,
    );
    const listed: Tool[] = [...tools];
    const usedNames = new Set(listed.map((tool) => tool.name));
    const canReadExternal = principal.permissions.includes(CONNECTION_READ);
    const canWriteExternal =
      principal.permissions.includes(CONNECTION_MANAGE) &&
      (!principal.allowedActions ||
        principal.allowedActions.includes(EXTERNAL_TOOL_INVOKE_ACTION));
    const autonomyPolicy =
      principal.autonomyPolicy ?? DEFAULT_AGENT_AUTONOMY_POLICY;
    for (const tool of discovered) {
      if (tool.requiresReconfirmation === true) continue;
      const isRead = tool.riskTier === "read";
      if (isRead) {
        if (!canReadExternal) continue;
      } else {
        if (!canWriteExternal) continue;
        if (!isPersonalAi) {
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
        toolToAction.has(tool.mcpName) ||
        toolToAction.has(tool.canonicalName)
      ) {
        continue;
      }
      usedNames.add(tool.mcpName);
      listed.push(toExternalMcpTool(tool));
    }
    return { tools: listed };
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
      try {
        const actionName = toolToAction.get(name);
        let result: unknown;
        if (actionName) {
          auditedTool = actionName;
          if (mutations.has(actionName)) {
            const call = MutationArguments.parse(args);
            const idempotencyKey = isPersonalAi
              ? personalReceiptKey(
                  principal.actor.id,
                  personalAi!.tokenId,
                  call.retryKey,
                )
              : agentReceiptKey(
                  actorAgentId!,
                  call.retryKey,
                  options.scopeReceiptsToRun ? (runId ?? undefined) : undefined,
                );
            result = await platform.runtime.execute(
              actionName,
              call.input,
              principal,
              idempotencyKey,
            );
          } else {
            result = await platform.runtime.execute(actionName, args, principal);
          }
          if (PendingApprovalOutcome.safeParse(result).success) {
            outcome = "pending_approval";
          }
        } else if (externalTools) {
          const discovered = await externalTools.listEnabledTools(
            externalDb,
            principal.organizationId,
          );
          const externalTool = discovered.find(
            (tool) =>
              (tool.mcpName === name || tool.canonicalName === name) &&
              !toolToAction.has(tool.mcpName) &&
              !toolToAction.has(tool.canonicalName),
          );
          if (!externalTool) {
            outcome = "UNKNOWN_TOOL";
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              isPersonalAi
                ? `Unknown or unavailable tool: ${name}. Security-administration actions remain browser- or CLI-only.`
                : `Unknown or unavailable tool: ${name}. This server exposes read actions and agent-invocable mutations only.`,
            );
          }
          auditedTool = externalTool.canonicalName;
          if (externalTool.riskTier === "read") {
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
              typeof args !== "object" ||
              args === null ||
              Array.isArray(args)
            ) {
              throw new ActionError(
                "INVALID_INPUT",
                "External tool arguments must be a JSON object",
              );
            }
            const execResult = await externalTools.executeReadTool(
              externalDb,
              principal.organizationId,
              {
                appSlug: externalTool.appSlug,
                toolName: externalTool.toolName,
                input: args as Record<string, unknown>,
                actor: principal.actor,
              },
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
          } else {
            const call = MutationArguments.parse(args);
            if (
              typeof call.input !== "object" ||
              call.input === null ||
              Array.isArray(call.input)
            ) {
              throw new ActionError(
                "INVALID_INPUT",
                "External tool input must be a JSON object",
              );
            }
            const idempotencyKey = isPersonalAi
              ? personalReceiptKey(
                  principal.actor.id,
                  personalAi!.tokenId,
                  call.retryKey,
                )
              : agentReceiptKey(
                  actorAgentId!,
                  call.retryKey,
                  options.scopeReceiptsToRun ? (runId ?? undefined) : undefined,
                );
            result = await platform.runtime.execute(
              EXTERNAL_TOOL_INVOKE_ACTION,
              {
                appSlug: externalTool.appSlug,
                toolName: externalTool.toolName,
                input: call.input as Record<string, unknown>,
              },
              principal,
              idempotencyKey,
            );
            if (PendingApprovalOutcome.safeParse(result).success) {
              outcome = "pending_approval";
            }
          }
        } else {
          outcome = "UNKNOWN_TOOL";
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            isPersonalAi
              ? `Unknown or unavailable tool: ${name}. Security-administration actions remain browser- or CLI-only.`
              : `Unknown or unavailable tool: ${name}. This server exposes read actions and agent-invocable mutations only.`,
          );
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
          inputBytes,
          outcome,
          durationMs: Math.round(performance.now() - started),
        });
      }
    },
  );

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
