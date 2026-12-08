import { Actor, Id } from "@owneverything/contracts";
import {
  agentCallablePermissions,
  type ActionRegistry,
  type Principal,
} from "@owneverything/core";

/**
 * The operator-supplied identity of the agent this process serves. It is read
 * once at start-up from the operator's environment and never from the MCP
 * client (ADR 0016). This is operator trust, not agent authentication.
 */
export interface AgentConfig {
  organizationId: string;
  agentId: string;
  runId?: string;
  permissions: readonly string[];
}

export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartupError";
  }
}

/** Reads the agent identity from `OWNEVERYTHING_*` variables. */
export function readAgentConfig(env: NodeJS.ProcessEnv): AgentConfig {
  const organizationId = env["OWNEVERYTHING_ORGANIZATION_ID"]?.trim();
  const agentId = env["OWNEVERYTHING_AGENT_ID"]?.trim();
  const runId = env["OWNEVERYTHING_AGENT_RUN_ID"]?.trim();
  const permissions = [
    ...new Set(
      (env["OWNEVERYTHING_PERMISSIONS"] ?? "")
        .split(",")
        .map((permission) => permission.trim())
        .filter(Boolean),
    ),
  ];
  if (!organizationId || !agentId)
    throw new StartupError(
      "Set OWNEVERYTHING_ORGANIZATION_ID and OWNEVERYTHING_AGENT_ID",
    );
  if (!permissions.length)
    throw new StartupError(
      "Set OWNEVERYTHING_PERMISSIONS to an explicit comma-separated list of read permissions",
    );
  return { organizationId, agentId, ...(runId ? { runId } : {}), permissions };
}

/**
 * Permissions that guard at least one read action, those that guard any
 * agent-callable action (reads plus `agentInvocable` mutations, ADR 0039), and
 * every permission the composition knows.
 */
export function permissionSets(actions: ActionRegistry) {
  const described = actions.describe();
  const read = new Set(
    described.filter((a) => !a.mutation).map((a) => a.permission),
  );
  const callable = agentCallablePermissions(actions);
  const known = new Set([
    ...described.map((a) => a.permission),
    ...actions.plugins.list().flatMap((manifest) => manifest.permissions),
  ]);
  return { read, callable, known };
}

/**
 * The call-time intersection both transports apply: granted permissions that
 * guard an agent-callable action in this composition. Anything else is dropped.
 */
export function agentPermissions(
  actions: ActionRegistry,
  granted: readonly string[],
): string[] {
  const { callable } = permissionSets(actions);
  return [...new Set(granted)].filter((p) => callable.has(p));
}

/**
 * Builds the fixed principal for the life of the process. Requested
 * permissions are intersected with those that agent-callable actions require.
 * A known permission that guards no such action (such as `customer:write`
 * while no write action is agent-invocable) is refused so that an operator
 * cannot believe they granted write access. A permission
 * no installed plugin declares is ignored and reported, so one agent
 * configuration can be shared by compositions with different plugins.
 */
export function agentPrincipal(
  actions: ActionRegistry,
  config: AgentConfig,
): { principal: Principal; ignored: string[] } {
  if (!config.permissions.length)
    throw new StartupError("An explicit permission list is required");
  const { callable, known } = permissionSets(actions);
  const writeOnly = config.permissions.filter(
    (p) => known.has(p) && !callable.has(p),
  );
  if (writeOnly.length)
    throw new StartupError(
      `Refusing permissions that guard no read action or agent-invocable mutation: ${writeOnly.join(", ")}. This server is read-only for every other action.`,
    );
  const granted = config.permissions.filter((p) => callable.has(p));
  const ignored = config.permissions.filter((p) => !known.has(p));
  if (!granted.length)
    throw new StartupError(
      "None of the requested permissions guards an installed read action or agent-invocable mutation",
    );
  const organizationId = Id.parse(config.organizationId);
  const actor = Actor.parse({
    kind: "agent",
    id: config.agentId,
    ...(config.runId ? { runId: config.runId } : {}),
  });
  return {
    principal: { organizationId, actor, permissions: granted },
    ignored,
  };
}
