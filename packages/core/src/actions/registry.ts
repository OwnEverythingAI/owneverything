import { z } from "zod";
import {
  ActionRiskTier,
  AgentAutonomyPolicy,
  AutonomyDecision,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  appIdForPlugin,
  type Actor,
  type ApprovalRenderedPreview,
  type ApprovalSummary,
  type GovernanceCategory,
  type RecordReference,
  type UiPluginCapabilityGrant,
} from "@owneverything/contracts";
import { PluginRegistry } from "../plugins/registry.ts";
import type { Db, DbExecutor } from "../db/index.ts";
import { isAppEnabled } from "../workspace/app-enablement.ts";

export class ActionError extends Error {
  readonly code: "NOT_FOUND" | "FORBIDDEN" | "CONFLICT" | "INVALID_INPUT";
  readonly details?: Readonly<Record<string, unknown>> | undefined;
  constructor(
    code: ActionError["code"],
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "ActionError";
  }
}
/** Supplied by a trusted server-side identity adapter, never by request JSON. */
export interface Principal {
  organizationId: string;
  actor: Actor;
  permissions: readonly string[];
  /**
   * When set, the only actions this principal may call through
   * `ActionRuntime.execute` (ADR 0044). Actions they invoke internally are not
   * restricted. Run credentials set it from the remote plugin's manifest.
   */
  allowedActions?: readonly string[];
  /** Autonomy policy governing agent risk tiers and per-action overrides (F18). */
  autonomyPolicy?: AgentAutonomyPolicy;
  /** Optional caller-supplied explanation persisted on intercepted approvals (F18). */
  approvalReason?: string;
  /**
   * True when authenticated as a managed agent identity (`oe_agent_` / `oe_run_`),
   * which is excluded from `operatorOnly` actions (F16).
   */
  managedAgent?: boolean;
  /**
   * Forces interception into `workspace_approvals` even for human users
   * (e.g. human-initiated batch review queues).
   */
  forceApproval?: boolean;
  /** Optional batch grouping metadata persisted on intercepted approvals. */
  approvalBatch?: { id: string; label?: string };
  /** Optional paired desktop schedule lease verified before creating user-scoped approvals. */
  pairedScheduleLease?: { scheduleRunId: string; leaseToken: string };
  /**
   * Approved capability grants when executing on behalf of a Runtime UI Plugin (ADR 0107).
   * Enforced inside `ActionRuntime.execute` alongside `allowedActions` and `actor.uiPlugin`.
   */
  uiPluginCapabilities?: readonly UiPluginCapabilityGrant[];
}

/**
 * Computes the intersection of an existing `allowedActions` allowlist with a new
 * allowlist, ensuring scoped credentials can only narrow authority, never widen it.
 */
export function intersectAllowedActions(
  existing: readonly string[] | undefined,
  next: readonly string[],
): string[] {
  const nextSet = new Set(next);
  if (!existing) return [...nextSet];
  return existing.filter((name) => nextSet.has(name));
}
export interface ActionContext extends Principal {
  tx: DbExecutor;
  /**
   * Registers a best-effort callback to run in a fresh standalone transaction
   * strictly AFTER the enclosing mutation transaction has rolled back and
   * released its locks and pool connection. Present only during mutation
   * handler execution in `ActionRuntime.execute`; never available to `authorize`.
   */
  onAbort?(fn: (tx: DbExecutor) => Promise<void>): void;
  /**
   * Registers a best-effort callback to run strictly AFTER the enclosing
   * mutation transaction commits (never executed if rolled back or replayed).
   * Present only during mutation handler execution in `ActionRuntime.execute`.
   */
  onCommit?(fn: () => void | Promise<void>): void;
  /** Retry receipt key of the enclosing mutation. Never supplied by action input. */
  receiptKey?: string;
  /**
   * Records a reference to a record this mutation touched on its retry
   * receipt (ADR 0060). Present only inside a mutation with a receipt; use
   * `touchRecord` to call it safely. References are identifiers, never content.
   */
  touch?(reference: RecordReference): void;
  /**
   * User ID of the human member who resolved an intercepted approval (F18).
   * Populated only by `workspace.approval.approve` / `batchApprove`.
   */
  approvedBy?: string;
  /**
   * Approval metadata populated by `workspace.approval.approve` / `batchApprove`
   * when executing an approved action.
   */
  approvalContext?: {
    approvalId: string;
    contentVersion: number;
    fingerprint: string;
  };
  /** Pre-transaction result populated by `ActionRuntime` when `prepareOutsideTx` is defined. */
  prepared?: unknown;
  /** Execution authorization id minted for direct/grant/approval-backed execution. */
  readonly executionAuthorizationId?: string;
}
/** What `prepareOutsideTx` receives: no transaction, and the caller's identity. */
export interface PrepareOutsideTxContext {
  db: Db;
  organizationId: string;
  /** Who is running the action. Not yet authorized by `authorize`. */
  actor: Actor;
  /**
   * The request's retry key, when it has one. The hook runs before the
   * receipt is looked up, so one that changes something outside the database
   * can check for a receipt first and leave a repeated request alone.
   */
  idempotencyKey?: string;
}
/** How much of a result an AI client asks for (ADR 0076). */
export type AgentDetail = "concise" | "detailed";

