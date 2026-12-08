import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { agentPrincipal, type AgentConfig } from "./principal.ts";
import {
  agentActions,
  createAgentMcpServer,
  type ReadOnlyPlatform,
  type ServerOptions,
} from "./server.ts";

/**
 * Serves the agent tools (read actions and agent-invocable mutations) over this process's stdin and stdout. The
 * principal is built (and refused) before anything is served. `serveStdio`
 * negotiates the protocol revision with the client; every connection gets a
 * server for the same fixed principal. The caller owns the platform and
 * closes it after `close` resolves. Nothing but MCP messages reaches stdout.
 */
export function startStdioServer(
  platform: ReadOnlyPlatform,
  config: AgentConfig,
  options: ServerOptions = {},
) {
  const { principal, ignored } = agentPrincipal(platform.actions, config);
  const audit =
    options.audit ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const handle = serveStdio(
    () =>
      createAgentMcpServer(platform, principal, {
        ...options,
        audit,
        auditFields: { transport: "stdio", ...options.auditFields },
      }),
    {
      onerror: (error) =>
        audit(
          JSON.stringify({
            time: new Date().toISOString(),
            event: "mcp.transport.error",
            message: error.message,
          }),
        ),
    },
  );
  audit(
    JSON.stringify({
      time: new Date().toISOString(),
      event: "mcp.start",
      organizationId: principal.organizationId,
      agentId: principal.actor.id,
      runId: principal.actor.kind === "agent" ? (principal.actor.runId ?? null) : null,
      permissions: principal.permissions,
      ignoredPermissions: ignored,
      transport: "stdio",
      tools: agentActions(platform.actions).length,
    }),
  );
  return { close: () => handle.close() };
}
