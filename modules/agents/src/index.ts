import {
  AgentActionRateLimitPort,
  BuiltinAgentRunnerPort,
  CliAgentRunnerPort,
  PLUGIN_API_VERSION,
  WebhookAgentRunnerPort,
  agentRunnerEvents,
  defineEvent,
  type EventDefinition,
  type PluginManifest,
} from "@owneverything/contracts";
import { z } from "zod";

export const AgentManagementChanged = defineEvent(
  "agents.management.changed",
  z.object({
    kind: z.string(),
    id: z.string(),
    version: z.number().int().positive(),
  }),
);
export const events: readonly EventDefinition[] = [
  AgentManagementChanged,
  ...agentRunnerEvents,
];
export const manifest: PluginManifest = {
  name: "agents",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Managed provider connections, usage budgets, attempt reconciliation, unified agent runners, triggers, and role templates.",
  entities: [],
  publishes: [
    AgentManagementChanged.type,
    ...agentRunnerEvents.map((e) => e.type),
  ],
  subscribes: ["*"],
  actions: [
    "agents.operations.get",
    "agents.connection.save",
    "agents.connection.validate",
    "agents.connection.revoke",
    "agents.budget.configure",
    "agents.attempt.reconcile",
    "agents.managed.pending",
    "agents.managed.heartbeat",
    "agents.managed.validationClaim",
    "agents.managed.validationFinish",
    "agents.template.list",
    "agents.template.instantiate",
    "agents.profile.list",
    "agents.profile.get",
    "agents.profile.save",
    "agents.agent.pause",
    "agents.agent.resume",
    "agents.run.trigger",
    "agents.run.list",
    "agents.run.get",
    "agents.run.cancel",
    "agents.run.complete",
    "agents.paired.claimRun",
    "agents.paired.renewRunLease",
    "agents.paired.reportRun",
    "agents.worker.enqueueFromEvent",
    "agents.worker.tickHeartbeats",
    "agents.worker.sweepExpiredRuns",
    "agents.worker.claimRun",
    "agents.worker.reserveAttempt",
    "agents.worker.settleAttempt",
    "agents.worker.finishRun",
  ],
  permissions: ["agents:run", "agents:report", "agents:manage", "agents:paired"],
  provides: [
    AgentActionRateLimitPort.key,
    BuiltinAgentRunnerPort.key,
    WebhookAgentRunnerPort.key,
    CliAgentRunnerPort.key,
  ],
};
