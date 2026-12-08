import { z } from "zod";

export const AgentProvider = z.enum([
  "anthropic",
  "openai",
  "google",
  "openai_compatible",
  "ollama",
]);
export type AgentProvider = z.infer<typeof AgentProvider>;

export const AgentModel = z.strictObject({
  id: z.string().trim().min(1).max(120),
  inputMicroUsdPerMillion: z.number().int().min(0).max(1_000_000_000),
  outputMicroUsdPerMillion: z.number().int().min(0).max(1_000_000_000),
});
export const AgentConnection = z.object({
  id: z.uuid(),
  name: z.string(),
  provider: AgentProvider,
  baseUrl: z.string().nullable().default(null),
  models: z.array(AgentModel),
  version: z.number().int().positive(),
  status: z.enum([
    "unchecked",
    "queued",
    "checking",
    "validated",
    "invalid",
    "revoked",
  ]),
  checkedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const SaveAgentConnection = z.strictObject({
  id: z.uuid().nullable(),
  expectedVersion: z.number().int().positive().nullable(),
  name: z.string().trim().min(1).max(120),
  provider: AgentProvider,
  baseUrl: z.string().trim().url().max(500).nullable().optional(),
  apiKey: z.string().trim().min(1).max(4096).optional(),
  models: z.array(AgentModel).min(1).max(20),
});
export const AgentConnectionChange = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const AgentBudget = z.object({
  monthlyMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  maxConcurrent: z.number().int().min(1).max(20),
  version: z.number().int().positive(),
});
export const ConfigureAgentBudget = AgentBudget.omit({ version: true })
  .extend({ expectedVersion: z.number().int().positive().nullable() })
  .strict();
export const AgentAttempt = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  projectId: z.uuid().nullable(),
  agentId: z.string().nullable().optional(),
  runnerKind: z.enum(["builtin", "webhook", "cli"]).nullable().optional(),
  provider: AgentProvider,
  connectionId: z.uuid(),
  connectionVersion: z.number().int().positive(),
  model: z.string(),
  status: z.enum(["reserved", "settled", "uncertain", "reconciled"]),
  version: z.number().int().positive(),
  leaseExpiresAt: z.string(),
  reservedMicroUsd: z.number().int().nonnegative(),
  costMicroUsd: z.number().int().nonnegative().nullable(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  outcome: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const ReconcileAgentAttempt = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  inputTokens: z.number().int().min(0).max(100_000_000),
  outputTokens: z.number().int().min(0).max(100_000_000),
  costMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export const AgentOperations = z.object({
  configured: z.boolean(),
  connections: z.array(AgentConnection),
  budget: AgentBudget.nullable(),
  month: z.string(),
  spentMicroUsd: z.number(),
  heldMicroUsd: z.number(),
  totalsCapped: z.boolean().default(false),
  attempts: z.array(AgentAttempt),
  worker: z
    .object({
      lastSeenAt: z.string(),
      workerId: z.string(),
      healthy: z.boolean(),
    })
    .nullable(),
  providers: z.array(AgentProvider),
});
