import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  ExternalToolPort,
  UI_PLUGIN_HTTP_ACTION_MAX_BODY_BYTES,
  filterPermissionsByEnabledApps,
  type ExternalToolDescriptor,
  type ExternalToolService,
} from "@owneverything/contracts";
import {
  authenticateAgentCredential,
  authenticatePersonalToken,
  authenticateRunCredential,
  listEnabledAppIds,
  type DbExecutor,
  type PortRegistry,
  type Principal,
} from "@owneverything/core";
import { agentPermissions } from "./principal.ts";
import {
  HYBRID_META_TOOL_NAMES,
  type ToolDisclosureMode,
} from "./hybrid.ts";
import {
  createAgentMcpServer,
  resolveMcpCatalogVersion,
  type ReadOnlyPlatform,
} from "./server.ts";

export const MCP_CATALOG_VERSION_HEADER = "X-OwnEverything-Catalog-Version";

/** The same bound as `/api/actions` (ADR 0039). */
export const MCP_HTTP_MAX_BODY_BYTES = 64 * 1024;
const MCP_LARGE_DOCUMENT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MCP_LARGE_DOCUMENT_TOOLS = new Set([
  "documents.document.create",
  "documents_document_create",
  "documents.document.update",
  "documents_document_update",
]);
const MCP_LARGE_UI_PLUGIN_TOOLS = new Set([
  "workspace.uiPlugin.create",
  "workspace_uiPlugin_create",
  "workspace.uiPlugin.revision.create",
  "workspace_uiPlugin_revision_create",
]);

async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  } finally {
    reader.releaseLock();
  }
}

function resolveAllowedLargeMcpBodyBytes(bytes: Uint8Array): number {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return MCP_HTTP_MAX_BODY_BYTES;
    }
    const rpc = parsed as { method?: unknown; params?: unknown };
    if (rpc.method !== "tools/call") return MCP_HTTP_MAX_BODY_BYTES;
    if (!rpc.params || typeof rpc.params !== "object" || Array.isArray(rpc.params)) {
      return MCP_HTTP_MAX_BODY_BYTES;
    }
    const params = rpc.params as { name?: unknown; arguments?: unknown };
    const name = params.name;
    if (typeof name !== "string") return MCP_HTTP_MAX_BODY_BYTES;
    let effectiveTool = name;
    if (
      (name === HYBRID_META_TOOL_NAMES.run ||
        name === HYBRID_META_TOOL_NAMES.runDestructive) &&
      params.arguments &&
      typeof params.arguments === "object" &&
      !Array.isArray(params.arguments)
    ) {
      const target = (params.arguments as { action?: unknown }).action;
      if (typeof target === "string") effectiveTool = target;
    }
    if (MCP_LARGE_DOCUMENT_TOOLS.has(effectiveTool)) {
      return MCP_LARGE_DOCUMENT_MAX_BODY_BYTES;
    }
    if (MCP_LARGE_UI_PLUGIN_TOOLS.has(effectiveTool)) {
      return UI_PLUGIN_HTTP_ACTION_MAX_BODY_BYTES;
    }
    return MCP_HTTP_MAX_BODY_BYTES;
  } catch {
    return MCP_HTTP_MAX_BODY_BYTES;
  }
}

/** What the HTTP transport needs from the host's configured workspace. */
export interface McpWorkspace {
  config: { organizationId: string; baseURL: string; secret?: string };
  platform: ReadOnlyPlatform & { db: DbExecutor; ports?: PortRegistry };
  rolePermissions?: Readonly<
    Record<"owner" | "editor" | "viewer", readonly string[]>
  >;
  principal?: (headers: Headers) => Promise<Principal>;
  externalTools?: ExternalToolService;
}

export interface HttpServerOptions {
  /** Receives one JSON audit line per call. Defaults to the web process's stdout. */
  audit?: (line: string) => void;
  /** Default tool disclosure mode (ADR 0077); can be overridden per request via `?tools=all|hybrid`. */
  toolDisclosure?: ToolDisclosureMode;
  /** Default action metadata inclusion on tool definitions; can be overridden per request via `?meta=1` or `?includeMeta=1`. */
  includeActionMeta?: boolean;
}

function parseToolDisclosureParam(url: string): ToolDisclosureMode | undefined {
  try {
    const raw = new URL(url).searchParams.get("tools");
    if (raw === "auto" || raw === "hybrid" || raw === "all") return raw;
  } catch {
    // Ignore malformed URLs; default mode applies.
  }
  return undefined;
}

