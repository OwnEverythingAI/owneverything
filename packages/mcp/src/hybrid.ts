import type { Tool } from "@modelcontextprotocol/server";
import type { ExternalToolDescriptor } from "@owneverything/contracts";
import type { ActionRegistry } from "@owneverything/core";
import { z } from "zod";

/**
 * Controls how `tools/list` presents a principal's permitted actions (ADR 0077).
 *
 * - `"auto"` (default): Personal AI Connections switch to `"hybrid"` once a
 *   principal has more than `HYBRID_TOOL_THRESHOLD` callable tools; narrower
 *   surfaces (small installations, test fixtures, and scoped Autonomous Agents)
 *   list every permitted tool directly.
 * - `"hybrid"`: Always list everyday direct tools plus progressive-discovery
 *   meta-tools (`actions_search`, `actions_describe`, `actions_read`,
 *   `actions_run`, `actions_run_destructive`).
 * - `"all"`: Always list every permitted tool directly.
 */
export type ToolDisclosureMode = "auto" | "hybrid" | "all";

/**
 * Default Personal AI tool count above which `"auto"` switches to Hybrid mode.
 * Real OwnEverything workspaces exceed this even with only starter apps enabled.
 */
export const HYBRID_TOOL_THRESHOLD = 30;

/** Names of the server-provided progressive-discovery meta-tools (ADR 0077). */
export const HYBRID_META_TOOL_NAMES = {
  search: "actions_search",
  describe: "actions_describe",
  read: "actions_read",
  run: "actions_run",
  runDestructive: "actions_run_destructive",
} as const;

export const HYBRID_META_TOOL_SET: ReadonlySet<string> = new Set(
  Object.values(HYBRID_META_TOOL_NAMES),
);

/**
 * Everyday workspace actions kept directly in `tools/list` during Hybrid mode
 * whenever the caller's role and enabled apps permit them (ADR 0077).
 * Actions marked `agent.alwaysLoad` are also kept direct automatically.
 */
export const HYBRID_DIRECT_ACTIONS: readonly string[] = [
  // Workspace & Memory
  "workspace.member.list",
  "memory.entry.search",
  "memory.entry.create",
  // Projects
  "projects.project.list",
  "projects.task.search",
  "projects.task.get",
  "projects.task.create",
  "projects.task.update",
  // CRM
  "crm.company.search",
  "crm.deal.search",
  "crm.deal.get",
  "crm.deal.update",
  // Support
  "support.ticket.search",
  "support.ticket.update",
  // Documents
  "documents.document.search",
  "documents.document.get",
];

export type HybridCallVia =
  | typeof HYBRID_META_TOOL_NAMES.read
  | typeof HYBRID_META_TOOL_NAMES.run
  | typeof HYBRID_META_TOOL_NAMES.runDestructive;

export interface HybridCatalogEntry {
  toolName: string;
  canonicalName: string;
  app: string;
  appAliases: readonly string[];
  kind: "read" | "write";
  destructive: boolean;
  external: boolean;
  callVia: HybridCallVia;
  description: string;
  /** Unwrapped action input schema (no outer `{ retryKey, input }` wrapper). */
  actionInputSchema: Record<string, unknown>;
  outputSchema?: Tool["outputSchema"];
  direct: boolean;
}

const ALWAYS_LOAD_META = { "anthropic/alwaysLoad": true } as const;

const META_READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const META_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const META_DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const HybridSearchArguments = z.strictObject({
  query: z.string().max(200).optional(),
  app: z.string().max(80).optional(),
  kind: z.enum(["all", "read", "write"]).optional(),
  limit: z.number().int().min(1).max(40).optional(),
});

export const HybridDescribeArguments = z.strictObject({
  actions: z.array(z.string().min(1).max(160)).min(1).max(10),
});

export const HybridReadArguments = z.strictObject({
  action: z.string().min(1).max(160),
  input: z.record(z.string(), z.unknown()).optional(),
});

export const HybridRunArguments = z.strictObject({
  action: z.string().min(1).max(160),
  retryKey: z.string().min(1).max(128),
  input: z.record(z.string(), z.unknown()),
});

/** First sentence of a description, kept concise for search rows. */
const firstSentence = (text: string) =>
  /^.*?[.!?](?=\s|$)/.exec(text.trim())?.[0] ?? text.trim();