/**
 * How a read action is presented to an AI client over MCP (ADR 0076). The
 * action's own contract, which the browser, the CLI and plugins call, does not
 * change: these only shape the tool a model sees.
 */
export interface AgentPresentation<I, O> {
  /**
   * Input a caller that leaves the field out gets instead of the action's own
   * default, such as a smaller page. The tool's schema advertises it.
   */
  defaults?: Partial<I>;
  /**
   * What the caller receives in place of the action's output: the same facts
   * without what a model does not need. `detail` is `"concise"` unless the
   * caller asks for `"detailed"`. It runs after the action, outside its
   * transaction, so derive it from the output alone.
   */
  present?(output: O, options: { detail: AgentDetail; input: unknown }): unknown;
  /**
   * Describes everything `present` returns; a field only a detailed result
   * holds is optional. Required with `present`.
   */
  output?: z.ZodType;
  /**
   * One of the few tools a client should hold from the start. A client that
   * defers tool definitions keeps this one loaded. Use it sparingly: every
   * always-loaded tool is paid for in every conversation.
   */
  alwaysLoad?: boolean;
}

export interface ActionDefinition<I, O> {
  name: string;
  description: string;
  permission: string;
  mutation: boolean;
  /**
   * Risk tier for agent autonomy policy evaluation (F18).
   * Defaults to `"read"` when `!mutation`, `"internal_write"` when `mutation`.
   */
  riskTier?: ActionRiskTier;
  /**
   * Whether agents may call this action through MCP transports (ADR 0039).
   * Mutations default to `false` and may opt in with `true`.
   * Read actions default to `true` and may opt out with `false` when
   * restricted to human members or internal services.
   */
  agentInvocable?: boolean;
  /**
   * Whether managed agents (`oe_agent_` / `oe_run_`) may call this action over
   * HTTP MCP (F16). Defaults to `true` when `agentInvocable` is true; set to
   * `false` for `operatorOnly` read actions available only to unregistered
   * operator agents.
   */
  managedAgentCallable?: boolean;
  /**
   * Whether a signed-in member acting through a Personal AI Connection
   * (`oe_user_` or MCP OAuth 2.1, ADR 0062) may call this action over MCP.
   * Defaults to `riskTier !== "admin"`, so operational reads, internal writes,
   * and external effects are callable while security-administration (`admin`)
   * actions stay browser/CLI-only unless explicitly opted in.
   */
  personalAiCallable?: boolean;
  /**
   * When true, autonomous agent calls (`actor.kind === "agent"`) without
   * `approvedBy` are always intercepted as `pending_approval` even if the
   * agent's autonomy policy sets this tier or action override to `"auto"`.
   * Explicit `"deny"` still denies the call.
   */
  alwaysRequireAgentApproval?: boolean;
  /**
   * When true, marks this action as an outbound external send governed by
   * `workspace.approval.policy` (`humanConfirmationForAiSends` / `fourEyesApproval`).
   */
  externalSend?: boolean;
  /**
   * Whether typed automations (`actor.automation`) may execute this action (ADR 0095).
   * Defaults to `riskTier !== "admin" && !governanceExcluded`, and is explicitly
   * `false` for `workspace.approval.*`, `workspace.approval.policy.*`, and governance actions.
   */
  automationCallable?: boolean;
  /**
   * Strict allowlist of top-level input keys editable via `workspace.approval.edit`
   * or `workspace.approval.approve({ input })`. Defaults to `[]` if omitted.
   */
  editableApprovalFields?: readonly string[];
  /**
   * When true, this action bypasses general workspace approval policy interception
   * (e.g. `workspace.approval.*`, policy admin, internal workers, runner checkpoints).
   */
  governanceExcluded?: boolean;
  /** Governance categories evaluated by workspace Extra Checks (ADR 0095). */
  governanceCategories?: readonly GovernanceCategory[];
  /**
   * Optional facts collector evaluated inside the mutation transaction (after
   * `authorize()`, with `prepared` available) for `evaluateApprovalPolicy`.
   */
  approvalPolicyFacts?(
    input: NoInfer<I>,
    context: ActionContext & { prepared?: unknown },
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
  /**
   * Explicit opt-in required for Trust Grants to relax approval on this action.
   * Defaults to `false`.
   */
  allowPolicyGrant?: boolean;
  /**
   * True when this action enforces downstream circuit-breaker auto-pause
   * (required before an owner can promote a Trust Grant to ongoing duration).
   */
  hasCircuitBreaker?: boolean;
  /**
   * Explicit default-deny opt-in permitting approved Runtime UI Plugins (ADR 0107)
   * to invoke this action through `POST /api/ui-plugins/:id/actions`.
   * Defaults to `false`. Actions with `riskTier` `"admin"` or `"external_effect"`,
   * or non-empty `secretResultFields`, cannot register with `uiPluginCallable: true`.
   */
  uiPluginCallable?: boolean;
  /**
   * Optional server-side resource-scope predicate evaluated before execution
   * whenever a Runtime UI Plugin invokes this action.
   */
  uiPluginScopeCheck?(grant: UiPluginCapabilityGrant, input: NoInfer<I>): boolean;
  /**
   * Top-level output fields returned to this caller only, such as a one-time
   * secret (ADR 0039). They are omitted from the stored retry receipt, so a
   * replay returns the result without them. Each must be optional in `output`.
   */
  secretResultFields?: readonly string[];
  /** How the action is presented to an AI client over MCP (ADR 0076). */
  agent?: AgentPresentation<NoInfer<I>, NoInfer<O>>;
  input: z.ZodType<I>;
  output: z.ZodType<O>;
  /**
   * Records this action touched, derived from its parsed input and output
   * (ADR 0060). Applied after every successful invocation, including nested
   * ones, and stored on the enclosing mutation's receipt. Never changes the
   * action's contract; unwired actions record no references.
   */
  touches?(
    input: NoInfer<I>,
    output: NoInfer<O>,
  ): readonly (RecordReference | null | undefined)[];
  /**
   * What approving a held request for this action will do, for the person
   * reviewing it (ADR 0080): the record, a few plain-text facts and a bounded
   * excerpt of anything that leaves the workspace. `workspace.approval.get`
   * calls it in a read-only transaction, as the reviewer, and only when the
   * reviewer holds this action's permission. Read state; change nothing.
   */
  approvalSummary?(
    input: NoInfer<I>,
    context: ActionContext,
  ): Promise<ApprovalSummary | null>;
  /**
   * Full-body preview for Approvals Inbox and Batch Review (`sender`,
   * `recipient`, `subject`, `body`) read inside a savepoint.
   */
  approvalPreview?(
    input: NoInfer<I>,
    context: ActionContext,
  ): Promise<ApprovalRenderedPreview | null>;
  /**
   * Optional hook called when `ActionRuntime` intercepts an action into
   * `workspace_approvals` so the stored approval input binds to reviewed
   * record state (e.g. `expectedVersion`) without changing the request
   * idempotency fingerprint.
   */
  bindApprovalInput?(
    input: NoInfer<I>,
    context: ActionContext,
  ): Promise<I>;
  /**
   * Runs strictly before `db.transaction` in `ActionRuntime` (never holds a DB
   * transaction open across network/DNS I/O). It also runs before `authorize`,
   * so a hook that calls an external service on the caller's behalf checks
   * `actor` itself first.
   */
  prepareOutsideTx?(
    input: NoInfer<I>,
    context: PrepareOutsideTxContext,
  ): Promise<unknown>;
  preValidate?(input: I): Promise<void> | void;
  validate?(input: I): void;
  authorize?(input: NoInfer<I>, context: ActionContext): Promise<void>;
  handler(input: I, context: ActionContext): Promise<O>;
}
export interface RegisteredAction {
  readonly plugin: string;
  name: string;
  description: string;
  permission: string;
  mutation: boolean;
  riskTier: ActionRiskTier;
  agentInvocable: boolean;
  managedAgentCallable: boolean;
  personalAiCallable: boolean;
  alwaysRequireAgentApproval: boolean;
  externalSend: boolean;
  automationCallable: boolean;
  editableApprovalFields: readonly string[];
  governanceExcluded: boolean;
  governanceCategories: readonly GovernanceCategory[];
  allowPolicyGrant: boolean;
  hasCircuitBreaker: boolean;
  uiPluginCallable: boolean;
  uiPluginScopeCheck?(grant: UiPluginCapabilityGrant, input: unknown): boolean;
  secretResultFields: readonly string[];
  agent?: AgentPresentation<unknown, unknown>;
  input: z.ZodType;
  output: z.ZodType;
  preValidate?(input: unknown): Promise<void>;
  prepareOutsideTx?(
    input: unknown,
    context: PrepareOutsideTxContext,
  ): Promise<unknown>;
  validate(input: unknown): void;
  authorize(input: unknown, context: ActionContext): Promise<void>;
  handler(input: unknown, context: ActionContext): Promise<unknown>;
  touches?(input: unknown, output: unknown): readonly (RecordReference | null | undefined)[];
  approvalSummary?(
    input: unknown,
    context: ActionContext,
  ): Promise<ApprovalSummary | null>;
  approvalPreview?(
    input: unknown,
    context: ActionContext,
  ): Promise<ApprovalRenderedPreview | null>;
  bindApprovalInput?(
    input: unknown,
    context: ActionContext,
  ): Promise<unknown>;
  approvalPolicyFacts?(
    input: unknown,
    context: ActionContext & { prepared?: unknown },
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
}
export interface ActionOverride {
  plugin: string;
  action: string;
  /** Input is parsed before entry; output is validated before transaction commit. */
  handler(
    input: unknown,
    context: ActionContext,
    next: () => Promise<unknown>,
  ): Promise<unknown>;
}

export class ActionRegistry {
  readonly #actions = new Map<string, RegisteredAction>();
  readonly #overrides = new Map<string, ActionOverride>();
  readonly plugins: PluginRegistry;
  constructor(plugins: PluginRegistry) {
    this.plugins = plugins;
  }
  register<I, O>(plugin: string, definition: ActionDefinition<I, O>): void {
    const manifest = this.plugins.get(plugin);
    if (
      !manifest?.actions.includes(definition.name) ||
      !definition.name.startsWith(`${plugin}.`)
    )
      throw new Error(`Undeclared action: ${definition.name}`);
    if (!manifest.permissions.includes(definition.permission))
      throw new Error(`Undeclared permission: ${definition.permission}`);
    if (this.#actions.has(definition.name))
      throw new Error(`Duplicate action: ${definition.name}`);
    if (definition.agentInvocable && !definition.mutation)
      throw new Error(
        `${definition.name}: agentInvocable applies to mutations; read actions are always agent-callable`,
      );
    const secretResultFields = [...(definition.secretResultFields ?? [])];
    if (secretResultFields.length) {
      const shape =
        definition.output instanceof z.ZodObject
          ? (definition.output.shape as Record<string, z.ZodType>)
          : null;
      for (const field of secretResultFields)
        if (!shape?.[field]?.safeParse(undefined).success)
          throw new Error(
            `${definition.name}: secret result field ${field} must be an optional output field`,
          );
    }
    const presentation = definition.agent;
    if (presentation) {
      const shape =
        definition.input instanceof z.ZodObject
          ? (definition.input.shape as Record<string, z.ZodType>)
          : null;
      const shaped = presentation.defaults || presentation.present;
      if (shaped && definition.mutation)
        throw new Error(
          `${definition.name}: agent defaults and presentation apply to read actions`,
        );
      if (Boolean(presentation.present) !== Boolean(presentation.output))
        throw new Error(
          `${definition.name}: agent.present and agent.output are declared together`,
        );
      for (const key of Object.keys(presentation.defaults ?? {}))
        if (!shape?.[key])
          throw new Error(
            `${definition.name}: agent default ${key} is not an input field`,
          );
      // The tool takes `detail` beside the action's input when it presents.
      if (presentation.present && (!shape || shape["detail"]))
        throw new Error(
          `${definition.name}: an action that presents needs an object input without a detail field`,
        );
    }
    const riskTier =
      definition.riskTier ?? (definition.mutation ? "internal_write" : "read");
    const agentInvocable = definition.agentInvocable ?? !definition.mutation;
    const managedAgentCallable =
      agentInvocable && (definition.managedAgentCallable ?? true);
    const personalAiCallable =
      definition.personalAiCallable ?? riskTier !== "admin";
    const alwaysRequireAgentApproval =
      definition.alwaysRequireAgentApproval === true;
    const externalSend = definition.externalSend === true;
    const governanceExcluded = definition.governanceExcluded === true;
    const automationCallable =
      definition.automationCallable ??
      (riskTier !== "admin" && !governanceExcluded);
    const editableApprovalFields = [...(definition.editableApprovalFields ?? [])];
    const governanceCategories = [...(definition.governanceCategories ?? [])];
    const allowPolicyGrant = definition.allowPolicyGrant === true;
    const hasCircuitBreaker = definition.hasCircuitBreaker === true;
    const uiPluginCallable = definition.uiPluginCallable === true;
    if (uiPluginCallable) {
      if (riskTier === "admin" || riskTier === "external_effect") {
        throw new Error(
          `${definition.name}: uiPluginCallable cannot be enabled on ${riskTier} actions`,
        );
      }
      if (secretResultFields.length > 0) {
        throw new Error(
          `${definition.name}: uiPluginCallable cannot be enabled on actions with secretResultFields`,
        );
      }
      if (typeof definition.uiPluginScopeCheck !== "function") {
        throw new Error(
          `${definition.name}: uiPluginCallable actions must declare an explicit uiPluginScopeCheck`,
        );
      }
    }
    const {
      preValidate,
      prepareOutsideTx,
      touches,
      agent,
      approvalSummary,
      approvalPreview,
      bindApprovalInput,
      approvalPolicyFacts,
      uiPluginScopeCheck,
      ...rest
    } = definition;
    this.#actions.set(definition.name, {
      ...rest,
      ...(agent ? { agent: agent as AgentPresentation<unknown, unknown> } : {}),
      plugin,
      riskTier,
      agentInvocable,
      managedAgentCallable,
      personalAiCallable,
      alwaysRequireAgentApproval,
      externalSend,
      automationCallable,
      editableApprovalFields,
      governanceExcluded,
      governanceCategories,
      allowPolicyGrant,
      hasCircuitBreaker,
      uiPluginCallable,
      ...(uiPluginScopeCheck
        ? {
            uiPluginScopeCheck: (
              grant: UiPluginCapabilityGrant,
              input: unknown,
            ) => uiPluginScopeCheck(grant, definition.input.parse(input)),
          }
        : {}),
      secretResultFields,
      authorize: async (input, context) =>
        definition.authorize?.(definition.input.parse(input), context),
      ...(preValidate
        ? {
            preValidate: async (input: unknown) => {
              await preValidate(definition.input.parse(input));
            },
          }
        : {}),
      ...(prepareOutsideTx
        ? {
            prepareOutsideTx: (
              input: unknown,
              context: PrepareOutsideTxContext,
            ) => prepareOutsideTx(definition.input.parse(input), context),
          }
        : {}),
      validate: (input) => definition.validate?.(definition.input.parse(input)),
      handler: (input, context) =>
        definition.handler(definition.input.parse(input), context),
      ...(touches
        ? {
            touches: (input: unknown, output: unknown) =>
              touches(input as I, output as O),
          }
        : {}),
      ...(approvalSummary
        ? {
            approvalSummary: (input: unknown, context: ActionContext) =>
              approvalSummary(definition.input.parse(input), context),
          }
        : {}),
      ...(approvalPreview
        ? {
            approvalPreview: (input: unknown, context: ActionContext) =>
              approvalPreview(definition.input.parse(input), context),
          }
        : {}),
      ...(bindApprovalInput
        ? {
            bindApprovalInput: (input: unknown, context: ActionContext) =>
              bindApprovalInput(definition.input.parse(input), context),
          }
        : {}),
      ...(approvalPolicyFacts
        ? {
            approvalPolicyFacts: (
              input: unknown,
              context: ActionContext & { prepared?: unknown },
            ) => approvalPolicyFacts(definition.input.parse(input), context),
          }
        : {}),
    });
  }
  /** One explicit override per action. Composition order never chooses a winner. */
  override(override: ActionOverride): void {
    const action = this.get(override.action);
    if (
      !this.plugins
        .get(override.plugin)
        ?.permissions.includes(action.permission)
    )
      throw new Error(`Override plugin must declare ${action.permission}`);
    if (this.#overrides.has(override.action))
      throw new Error(`Ambiguous override: ${override.action}`);
    this.#overrides.set(override.action, override);
  }
  get(name: string): RegisteredAction {
    const action = this.#actions.get(name);
    if (!action) throw new ActionError("NOT_FOUND", `Unknown action: ${name}`);
    return action;
  }
  describe() {
    return [...this.#actions.values()].map((a) => ({
      plugin: a.plugin,
      name: a.name,
      description: a.description,
      permission: a.permission,
      mutation: a.mutation,
      riskTier: a.riskTier,
      agentInvocable: a.agentInvocable,
      managedAgentCallable: a.managedAgentCallable,
      personalAiCallable: a.personalAiCallable,
      automationCallable: a.automationCallable,
      uiPluginCallable: a.uiPluginCallable,
      governanceExcluded: a.governanceExcluded,
      governanceCategories: a.governanceCategories,
      allowPolicyGrant: a.allowPolicyGrant,
      editableApprovalFields: a.editableApprovalFields,
      // Describe what callers send and receive; transforms (such as email
      // normalization) are implementation details of the parsed value.
      inputSchema: z.toJSONSchema(a.input, { io: "input" }),
      outputSchema: z.toJSONSchema(a.output, { unrepresentable: "any" }),
      // How an AI client sees the action over MCP (ADR 0076). Not part of the
      // action's contract: the API snapshot leaves it out.
      agent: {
        defaults: { ...(a.agent?.defaults as Record<string, unknown> | undefined) },
        presents: Boolean(a.agent?.present),
        outputSchema: a.agent?.output
          ? z.toJSONSchema(a.agent.output, { unrepresentable: "any" })
          : null,
        alwaysLoad: a.agent?.alwaysLoad === true,
      },
      override: this.#overrides.get(a.name)?.plugin ?? null,
    }));
  }
  catalog() {
    return [...this.#actions.values()].map((a) => ({
      name: a.name,
      plugin: a.plugin,
      description: a.description,
      permission: a.permission,
      mutation: a.mutation,
      riskTier: a.riskTier,
      externalSend: a.externalSend,
      alwaysRequireAgentApproval: a.alwaysRequireAgentApproval,
      governanceCategories: [...a.governanceCategories],
      allowPolicyGrant: a.allowPolicyGrant,
      hasCircuitBreaker: a.hasCircuitBreaker,
      editableApprovalFields: [...a.editableApprovalFields],
      governanceExcluded: a.governanceExcluded,
      agentInvocable: a.agentInvocable,
      personalAiCallable: a.personalAiCallable,
      automationCallable: a.automationCallable,
      uiPluginCallable: a.uiPluginCallable,
    }));
  }
  async invoke(
    name: string,
    input: unknown,
    context: ActionContext,
  ): Promise<unknown> {
    const action = this.get(name);
    const appId = appIdForPlugin(action.plugin);
    if (
      appId !== null &&
      !(await isAppEnabled(context.tx, context.organizationId, action.plugin))
    ) {
      throw new ActionError(
        "FORBIDDEN",
        `App "${appId}" is disabled in this workspace`,
      );
    }
    if (!context.permissions.includes(action.permission))
      throw new ActionError(
        "FORBIDDEN",
        `Missing permission: ${action.permission}`,
      );
    const parsed = action.input.parse(input);
    action.validate(parsed);
    const { onAbort: _onAbort, ...authContext } = context;
    await action.authorize(parsed, authContext);
    const override = this.#overrides.get(name);
    let called = false;
    const next = () => {
      if (called) throw new Error("An action override may call next only once");
      called = true;
      return action.handler(parsed, context);
    };
    const output = action.output.parse(
      await (override ? override.handler(parsed, context, next) : next()),
    );
    if (action.touches && context.touch)
      for (const reference of action.touches(parsed, output))
        if (reference) context.touch(reference);
    return output;
  }
}

