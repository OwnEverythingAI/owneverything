import { z } from "zod";
import { and, eq } from "drizzle-orm";
import {
  AgentIdentity,
  AgentProfile,
  AgentRoleTemplate,
  AgentRoleTemplateId,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  InstantiateRoleTemplate,
} from "@owneverything/contracts";
import {
  ActionError,
  validateOutboundUrl,
  type ActionContext,
  type ActionRegistry,
  type EventBus,
} from "@owneverything/core";
import { connections, profiles } from "./schema.ts";
import { managementLock, managementOwner } from "./management.ts";
import {
  computeNextHeartbeat,
  prepareWebhookSecret,
  profileView,
  type RunInstallOptions,
} from "./runs.ts";

export const AGENT_ROLE_TEMPLATES: readonly z.infer<typeof AgentRoleTemplate>[] = [
  {
    id: "onboarding-coordinator",
    name: "Onboarding Coordinator",
    description:
      "Coordinates new customer onboarding across CRM deals, projects, docs, messaging channels, and draft welcome emails.",
    defaultSlug: "onboarding-coordinator",
    suggestedApps: ["projects", "documents", "memory", "crm", "messaging", "inbox"],
    defaultRunnerKind: "builtin",
    systemInstructions:
      "You are the workspace Onboarding Coordinator. When a deal is won or an owner asks you to onboard a customer, inspect the deal/company context and query shared business memory via memory.entry.search, create structured onboarding tasks in the granted project, draft onboarding notes in the granted document space, capture durable customer learnings or playbooks via memory.entry.create / memory.entry.update, post internal handoff updates to granted channels, and queue any external customer welcome email via inbox.reply.approve for human approval.",
    defaultTriggers: [
      { kind: "event", pattern: "crm.deal.won", enabled: true },
      { kind: "mention", enabled: true },
    ],
    permissions: [
      "project:read",
      "project:write",
      "documents:read",
      "documents:write",
      "memory:read",
      "memory:write",
      "customer:read",
      "deal:read",
      "messaging:read",
      "messaging:write",
      "inbox:read",
      "inbox:send",
    ],
    allowedActions: [
      "projects.project.get",
      "projects.task.list",
      "projects.task.get",
      "projects.task.create",
      "projects.task.update",
      "documents.space.access",
      "documents.document.list",
      "documents.document.get",
      "documents.document.create",
      "memory.*",
      "crm.company.list",
      "crm.deal.list",
      "messaging.channel.get",
      "messaging.message.list",
      "messaging.message.send",
      "inbox.thread.list",
      "inbox.thread.get",
      "inbox.reply.save",
      "inbox.reply.approve",
    ],
    autonomyPolicy: {
      ...DEFAULT_AGENT_AUTONOMY_POLICY,
      read: "auto",
      internal_write: "auto",
      external_effect: "approve",
      admin: "deny",
    },
    memoryScopes: ["workspace", "customer", "project"],
    budgets: {
      monthlyMicroUsdCap: 25_000_000,
      maxConcurrentRuns: 2,
      maxRunsPerHour: 20,
      maxActionsPerRun: 25,
      maxActionsPerHour: 150,
    },
  },
  {
    id: "support-triager",
    name: "Support Triager",
    description:
      "Triages incoming support tickets and email threads, updates internal notes and status, and queues customer replies for human review.",
    defaultSlug: "support-triager",
    suggestedApps: ["support", "inbox", "memory", "projects", "crm"],
    defaultRunnerKind: "builtin",
    systemInstructions:
      "You are the workspace Support Triager. Inspect new support tickets and inbox threads, cross-check shared business memory (memory.entry.search) and customer records, categorize severity/priority, record internal triage notes, persist verified troubleshooting playbooks or customer facts via memory.entry.create / memory.entry.update, escalate engineering bugs as tasks when needed, and draft customer responses through inbox.reply.approve so a human reviews every external message.",
    defaultTriggers: [
      { kind: "event", pattern: "support.ticket.created", enabled: true },
      { kind: "event", pattern: "inbox.*", enabled: true },
      { kind: "mention", enabled: true },
    ],
    permissions: [
      "support:read",
      "support:write",
      "inbox:read",
      "inbox:write",
      "inbox:send",
      "memory:read",
      "memory:write",
      "project:read",
      "project:write",
      "customer:read",
    ],
    allowedActions: [
      "support.desk.get",
      "support.ticket.list",
      "support.ticket.get",
      "support.ticket.update",
      "support.ticket.relations",
      "support.ticket.recordReply",
      "support.note.list",
      "support.note.create",
      "support.cannedReply.list",
      "support.cannedReply.render",
      "inbox.thread.list",
      "inbox.thread.get",
      "inbox.thread.update",
      "inbox.thread.createTicket",
      "inbox.reply.save",
      "inbox.reply.approve",
      "projects.task.create",
      "crm.company.list",
      "memory.*",
    ],
    autonomyPolicy: {
      ...DEFAULT_AGENT_AUTONOMY_POLICY,
      read: "auto",
      internal_write: "auto",
      external_effect: "approve",
      admin: "deny",
    },
    memoryScopes: ["workspace", "customer"],
    budgets: {
      monthlyMicroUsdCap: 25_000_000,
      maxConcurrentRuns: 3,
      maxRunsPerHour: 40,
      maxActionsPerRun: 20,
      maxActionsPerHour: 200,
    },
  },
  {
    id: "engineering-pm",
    name: "Engineering PM",
    description:
      "Tracks projects, GitHub pull requests, and ops alerts, updates tasks, and runs periodic status heartbeats.",
    defaultSlug: "engineering-pm",
    suggestedApps: ["projects", "documents", "memory", "github", "ops"],
    defaultRunnerKind: "builtin",
    systemInstructions:
      "You are the workspace Engineering PM. Monitor GitHub activity, ops alerts, and project tasks. Search prior engineering context with memory.entry.search, keep task statuses and priorities accurate, create follow-up tasks for regressions or alerts, summarize engineering state in granted document spaces, and capture durable technical decisions and learnings in shared business memory via memory.entry.create and memory.entry.update.",
    defaultTriggers: [
      { kind: "event", pattern: "github.*", enabled: true },
      { kind: "event", pattern: "ops.alert.*", enabled: true },
      {
        kind: "heartbeat",
        intervalMinutes: 60,
        prompt:
          "Review open tasks, recent GitHub items, and active ops alerts. Update stale tasks and summarize any blockers.",
        enabled: true,
      },
      { kind: "mention", enabled: true },
    ],
    permissions: [
      "project:read",
      "project:write",
      "documents:read",
      "documents:write",
      "memory:read",
      "memory:write",
      "github:read",
      "ops:read",
    ],
    allowedActions: [
      "projects.project.get",
      "projects.task.list",
      "projects.task.get",
      "projects.task.search",
      "projects.task.activity",
      "projects.task.relations",
      "projects.task.create",
      "projects.task.update",
      "projects.workflow.get",
      "projects.label.list",
      "documents.space.access",
      "documents.document.list",
      "documents.document.get",
      "documents.document.create",
      "github.repository.list",
      "github.item.list",
      "github.item.get",
      "github.item.linked",
      "github.item.summary",
      "ops.source.list",
      "ops.alert.list",
      "ops.alert.get",
      "ops.alert.summary",
      "memory.*",
    ],
    autonomyPolicy: {
      ...DEFAULT_AGENT_AUTONOMY_POLICY,
      read: "auto",
      internal_write: "auto",
      external_effect: "approve",
      admin: "deny",
    },
    memoryScopes: ["workspace", "project"],
    budgets: {
      monthlyMicroUsdCap: 30_000_000,
      maxConcurrentRuns: 2,
      maxRunsPerHour: 20,
      maxActionsPerRun: 30,
      maxActionsPerHour: 180,
    },
  },
  {
    id: "sales-crm-assistant",
    name: "Sales/CRM Assistant",
    description:
      "Keeps CRM companies, contacts, and deals current, prepares meeting notes, and queues prospect emails for approval.",
    defaultSlug: "sales-crm-assistant",
    suggestedApps: ["crm", "documents", "inbox", "memory"],
    defaultRunnerKind: "builtin",
    systemInstructions:
      "You are the workspace Sales/CRM Assistant. Keep CRM companies, contacts, and deals accurate and up to date, search customer context via memory.entry.search, record verified customer facts and deal learnings via memory.entry.create / memory.entry.update, prepare call briefs in granted document spaces, and draft prospect emails via inbox.reply.approve for human approval.",
    defaultTriggers: [
      { kind: "event", pattern: "crm.*", enabled: true },
      { kind: "mention", enabled: true },
    ],
    permissions: [
      "customer:read",
      "customer:write",
      "person:read",
      "person:write",
      "deal:read",
      "deal:write",
      "documents:read",
      "documents:write",
      "inbox:read",
      "inbox:send",
      "memory:read",
      "memory:write",
    ],
    allowedActions: [
      "crm.company.list",
      "crm.company.create",
      "crm.company.update",
      "crm.contact.list",
      "crm.contact.create",
      "crm.contact.update",
      "crm.deal.list",
      "crm.deal.create",
      "crm.deal.update",
      "documents.space.access",
      "documents.document.list",
      "documents.document.get",
      "documents.document.create",
      "inbox.thread.list",
      "inbox.thread.get",
      "inbox.reply.save",
      "inbox.reply.approve",
      "memory.*",
    ],
    autonomyPolicy: {
      ...DEFAULT_AGENT_AUTONOMY_POLICY,
      read: "auto",
      internal_write: "auto",
      external_effect: "approve",
      admin: "deny",
    },
    memoryScopes: ["workspace", "customer"],
    budgets: {
      monthlyMicroUsdCap: 25_000_000,
      maxConcurrentRuns: 2,
      maxRunsPerHour: 30,
      maxActionsPerRun: 25,
      maxActionsPerHour: 150,
    },
  },
];