export function resolveHybridMode(
  mode: ToolDisclosureMode | undefined,
  isPersonalAi: boolean,
  totalCallableTools: number,
): boolean {
  const effective = mode ?? "auto";
  if (effective === "hybrid") return true;
  if (effective === "all") return false;
  return isPersonalAi && totalCallableTools > HYBRID_TOOL_THRESHOLD;
}

export function isDestructiveOrExternalWrite(tool: Tool): boolean {
  if (tool.annotations?.readOnlyHint === true) return false;
  return (
    tool.annotations?.destructiveHint === true ||
    tool.annotations?.openWorldHint === true
  );
}

export function callViaForTool(tool: Tool): HybridCallVia {
  if (tool.annotations?.readOnlyHint === true) {
    return HYBRID_META_TOOL_NAMES.read;
  }
  return isDestructiveOrExternalWrite(tool)
    ? HYBRID_META_TOOL_NAMES.runDestructive
    : HYBRID_META_TOOL_NAMES.run;
}

function unwrapActionInputSchema(
  tool: Tool,
  isMutation: boolean,
): Record<string, unknown> {
  if (!isMutation) return tool.inputSchema as Record<string, unknown>;
  const props = tool.inputSchema.properties as
    | Record<string, unknown>
    | undefined;
  const inner = props?.["input"];
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    return inner as Record<string, unknown>;
  }
  return tool.inputSchema as Record<string, unknown>;
}

export function buildNativeCatalogEntries(
  actions: readonly ReturnType<ActionRegistry["describe"]>[number][],
  toolsByCanonicalName: ReadonlyMap<string, Tool>,
  directActionNames: ReadonlySet<string>,
): HybridCatalogEntry[] {
  const entries: HybridCatalogEntry[] = [];
  for (const action of actions) {
    const tool = toolsByCanonicalName.get(action.name);
    if (!tool) continue;
    const app = action.name.split(".")[0] ?? action.plugin;
    const callVia = callViaForTool(tool);
    entries.push({
      toolName: tool.name,
      canonicalName: action.name,
      app,
      appAliases: [app, action.plugin],
      kind: action.mutation ? "write" : "read",
      destructive: callVia === HYBRID_META_TOOL_NAMES.runDestructive,
      external: false,
      callVia,
      description: action.description,
      actionInputSchema: unwrapActionInputSchema(tool, action.mutation),
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      direct: directActionNames.has(action.name),
    });
  }
  return entries;
}

export function buildExternalCatalogEntries(
  descriptors: readonly ExternalToolDescriptor[],
  toolsByMcpName: ReadonlyMap<string, Tool>,
): HybridCatalogEntry[] {
  const entries: HybridCatalogEntry[] = [];
  for (const desc of descriptors) {
    const tool = toolsByMcpName.get(desc.mcpName);
    if (!tool) continue;
    const isMutation = desc.riskTier !== "read";
    const callVia = isMutation
      ? HYBRID_META_TOOL_NAMES.runDestructive
      : HYBRID_META_TOOL_NAMES.read;
    entries.push({
      toolName: desc.mcpName,
      canonicalName: desc.canonicalName,
      app: `ext:${desc.appSlug}`,
      appAliases: ["ext", desc.appSlug, `ext:${desc.appSlug}`],
      kind: isMutation ? "write" : "read",
      destructive: isMutation,
      external: true,
      callVia,
      description: desc.description,
      actionInputSchema: unwrapActionInputSchema(tool, isMutation),
      direct: false,
    });
  }
  return entries;
}