function parseIncludeActionMetaParam(url: string): boolean | undefined {
  try {
    const params = new URL(url).searchParams;
    const raw = params.get("meta") ?? params.get("includeMeta");
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
  } catch {
    // Ignore malformed URLs; default mode applies.
  }
  return undefined;
}

const noStore = { "Cache-Control": "no-store" };

function refuse(status: number, error: string, headers: HeadersInit = {}) {
  return Response.json(
    { error },
    { status, headers: { ...noStore, ...headers } },
  );
}

/**
 * Serves one MCP request for a remote agent (ADR 0039) or Personal AI
 * Connection (ADR 0062).
 *
 * - An `oe_user_` secret authenticates a member's Personal AI Connection
 *   (issued self-serve or via MCP OAuth 2.1) and inherits their live role
 *   permissions for operational actions.
 * - An `oe_run_` secret is a remote plugin run credential (ADR 0044).
 * - An `oe_agent_` secret is an owner-issued autonomous agent credential (ADR 0039).
 */
export async function handleMcpHttpRequest(
  request: Request,
  workspace: McpWorkspace | null,
  options: HttpServerOptions = {},
): Promise<Response> {
  const audit =
    options.audit ?? ((line: string) => void process.stdout.write(`${line}\n`));
  if (!workspace)
    return refuse(404, "Remote MCP clients require a configured workspace");
  const origin = request.headers.get("origin");
  // Browsers always send Origin; MCP clients normally send none. Refuse other sites (DNS rebinding).
  if (origin !== null && origin !== workspace.config.baseURL)
    return refuse(403, "Untrusted request origin");
  const organizationId = workspace.config.organizationId;
  const resourceMetadataUrl = `${workspace.config.baseURL.replace(/\/+$/, "")}/.well-known/oauth-protected-resource`;
  const reject = (reason: string) => {
    audit(
      JSON.stringify({
        time: new Date().toISOString(),
        event: "mcp.auth.rejected",
        organizationId,
        transport: "http",
        reason,
      }),
    );
    return refuse(401, "A valid agent or personal MCP credential is required", {
      "WWW-Authenticate": `Bearer realm="owneverything", resource_metadata="${resourceMetadataUrl}"`,
    });
  };
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!match) return reject("missing");
  const secret = match[1]!;
  let identityLabel: { agentId?: string; userId?: string; auditFields: Record<string, unknown> };
  let principal: Principal;
  let enabledApps: string[];
  if (secret.startsWith("oe_user_")) {
    if (!workspace.rolePermissions) return reject("unconfigured");
    const personal = await authenticatePersonalToken(
      workspace.platform.db,
      organizationId,
      secret,
    );
    if (!personal) return reject("invalid");
    enabledApps = await listEnabledAppIds(
      workspace.platform.db,
      organizationId,
    );
    principal = {
      organizationId,
      actor: {
        kind: "user",
        id: personal.userId,
        personalAi: {
          tokenId: personal.tokenId,
          name: personal.name,
          authMethod: personal.authMethod,
        },
      },
      permissions: filterPermissionsByEnabledApps(
        workspace.rolePermissions[personal.role],
        enabledApps,
      ),
    };
    identityLabel = {
      userId: personal.userId,
      auditFields: {
        transport: "http",
        channel: "personal_ai",
        tokenId: personal.tokenId,
        authMethod: personal.authMethod,
      },
    };
  } else if (secret.startsWith("oe_run_")) {
    // A remote plugin run (ADR 0044): bound to one run, valid only while it is
    // leased, and limited to the actions its reviewed manifest declares.
    const run = await authenticateRunCredential(
      workspace.platform.db,
      organizationId,
      secret,
    );
    if (!run) return reject("invalid");
    identityLabel = {
      agentId: run.agentId,
      auditFields: { transport: "http", credentialScope: "run" },
    };
    enabledApps = await listEnabledAppIds(
      workspace.platform.db,
      organizationId,
    );
    if (
      (run.agentId.startsWith("external-app:") ||
        run.agentId.startsWith("remote-plugin:")) &&
      !enabledApps.includes("remote-plugins")
    ) {
      return reject("app_disabled");
    }
    principal = {
      organizationId,
      actor: { kind: "agent", id: run.agentId, runId: run.runId },
      permissions: filterPermissionsByEnabledApps(
        agentPermissions(workspace.platform.actions, run.permissions),
        enabledApps,
      ),
      allowedActions: run.actions,
      autonomyPolicy: run.autonomyPolicy,
      managedAgent: true,
    };
  } else {
    const agent = await authenticateAgentCredential(
      workspace.platform.db,
      organizationId,
      secret,
    );
    if (!agent) return reject("invalid");
    identityLabel = {
      agentId: agent.agentId,
      auditFields: { transport: "http", credentialVersion: agent.version },
    };
    enabledApps = await listEnabledAppIds(
      workspace.platform.db,
      organizationId,
    );
    if (
      (agent.agentId.startsWith("external-app:") ||
        agent.agentId.startsWith("remote-plugin:")) &&
      !enabledApps.includes("remote-plugins")
    ) {
      return reject("app_disabled");
    }
    principal = {
      organizationId,
      actor: { kind: "agent", id: agent.agentId },
      permissions: filterPermissionsByEnabledApps(
        agentPermissions(workspace.platform.actions, agent.permissions),
        enabledApps,
      ),
      autonomyPolicy: agent.autonomyPolicy,
      managedAgent: true,
    };
  }
  let effectiveRequest = request;
  let allowLarge = false;
  if (request.method === "POST") {
    const bytes = await readBoundedBytes(
      request,
      MCP_LARGE_DOCUMENT_MAX_BODY_BYTES,
    );
    if (bytes === null) {
      return refuse(413, "Request is too large");
    }
    if (bytes.byteLength > MCP_HTTP_MAX_BODY_BYTES) {
      const maxAllowed = resolveAllowedLargeMcpBodyBytes(bytes);
      if (bytes.byteLength > maxAllowed) {
        return refuse(413, "Request is too large");
      }
      allowLarge = true;
    }
    effectiveRequest = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: bytes,
    });
  }
  const toolDisclosure =
    parseToolDisclosureParam(request.url) ?? options.toolDisclosure;
  const includeActionMeta =
    parseIncludeActionMetaParam(request.url) ?? options.includeActionMeta;
  const baseExternalTools =
    workspace.externalTools ?? workspace.platform.ports?.get(ExternalToolPort);
  let cachedEnabledTools: Promise<ExternalToolDescriptor[]> | null = null;
  const requestExternalTools: ExternalToolService | undefined = baseExternalTools
    ? {
        ...baseExternalTools,
        listEnabledTools(db, orgId) {
          if (!cachedEnabledTools) {
            cachedEnabledTools = baseExternalTools.listEnabledTools(db, orgId);
          }
          return cachedEnabledTools;
        },
      }
    : undefined;
  const catalogVersion =
    request.method === "POST"
      ? await resolveMcpCatalogVersion(workspace.platform, principal, {
          enabledApps,
          db: workspace.platform.db,
          ...(requestExternalTools
            ? { externalTools: requestExternalTools }
            : {}),
        })
      : null;
  const handler = createMcpHandler(
    () =>
      createAgentMcpServer(workspace.platform, principal, {
        audit,
        auditFields: identityLabel.auditFields,
        scopeReceiptsToRun:
          principal.actor.kind === "agent" && !!principal.actor.runId,
        enabledApps,
        db: workspace.platform.db,
        ...(toolDisclosure ? { toolDisclosure } : {}),
        ...(includeActionMeta !== undefined ? { includeActionMeta } : {}),
        ...(requestExternalTools
          ? { externalTools: requestExternalTools }
          : {}),
      }),
    {
      maxRequestBodySize: allowLarge
        ? MCP_LARGE_DOCUMENT_MAX_BODY_BYTES
        : MCP_HTTP_MAX_BODY_BYTES,
      onerror: (error) =>
        audit(
          JSON.stringify({
            time: new Date().toISOString(),
            event: "mcp.transport.error",
            organizationId,
            ...(identityLabel.agentId ? { agentId: identityLabel.agentId } : {}),
            ...(identityLabel.userId ? { userId: identityLabel.userId } : {}),
            transport: "http",
            message: error.message,
          }),
        ),
    },
  );
  try {
    const response = await handler.fetch(effectiveRequest);
    response.headers.set("Cache-Control", "no-store");
    if (catalogVersion) {
      response.headers.set(MCP_CATALOG_VERSION_HEADER, catalogVersion);
    }
    return response;
  } finally {
    await handler.close();
  }
}

/**
 * Route handlers for `POST /api/mcp`. Mount them in the application's route
 * file with the host's workspace, for example
 * `mcpHttpHandlers(() => getWorkspace())`; the host itself does not depend on
 * this package.
 */
export function mcpHttpHandlers(
  workspace: () => McpWorkspace | null,
  options: HttpServerOptions = {},
): { POST: (context: { request: Request }) => Promise<Response> } {
  return {
    POST: ({ request }) =>
      handleMcpHttpRequest(request, workspace(), options),
  };
}