export function getRoleTemplate(id: z.infer<typeof AgentRoleTemplateId>) {
  return AGENT_ROLE_TEMPLATES.find((t) => t.id === id);
}

export function installTemplateActions(
  actions: ActionRegistry,
  _bus: EventBus,
  options: RunInstallOptions,
) {
  actions.register("agents", {
    name: "agents.template.list",
    description: "List built-in data-driven agent role templates.",
    permission: "agents:manage",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: z.array(AgentRoleTemplate),
    authorize: managementOwner,
    handler: async () => AGENT_ROLE_TEMPLATES.map((t) => AgentRoleTemplate.parse(t)),
  });

  actions.register("agents", {
    name: "agents.template.instantiate",
    description:
      "Create a managed agent identity and runtime profile from a starter role template.",
    permission: "agents:manage",
    mutation: true,
    riskTier: "admin",
    automationCallable: false,
    governanceExcluded: true,
    input: InstantiateRoleTemplate,
    output: z.object({
      identity: AgentIdentity,
      profile: AgentProfile,
    }),
    preValidate: async (i) => {
      if (!i.webhookConfig?.url) return;
      try {
        await validateOutboundUrl(i.webhookConfig.url, {
          allowLoopbackHttp: true,
          allowPrivateNetwork: true,
          allowHttp: true,
        });
      } catch (err) {
        throw new ActionError(
          "INVALID_INPUT",
          err instanceof Error ? err.message : "Invalid webhook URL",
        );
      }
    },
    authorize: managementOwner,
    handler: async (i, c) => {
      await managementLock(c);
      const template = getRoleTemplate(i.templateId);
      if (!template) {
        throw new ActionError("NOT_FOUND", `Unknown role template: ${i.templateId}`);
      }
      const agentId = i.agentId ?? `agent:${template.defaultSlug}`;
      const name = i.name ?? template.name;
      const runnerKind = i.runnerKind ?? template.defaultRunnerKind;

      if (i.connectionId) {
        const [conn] = await c.tx
          .select({ id: connections.id, status: connections.status })
          .from(connections)
          .where(
            and(
              eq(connections.organizationId, c.organizationId),
              eq(connections.id, i.connectionId),
            ),
          );
        if (!conn || conn.status === "revoked") {
          throw new ActionError("INVALID_INPUT", "Selected connection is unavailable");
        }
      }

      let identity = AgentIdentity.parse(
        await actions.invoke(
          "workspace.agent.register",
          {
            agentId,
            name,
            description: template.description,
            responsibleUserId: i.responsibleUserId,
            autonomyPolicy: template.autonomyPolicy,
          },
          c,
        ),
      );

      if (i.grants) {
        identity = AgentIdentity.parse(
          await actions.invoke(
            "workspace.agent.setGrants",
            {
              agentId,
              expectedVersion: identity.version,
              grants: i.grants,
            },
            c,
          ),
        );
      }

      const nowIso = new Date().toISOString();
      const encryptedWebhookSecret = i.webhookConfig?.secret
        ? prepareWebhookSecret(
            i.webhookConfig.secret,
            options.encryptionKey,
            c.organizationId,
            agentId,
            1,
          )
        : null;

      const webhookConfigJson = i.webhookConfig
        ? { url: i.webhookConfig.url, timeoutMs: i.webhookConfig.timeoutMs }
        : null;

      const nextHeartbeatAt = computeNextHeartbeat(
        template.defaultTriggers,
        new Date(),
      );

      const [savedProfile] = await c.tx
        .insert(profiles)
        .values({
          organizationId: c.organizationId,
          agentId,
          runnerKind,
          roleTemplateId: template.id,
          connectionId: i.connectionId ?? null,
          model: i.model ?? null,
          systemInstructions: template.systemInstructions,
          triggersJson: [...template.defaultTriggers],
          memoryScopesJson: [...template.memoryScopes],
          allowedActionsJson: [...template.allowedActions],
          permissionsJson: [...template.permissions],
          allowWebFetch: true,
          webhookConfigJson,
          encryptedWebhookSecret,
          cliConfigJson: i.cliConfig
            ? {
                preset: i.cliConfig.preset,
                workingDir: i.cliConfig.workingDir ?? null,
                timeoutMs: i.cliConfig.timeoutMs,
              }
            : null,
          monthlyMicroUsdCap: template.budgets.monthlyMicroUsdCap,
          maxConcurrentRuns: template.budgets.maxConcurrentRuns,
          maxRunsPerHour: template.budgets.maxRunsPerHour,
          maxActionsPerRun: template.budgets.maxActionsPerRun,
          maxActionsPerHour: template.budgets.maxActionsPerHour,
          pausedAt: null,
          pausedReason: null,
          lastHeartbeatAt: null,
          nextHeartbeatAt,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .returning();

      return {
        identity,
        profile: profileView(savedProfile!),
      };
    },
  });
}