export function buildHybridMetaTools(options: {
  hasSafeWrites: boolean;
  hasDestructiveWrites: boolean;
  availableApps: readonly string[];
}): Tool[] {
  const appHint = options.availableApps.length
    ? ` Available apps: ${options.availableApps.join(", ")}.`
    : "";
  const tools: Tool[] = [
    {
      name: HYBRID_META_TOOL_NAMES.search,
      description:
        "Search all workspace and integration actions permitted for you by keyword, app, or read/write kind. Returns compact summaries with which runner tool to use; call actions_describe next for input schemas." +
        appHint,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            maxLength: 200,
            description:
              "Space-separated keywords to match against action names and descriptions (e.g. 'deal pipeline', 'automation', 'calendar event'). Omit to browse an app.",
          },
          app: {
            type: "string",
            maxLength: 80,
            description:
              "Optional app prefix filter (e.g. 'crm', 'projects', 'support', 'automations', 'calendar', 'documents', 'memory', 'ext').",
          },
          kind: {
            type: "string",
            enum: ["all", "read", "write"],
            default: "all",
            description: "Filter by read-only actions, write mutations, or all.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 40,
            default: 15,
            description: "Maximum actions to return (default 15, max 40).",
          },
        },
        additionalProperties: false,
      },
      annotations: META_READ_ANNOTATIONS,
      _meta: ALWAYS_LOAD_META,
    },
    {
      name: HYBRID_META_TOOL_NAMES.describe,
      description:
        "Return the full description, lean input schema, optional output schema, and runner tool (actions_read, actions_run, or actions_run_destructive) for 1 to 10 permitted actions by name.",
      inputSchema: {
        type: "object",
        properties: {
          actions: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: { type: "string", minLength: 1, maxLength: 160 },
            description:
              "Action names (underscore or dotted, e.g. ['automations_event_list', 'crm.contact.create']).",
          },
        },
        required: ["actions"],
        additionalProperties: false,
      },
      annotations: META_READ_ANNOTATIONS,
      _meta: ALWAYS_LOAD_META,
    },
    {
      name: HYBRID_META_TOOL_NAMES.read,
      description:
        "Run any permitted read-only workspace or integration action by name. Use actions_search and actions_describe first when you do not know an action's input fields.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            minLength: 1,
            maxLength: 160,
            description:
              "Read action name (underscore or dotted, e.g. 'crm_pipeline_get' or 'crm.pipeline.get').",
          },
          input: {
            type: "object",
            default: {},
            description: "Arguments matching the action's input schema.",
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
      annotations: META_READ_ANNOTATIONS,
      _meta: ALWAYS_LOAD_META,
    },
  ];

  if (options.hasSafeWrites) {
    tools.push({
      name: HYBRID_META_TOOL_NAMES.run,
      description:
        "Run a permitted non-destructive write action by name. Pass the action's input object as `input` and a unique `retryKey`; repeat the same key to retry safely. Destructive or external-effect actions require actions_run_destructive.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            minLength: 1,
            maxLength: 160,
            description:
              "Write action name (underscore or dotted, e.g. 'crm_contact_create').",
          },
          retryKey: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description:
              "Chosen by the client. Reusing it returns the first result instead of repeating the change.",
          },
          input: {
            type: "object",
            description: "Arguments matching the action's input schema.",
          },
        },
        required: ["action", "retryKey", "input"],
        additionalProperties: false,
      },
      annotations: META_WRITE_ANNOTATIONS,
      _meta: ALWAYS_LOAD_META,
    });
  }

  if (options.hasDestructiveWrites) {
    tools.push({
      name: HYBRID_META_TOOL_NAMES.runDestructive,
      description:
        "Run a permitted destructive, administrative, or external-effect write action (such as delete, archive, approve, publish automation, or external integration writes). Pass `input` and a unique `retryKey`.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            minLength: 1,
            maxLength: 160,
            description:
              "Destructive or external-effect action name (underscore or dotted).",
          },
          retryKey: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description:
              "Chosen by the client. Reusing it returns the first result instead of repeating the change.",
          },
          input: {
            type: "object",
            description: "Arguments matching the action's input schema.",
          },
        },
        required: ["action", "retryKey", "input"],
        additionalProperties: false,
      },
      annotations: META_DESTRUCTIVE_ANNOTATIONS,
      _meta: ALWAYS_LOAD_META,
    });
  }

  return tools;
}