/**
 * Actions an agent may call over MCP (ADR 0039): read actions (unless opted
 * out via `agentInvocable: false`) and mutations marked `agentInvocable`, in
 * registration order.
 */
export function agentCallableActions(actions: ActionRegistry) {
  return actions.describe().filter((a) => a.agentInvocable);
}

/** Permissions that guard at least one agent-callable action. */
export function agentCallablePermissions(actions: ActionRegistry): Set<string> {
  return new Set(agentCallableActions(actions).map((a) => a.permission));
}

/** Resolves the autonomy decision for one action under an agent's policy (F18). */
export function resolveAutonomyDecision(
  policy: AgentAutonomyPolicy,
  action: { name: string; riskTier: ActionRiskTier },
): AutonomyDecision {
  return policy.actionOverrides[action.name] ?? policy[action.riskTier];
}

/**
 * Agent-callable actions permitted for a specific principal and enabled app set (F16).
 */
export function agentCallableActionsForPrincipal(
  actions: ActionRegistry,
  principal: Principal,
  enabledAppIds?: ReadonlySet<string> | readonly string[],
) {
  const enabled =
    enabledAppIds === undefined
      ? null
      : enabledAppIds instanceof Set
        ? enabledAppIds
        : new Set(enabledAppIds);
  const policy = principal.autonomyPolicy ?? DEFAULT_AGENT_AUTONOMY_POLICY;
  return agentCallableActions(actions).filter((action) => {
    if (!action.agentInvocable) return false;
    if (principal.managedAgent && !action.managedAgentCallable) return false;
    if (enabled !== null) {
      const appId = appIdForPlugin(action.plugin);
      if (appId !== null && !enabled.has(appId)) return false;
    }
    if (!principal.permissions.includes(action.permission)) return false;
    if (principal.allowedActions && !principal.allowedActions.includes(action.name))
      return false;
    if (
      principal.actor.kind === "agent" &&
      principal.actor.runId &&
      action.name === "agents.run.complete"
    ) {
      return true;
    }
    return resolveAutonomyDecision(policy, action) !== "deny";
  });
}

