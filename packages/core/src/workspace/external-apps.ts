import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ConfigureExternalAppInput,
  ExternalAppCatalogState,
  ExternalAppChangeInput,
  ExternalAppDeliveryView,
  ExternalAppHealthInput,
  ExternalAppInstallResult,
  ExternalAppManifest,
  ExternalAppPort,
  ExternalAppRotateSecretResult,
  ExternalAppView,
  ExternalToolDescriptor,
  ExternalToolExecutionView,
  ExternalToolPort,
  ExternalToolStatusInput,
  InstallExternalAppInput,
  InvokeExternalToolInput,
  InvokeExternalToolResult,
  ListExternalAppDeliveriesInput,
  ListExternalAppsInput,
  resolveExternalAppBaseUrl,
  resolveExternalAppHealthPath,
  resolveExternalAppWebhookPath,
  type ExternalAppActionContext,
  type ExternalAppService,
  type ExternalToolService,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { EventBus } from "../events/bus.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { validateOutboundUrl } from "../security/outbound.ts";
import { managedAgents } from "./agent-schema.ts";
import { responsibleRole } from "./agents.ts";
import { APP_MANAGE, ensureWorkspaceAppEnabledInTx } from "./apps.ts";
import { CONNECTION_MANAGE, CONNECTION_READ } from "./connections.ts";
import { requireWorkspaceMember, workspaceRole } from "./members.ts";

async function liveOwner(_input: unknown, ctx: ActionContext) {
  if (
    ctx.actor.kind !== "user" ||
    (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) !== "owner"
  ) {
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage external applications",
    );
  }
}

function toExternalAppCtx(ctx: ActionContext): ExternalAppActionContext {
  return {
    organizationId: ctx.organizationId,
    actor: ctx.actor,
    permissions: ctx.permissions,
    tx: ctx.tx,
    ...(ctx.receiptKey ? { receiptKey: ctx.receiptKey } : {}),
  };
}

function requireExternalAppService(
  ports: PortRegistry | undefined,
): ExternalAppService {
  const service = ports?.get(ExternalAppPort);
  if (!service) {
    throw new ActionError(
      "INVALID_INPUT",
      "External applications require the remote-plugins module in this composition",
    );
  }
  return service;
}

function requireExternalToolService(
  ports: PortRegistry | undefined,
): ExternalToolService {
  const service = ports?.get(ExternalToolPort);
  if (!service) {
    throw new ActionError(
      "INVALID_INPUT",
      "External tools require the remote-plugins module in this composition",
    );
  }
  return service;
}

async function authorizeExternalToolRead(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
    return;
  }
  if (ctx.actor.kind === "agent") {
    const [identity] = await ctx.tx
      .select()
      .from(managedAgents)
      .where(
        and(
          eq(managedAgents.organizationId, ctx.organizationId),
          eq(managedAgents.agentId, ctx.actor.id),
        ),
      );
    if (identity || ctx.managedAgent) {
      if (
        !identity ||
        !identity.enabled ||
        !(await responsibleRole(ctx.tx, ctx.organizationId, identity))
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "Enabled managed agent and active responsible member are required",
        );
      }
    }
  }
}

async function authorizeExternalToolInvoke(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
    if (role !== "owner" && role !== "editor") {
      throw new ActionError(
        "FORBIDDEN",
        "Only workspace editors and owners can invoke external tools",
      );
    }
    return;
  }
  if (ctx.actor.kind === "agent") {
    if (
      ctx.approvedBy &&
      (ctx.actor.id.startsWith("personal-ai:") ||
        ctx.actor.id.startsWith("user:") ||
        ctx.actor.id.startsWith("automation:"))
    ) {
      const approverRole = await workspaceRole(
        ctx.tx,
        ctx.organizationId,
        ctx.approvedBy,
      );
      if (approverRole !== "owner" && approverRole !== "editor") {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace editors and owners can approve external tool invocations",
        );
      }
      return;
    }
    const [identity] = await ctx.tx
      .select()
      .from(managedAgents)
      .where(
        and(
          eq(managedAgents.organizationId, ctx.organizationId),
          eq(managedAgents.agentId, ctx.actor.id),
        ),
      );
    if (identity || ctx.managedAgent) {
      if (!identity || !identity.enabled) {
        throw new ActionError(
          "FORBIDDEN",
          "Enabled managed agent is required to invoke external tools",
        );
      }
      const role = await responsibleRole(ctx.tx, ctx.organizationId, identity);
      if (role !== "owner" && role !== "editor") {
        throw new ActionError(
          "FORBIDDEN",
          "Managed agent requires an active editor or owner responsible member to invoke external tools",
        );
      }
    }
  }
}