function requiredFieldsOf(schema: Record<string, unknown>): string[] {
  const req = schema["required"];
  return Array.isArray(req)
    ? req.filter((v): v is string => typeof v === "string")
    : [];
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function scoreEntry(
  entry: HybridCatalogEntry,
  tokens: readonly string[],
): number | null {
  if (tokens.length === 0) return 0;
  const nameLower = entry.toolName.toLowerCase();
  const canonicalLower = entry.canonicalName.toLowerCase();
  const descLower = entry.description.toLowerCase();
  const appLower = entry.appAliases.join(" ").toLowerCase();
  const haystack = `${nameLower} ${canonicalLower} ${appLower} ${descLower}`;

  for (const token of tokens) {
    if (!haystack.includes(token)) return null;
  }

  const nameTokens = new Set(tokenize(canonicalLower));
  let score = 0;
  const joined = tokens.join("_");
  if (nameLower === joined || canonicalLower === tokens.join(".")) {
    score += 100;
  }
  for (const token of tokens) {
    if (nameTokens.has(token)) {
      score += 20;
    } else if (nameLower.includes(token)) {
      score += 10;
    } else if (appLower.includes(token)) {
      score += 8;
    } else {
      score += 3;
    }
  }
  return score;
}

export function searchHybridCatalog(
  entries: readonly HybridCatalogEntry[],
  rawArgs: unknown,
): {
  total: number;
  returned: number;
  availableApps: string[];
  actions: Array<{
    name: string;
    kind: "read" | "write";
    destructive: boolean;
    callVia: HybridCallVia;
    direct: boolean;
    external?: true;
    description: string;
    requiredFields: string[];
  }>;
} {
  const parsed = HybridSearchArguments.parse(rawArgs ?? {});
  const appFilter = parsed.app?.trim().toLowerCase();
  const kindFilter = parsed.kind ?? "all";
  const limit = parsed.limit ?? 15;
  const tokens = parsed.query ? tokenize(parsed.query) : [];

  const availableApps = [...new Set(entries.map((e) => e.app))].sort();
  const scored: Array<{ entry: HybridCatalogEntry; score: number }> = [];

  for (const entry of entries) {
    if (kindFilter !== "all" && entry.kind !== kindFilter) continue;
    if (
      appFilter &&
      !entry.appAliases.some((alias) => alias.toLowerCase() === appFilter)
    ) {
      continue;
    }
    const score = scoreEntry(entry, tokens);
    if (score === null) continue;
    scored.push({ entry, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.entry.toolName.localeCompare(b.entry.toolName);
  });

  const sliced = scored.slice(0, limit);
  return {
    total: scored.length,
    returned: sliced.length,
    availableApps,
    actions: sliced.map(({ entry }) => ({
      name: entry.toolName,
      kind: entry.kind,
      destructive: entry.destructive,
      callVia: entry.callVia,
      direct: entry.direct,
      ...(entry.external ? { external: true as const } : {}),
      description: firstSentence(entry.description),
      requiredFields: requiredFieldsOf(entry.actionInputSchema),
    })),
  };
}

export function describeHybridCatalog(
  entries: readonly HybridCatalogEntry[],
  rawArgs: unknown,
): {
  actions: Array<{
    name: string;
    canonicalName: string;
    kind: "read" | "write";
    destructive: boolean;
    callVia: HybridCallVia;
    external?: true;
    description: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: Tool["outputSchema"];
  }>;
  notFound?: string[];
} {
  const parsed = HybridDescribeArguments.parse(rawArgs ?? {});
  const byName = new Map<string, HybridCatalogEntry>();
  for (const entry of entries) {
    byName.set(entry.toolName, entry);
    byName.set(entry.canonicalName, entry);
  }
  const seen = new Set<string>();
  const found: Array<{
    name: string;
    canonicalName: string;
    kind: "read" | "write";
    destructive: boolean;
    callVia: HybridCallVia;
    external?: true;
    description: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: Tool["outputSchema"];
  }> = [];
  const notFound: string[] = [];

  for (const requested of parsed.actions) {
    const entry = byName.get(requested.trim());
    if (!entry) {
      notFound.push(requested);
      continue;
    }
    if (seen.has(entry.canonicalName)) continue;
    seen.add(entry.canonicalName);
    found.push({
      name: entry.toolName,
      canonicalName: entry.canonicalName,
      kind: entry.kind,
      destructive: entry.destructive,
      callVia: entry.callVia,
      ...(entry.external ? { external: true as const } : {}),
      description: entry.description,
      inputSchema: entry.actionInputSchema,
      ...(entry.outputSchema ? { outputSchema: entry.outputSchema } : {}),
    });
  }

  return {
    actions: found,
    ...(notFound.length > 0 ? { notFound } : {}),
  };
}