/**
 * Actions callable through a Personal AI Connection (ADR 0062).
 */
export function personalAiCallableActions(actions: ActionRegistry) {
  return actions.describe().filter((a) => a.personalAiCallable);
}

/**
 * Personal-AI-callable actions permitted for one member principal and enabled app set (ADR 0062).
 */
export function personalAiCallableActionsForPrincipal(
  actions: ActionRegistry,
  principal: Principal,
  enabledAppIds?: ReadonlySet<string> | readonly string[],
) {
  const enabled =
    enabledAppIds === undefined
      ? null
      : enabledAppIds instanceof Set
        ? enabledAppIds
        : new Set(enabledAppIds);
  return personalAiCallableActions(actions).filter((action) => {
    if (enabled !== null) {
      const appId = appIdForPlugin(action.plugin);
      if (appId !== null && !enabled.has(appId)) return false;
    }
    if (!principal.permissions.includes(action.permission)) return false;
    if (principal.allowedActions && !principal.allowedActions.includes(action.name))
      return false;
    return true;
  });
}

/** Records a touched reference when the context belongs to a mutation with a receipt (ADR 0060). */
export function touchRecord(
  context: Pick<ActionContext, "touch">,
  reference: RecordReference,
): void {
  context.touch?.(reference);
}

/** Namespaced field definitions are installed explicitly, not arbitrary JSON. */
export class AttributeRegistry {
  readonly #fields = new Map<string, { entity: string; schema: z.ZodType }>();
  readonly plugins: PluginRegistry;
  constructor(plugins: PluginRegistry) {
    this.plugins = plugins;
  }
  register(
    plugin: string,
    entity: "company" | "contact" | "deal",
    name: string,
    schema: z.ZodType,
  ): void {
    if (!this.plugins.get(plugin)) throw new Error(`Unknown plugin: ${plugin}`);
    if (!/^[a-z][a-zA-Z0-9]*$/.test(name))
      throw new Error("Invalid attribute name");
    const key = `${plugin}.${name}`;
    if (this.#fields.has(`${entity}:${key}`))
      throw new Error(`Duplicate attribute: ${key}`);
    this.#fields.set(`${entity}:${key}`, { entity, schema });
  }
  validate(entity: string, attributes: Record<string, unknown>) {
    for (const [name, value] of Object.entries(attributes)) {
      const field = this.#fields.get(`${entity}:${name}`);
      if (!field)
        throw new ActionError(
          "INVALID_INPUT",
          `Unknown ${entity} attribute: ${name}`,
        );
      field.schema.parse(value);
    }
  }
  describe() {
    return [...this.#fields].map(([key, field]) => ({
      name: key.slice(key.indexOf(":") + 1),
      entity: field.entity,
      schema: z.toJSONSchema(field.schema),
    }));
  }
}