async function validateExternalUrl(rawUrl: string, label: string): Promise<void> {
  try {
    await validateOutboundUrl(rawUrl, {
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
      allowHttp: true,
    });
  } catch (error) {
    throw new ActionError(
      "INVALID_INPUT",
      `${label}: ${error instanceof Error ? error.message : "Invalid URL"}`,
    );
  }
}

function assertSameOriginPath(
  baseUrl: string,
  relativePath: string,
  label: string,
): void {
  let baseOrigin: string;
  let resolvedOrigin: string;
  try {
    baseOrigin = new URL(baseUrl).origin;
    resolvedOrigin = new URL(relativePath, baseUrl).origin;
  } catch {
    throw new ActionError("INVALID_INPUT", `${label}: Invalid relative path`);
  }
  if (resolvedOrigin !== baseOrigin) {
    throw new ActionError(
      "INVALID_INPUT",
      `${label}: Path must resolve to the same origin as baseUrl`,
    );
  }
}

export function registerExternalAppActions(
  actions: ActionRegistry,
  bus: EventBus,
  ports?: PortRegistry,
): void {
  actions.register("workspace", {
    name: "workspace.externalApp.list",
    description:
      "List installed external applications (app.json) and whether external apps are supported in this composition.",
    permission: APP_MANAGE,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListExternalAppsInput,
    output: ExternalAppCatalogState,
    authorize: liveOwner,
    handler: async (_input, ctx) => {
      const service = ports?.get(ExternalAppPort);
      if (!service) {
        return { supported: false, apps: [] };
      }
      return {
        supported: true,
        apps: await service.list(toExternalAppCtx(ctx)),
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.externalApp.install",
    description:
      "Install an external application from a validated app.json manifest and enable remote-plugins delivery.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    secretResultFields: ["webhookSecret"],
    input: InstallExternalAppInput,
    output: ExternalAppInstallResult,
    authorize: liveOwner,
    preValidate: async (input) => {
      const parsed = ExternalAppManifest.safeParse(input.manifest);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new ActionError(
          "INVALID_INPUT",
          `Manifest ${issue?.path.join(".") || "root"}: ${issue?.message ?? "Invalid manifest"}`,
        );
      }
      const baseUrl = resolveExternalAppBaseUrl(parsed.data, input.baseUrl);
      const healthPath = resolveExternalAppHealthPath(parsed.data);
      const webhookPath = resolveExternalAppWebhookPath(parsed.data);
      if (baseUrl) {
        await validateExternalUrl(baseUrl, "Manifest baseUrl");
        if (healthPath) {
          assertSameOriginPath(baseUrl, healthPath, "Manifest healthPath");
        }
        if (webhookPath) {
          assertSameOriginPath(baseUrl, webhookPath, "Manifest webhookPath");
        }
      }
      if (input.manifestUrl) {
        await validateExternalUrl(input.manifestUrl, "Manifest URL");
      }
    },
    handler: async (input, ctx) => {
      const service = requireExternalAppService(ports);
      await ensureWorkspaceAppEnabledInTx(ctx, bus, "remote-plugins");
      return service.install(toExternalAppCtx(ctx), input);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalApp.enable",
    description:
      "Enable an installed external application and ensure remote-plugins delivery is active.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    input: ExternalAppChangeInput,
    output: ExternalAppView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const service = requireExternalAppService(ports);
      await ensureWorkspaceAppEnabledInTx(ctx, bus, "remote-plugins");
      return service.enable(toExternalAppCtx(ctx), input);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalApp.disable",
    description:
      "Disable an installed external application, stopping webhook delivery and revoking its agent access.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    input: ExternalAppChangeInput,
    output: ExternalAppView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const service = requireExternalAppService(ports);
      return service.disable(toExternalAppCtx(ctx), input);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalApp.configure",
    description:
      "Update setup configuration, sealed secrets, or autonomy policy for an external application.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: ConfigureExternalAppInput,
    output: ExternalAppView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const service = requireExternalAppService(ports);
      return service.configure(toExternalAppCtx(ctx), input);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalApp.rotateWebhookSecret",
    description:
      "Rotate an external application's HMAC-SHA256 webhook signing secret and return the new secret once.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    secretResultFields: ["webhookSecret"],
    input: ExternalAppChangeInput,
    output: ExternalAppRotateSecretResult,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const service = requireExternalAppService(ports);
      return service.rotateWebhookSecret(toExternalAppCtx(ctx), input);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalApp.remove",
    description:
      "Remove an external application, disable its managed agent identity, and cancel queued deliveries.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "admin",
    governanceCategories: ["destructive"],
    agentInvocable: false,
    input: ExternalAppChangeInput,
    output: ExternalAppView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const service = requireExternalAppService(ports);
      return service.remove(toExternalAppCtx(ctx), input);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalApp.recordHealth",
    description:
      "Record the outcome of a non-transactional external application health check.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    input: ExternalAppHealthInput,
    output: ExternalAppView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const service = requireExternalAppService(ports);
      return service.recordHealth(toExternalAppCtx(ctx), input);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalApp.deliveries",
    description:
      "List recent outbound webhook delivery attempts for an external application without exposing secrets.",
    permission: APP_MANAGE,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListExternalAppDeliveriesInput,
    output: z.array(ExternalAppDeliveryView),
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const service = requireExternalAppService(ports);
      return service.deliveries(toExternalAppCtx(ctx), input);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalTool.list",
    description:
      "List enabled external tools exposed by installed integration packs in this workspace.",
    permission: CONNECTION_READ,
    mutation: false,
    riskTier: "read",
    managedAgentCallable: true,
    personalAiCallable: true,
    input: z.strictObject({}),
    output: z.object({ tools: z.array(ExternalToolDescriptor) }),
    authorize: authorizeExternalToolRead,
    handler: async (_input, ctx) => {
      const service = ports?.get(ExternalToolPort);
      if (!service) {
        return { tools: [] };
      }
      return {
        tools: await service.listEnabledTools(ctx.tx, ctx.organizationId),
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.externalTool.status",
    description:
      "Inspect the status and result of a queued or completed external tool execution.",
    permission: CONNECTION_READ,
    mutation: false,
    riskTier: "read",
    managedAgentCallable: true,
    personalAiCallable: true,
    input: ExternalToolStatusInput,
    output: ExternalToolExecutionView,
    authorize: authorizeExternalToolRead,
    handler: async (input, ctx) => {
      const service = requireExternalToolService(ports);
      const execution = await service.getExecutionStatus(
        ctx.tx,
        ctx.organizationId,
        input.executionId,
      );
      if (!execution) {
        throw new ActionError("NOT_FOUND", "External tool execution not found");
      }
      return execution;
    },
  });

  actions.register("workspace", {
    name: "workspace.externalTool.invoke",
    description:
      "Queue an external write tool execution for an installed integration pack outside the database transaction.",
    permission: CONNECTION_MANAGE,
    mutation: true,
    riskTier: "external_effect",
    governanceCategories: ["external_send"],
    agentInvocable: true,
    managedAgentCallable: true,
    personalAiCallable: true,
    approvalPolicyFacts: async (input, ctx) => {
      const service = ports?.get(ExternalToolPort);
      const tool = service
        ? await service.findTool(
            ctx.tx,
            ctx.organizationId,
            input.appSlug,
            input.toolName,
          )
        : null;
      return tool
        ? {
            installedExternalTool: {
              installationId: tool.appId,
              appSlug: tool.appSlug,
              toolName: tool.toolName,
              schemaHash: tool.pinnedHash ?? null,
            },
          }
        : {};
    },
    input: InvokeExternalToolInput,
    output: InvokeExternalToolResult,
    authorize: authorizeExternalToolInvoke,
    handler: async (input, ctx) => {
      const service = requireExternalToolService(ports);
      const tool = await service.findTool(
        ctx.tx,
        ctx.organizationId,
        input.appSlug,
        input.toolName,
      );
      if (!tool) {
        throw new ActionError(
          "NOT_FOUND",
          `External tool "${input.appSlug}.${input.toolName}" not found or app is disabled`,
        );
      }
      if (tool.requiresReconfirmation) {
        throw new ActionError(
          "CONFLICT",
          `External MCP tool "${input.appSlug}.${input.toolName}" definition changed upstream; a workspace owner must re-confirm it before invocation`,
        );
      }
      const approvalId =
        ctx.approvedBy && ctx.receiptKey?.startsWith("approval:")
          ? ctx.receiptKey.slice("approval:".length)
          : null;
      const execution = await service.enqueueWriteExecutionInTx(
        toExternalAppCtx(ctx),
        {
          appSlug: input.appSlug,
          toolName: input.toolName,
          input: input.input,
          idempotencyKey: ctx.receiptKey ?? randomUUID(),
          approvalId,
        },
      );
      return {
        status: "queued" as const,
        executionId: execution.id,
      };
    },
  });
}
