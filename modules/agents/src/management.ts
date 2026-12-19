import { randomUUID } from "node:crypto";
import { and, eq, desc, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  requireWorkspaceMember,
  validateOutboundUrl,
  type ActionContext,
  type ActionRegistry,
  type DbExecutor,
  type EventBus,
  type PortRegistry,
} from "@owneverything/core";
import {
  AgentConnection,
  SaveAgentConnection,
  AgentConnectionChange,
  AgentBudget,
  ConfigureAgentBudget,
  AgentOperations,
  AgentAttempt,
  ReconcileAgentAttempt,
  AnthropicManagedAgentProviderPort,
  OpenAIManagedAgentProviderPort,
  GoogleManagedAgentProviderPort,
  OpenAICompatibleManagedAgentProviderPort,
  OllamaManagedAgentProviderPort,
} from "@owneverything/contracts";
import {
  connections,
  budgets,
  attempts,
  workerHealth,
} from "./schema.ts";
import {
  credentialKey,
  openCredential,
  sealCredential,
} from "./credentials.ts";
import { AgentManagementChanged } from "./index.ts";
export const monthStart = () =>
  new Date().toISOString().slice(0, 7) + "-01T00:00:00.000Z";
export async function lockManagementTx(tx: DbExecutor, organizationId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["agents.management", organizationId])},0))`,
  );
}
export async function managementLock(c: ActionContext) {
  await lockManagementTx(c.tx, c.organizationId);
}
export async function managementOwner(_: unknown, c: ActionContext) {
  if ((await requireWorkspaceMember(c)) !== "owner")
    throw new ActionError(
      "FORBIDDEN",
      "Workspace owner membership is required",
    );
}
export async function managementWorker(_: unknown, c: ActionContext) {
  if (c.actor.kind !== "service" || c.actor.id !== "agents.worker")
    throw new ActionError(
      "FORBIDDEN",
      "Only the configured agent worker may use this action",
    );
}
export async function connection(id: string, c: ActionContext) {
  const [row] = await c.tx
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.organizationId, c.organizationId),
        eq(connections.id, id),
      ),
    );
  if (!row) throw new ActionError("NOT_FOUND", "Agent connection unavailable");
  return row;
}
export async function workspaceMonthSpend(
  tx: DbExecutor,
  organizationId: string,
) {
  const ledger = await tx
    .select()
    .from(attempts)
    .where(
      and(
        eq(attempts.organizationId, organizationId),
        sql`(${attempts.createdAt} >= ${monthStart()} or ${attempts.status} in ('reserved','uncertain'))`,
      ),
    );
  return summarizeBudgetLedger(ledger);
}
export async function budgetUsage(c: ActionContext) {
  return workspaceMonthSpend(c.tx, c.organizationId);
}
/** Admission uses the exact total; only JSON display totals saturate at the safe integer ceiling. */
export function summarizeBudgetLedger(
  ledger: readonly {
    status: string;
    reservedMicroUsd: number;
    costMicroUsd: number | null;
  }[],
) {
  let spent = 0n,
    held = 0n;
  for (const a of ledger)
    if (a.status === "reserved" || a.status === "uncertain")
      held += BigInt(a.reservedMicroUsd);
    else spent += BigInt(a.costMicroUsd ?? 0);
  const ceiling = BigInt(Number.MAX_SAFE_INTEGER);
  return {
    spentMicroUsd: Number(spent > ceiling ? ceiling : spent),
    heldMicroUsd: Number(held > ceiling ? ceiling : held),
    totalMicroUsd: spent + held,
    totalsCapped: spent > ceiling || held > ceiling,
  };
}
export function estimatedCost(
  input: number,
  output: number,
  inputRate: number,
  outputRate: number,
) {
  const cost =
    (BigInt(input) * BigInt(inputRate) +
      BigInt(output) * BigInt(outputRate) +
      999999n) /
    1000000n;
  if (cost > BigInt(Number.MAX_SAFE_INTEGER))
    throw new ActionError(
      "INVALID_INPUT",
      "Estimated cost exceeds the supported range",
    );
  return Number(cost);
}
export async function managementEvent(
  bus: EventBus,
  c: ActionContext,
  kind: string,
  id: string,
  version: number,
) {
  await bus.publish(
    {
      id: randomUUID(),
      organizationId: c.organizationId,
      aggregateId: id,
      type: AgentManagementChanged.type,
      occurredAt: new Date().toISOString(),
      actor: c.actor,
      payload: { kind, id, version },
    },
    { tx: c.tx },
  );
}
export function installManagement(
  actions: ActionRegistry,
  bus: EventBus,
  ports: PortRegistry,
  encryptionKey?: string,
) {
  const key = encryptionKey ? credentialKey(encryptionKey) : undefined;
  const requireKey = () => {
    if (!key)
      throw new ActionError(
        "INVALID_INPUT",
        "Managed provider encryption is not configured",
      );
    return key;
  };
  actions.register("agents", {
    name: "agents.operations.get",
    description:
      "Inspect owner-only provider, budget and safe worker operations metadata.",
    permission: "agents:manage",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: AgentOperations,
    authorize: managementOwner,
    handler: async (_, c) => {
      const list = await c.tx
        .select()
        .from(connections)
        .where(eq(connections.organizationId, c.organizationId))
        .orderBy(desc(connections.createdAt));
      const [budget] = await c.tx
        .select()
        .from(budgets)
        .where(eq(budgets.organizationId, c.organizationId));
      const ledger = await c.tx
        .select()
        .from(attempts)
        .where(eq(attempts.organizationId, c.organizationId))
        .orderBy(desc(attempts.createdAt))
        .limit(100);
      const unresolved = await c.tx
        .select()
        .from(attempts)
        .where(
          and(
            eq(attempts.organizationId, c.organizationId),
            sql`${attempts.status} in ('reserved','uncertain')`,
          ),
        )
        .orderBy(desc(attempts.createdAt));
      const visibleAttempts = [
        ...new Map([...unresolved, ...ledger].map((a) => [a.id, a])).values(),
      ];
      const [health] = await c.tx
        .select()
        .from(workerHealth)
        .where(eq(workerHealth.organizationId, c.organizationId));
      const usage = await budgetUsage(c);
      return {
        configured: !!key,
        connections: list.map((v) => AgentConnection.parse(v)),
        budget: budget ?? null,
        month: monthStart().slice(0, 7),
        spentMicroUsd: usage.spentMicroUsd,
        heldMicroUsd: usage.heldMicroUsd,
        totalsCapped: usage.totalsCapped,
        attempts: visibleAttempts.map((v) => AgentAttempt.parse(v)),
        worker: health
          ? {
              ...health,
              healthy: Date.parse(health.lastSeenAt) > Date.now() - 90000,
            }
          : null,
        providers: [
          ...(ports.get(AnthropicManagedAgentProviderPort)
            ? ["anthropic" as const]
            : []),
          ...(ports.get(OpenAIManagedAgentProviderPort)
            ? ["openai" as const]
            : []),
          ...(ports.get(GoogleManagedAgentProviderPort)
            ? ["google" as const]
            : []),
          ...(ports.get(OpenAICompatibleManagedAgentProviderPort)
            ? ["openai_compatible" as const]
            : []),
          ...(ports.get(OllamaManagedAgentProviderPort)
            ? ["ollama" as const]
            : []),
        ],
      };
    },
  });
  actions.register("agents", {
    name: "agents.connection.save",
    description:
      "Save or rotate an encrypted provider connection and invalidate previous validation.",
    permission: "agents:manage",
    mutation: true,
    riskTier: "admin",
    automationCallable: false,
    governanceExcluded: true,
    input: SaveAgentConnection,
    output: AgentConnection,
    preValidate: async (i) => {
      const isCustomEndpoint =
        i.provider === "openai_compatible" || i.provider === "ollama";
      if (!isCustomEndpoint || !i.baseUrl?.trim()) return;
      try {
        await validateOutboundUrl(i.baseUrl.trim(), {
          allowLoopbackHttp: true,
          allowPrivateNetwork: true,
          allowHttp: true,
        });
      } catch (err) {
        throw new ActionError(
          "INVALID_INPUT",
          err instanceof Error ? err.message : "Invalid base URL",
        );
      }
    },
    authorize: managementOwner,
    handler: async (i, c) => {
      await managementLock(c);
      if (new Set(i.models.map((m) => m.id)).size !== i.models.length)
        throw new ActionError(
          "INVALID_INPUT",
          "Model identifiers must be unique",
        );
      const isCustomEndpoint =
        i.provider === "openai_compatible" || i.provider === "ollama";
      let normalizedBaseUrl: string | null = null;
      if (isCustomEndpoint) {
        if (!i.baseUrl?.trim()) {
          throw new ActionError(
            "INVALID_INPUT",
            "Base URL is required for OpenAI-compatible and Ollama connections",
          );
        }
        try {
          normalizedBaseUrl = new URL(i.baseUrl.trim())
            .toString()
            .replace(/\/+$/, "");
        } catch (err) {
          throw new ActionError(
            "INVALID_INPUT",
            err instanceof Error ? err.message : "Invalid base URL",
          );
        }
      } else if (i.baseUrl) {
        throw new ActionError(
          "INVALID_INPUT",
          "Base URL is only supported for OpenAI-compatible and Ollama connections",
        );
      }

      const old = i.id ? await connection(i.id, c) : undefined;
      if ((old?.version ?? null) !== i.expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Connection changed; refresh before continuing",
        );
      const requiresApiKey = !isCustomEndpoint;
      if (
        requiresApiKey &&
        !i.apiKey &&
        (!old?.encryptedKey ||
          old.status === "revoked" ||
          old.provider !== i.provider)
      )
        throw new ActionError("INVALID_INPUT", "A provider key is required");

      const id = old?.id ?? randomUUID(),
        version = (old?.version ?? 0) + 1,
        now = new Date().toISOString();
      let encryptedKey: string | null = null;
      if (i.apiKey) {
        const k = requireKey();
        encryptedKey = sealCredential(i.apiKey, k, c.organizationId, id, version);
      } else if (old?.encryptedKey && old.status !== "revoked" && old.provider === i.provider) {
        const k = requireKey();
        let secret: string;
        try {
          secret = openCredential(
            old.encryptedKey,
            k,
            c.organizationId,
            id,
            old.version,
          );
        } catch {
          throw new ActionError(
            "INVALID_INPUT",
            "Stored credential unavailable; supply a new provider key",
          );
        }
        encryptedKey = sealCredential(secret, k, c.organizationId, id, version);
      }
      const values = {
        organizationId: c.organizationId,
        id,
        name: i.name,
        provider: i.provider,
        baseUrl: normalizedBaseUrl,
        models: i.models,
        version,
        status: "unchecked" as const,
        encryptedKey,
        checkedAt: null,
        updatedAt: now,
        leaseToken: null,
        leaseExpiresAt: null,
      };
      const [saved] = old
        ? await c.tx
            .update(connections)
            .set(values)
            .where(
              and(
                eq(connections.organizationId, c.organizationId),
                eq(connections.id, id),
              ),
            )
            .returning()
        : await c.tx
            .insert(connections)
            .values({ ...values, createdAt: now })
            .returning();
      await managementEvent(bus, c, "connection.saved", id, version);
      return AgentConnection.parse(saved);
    },
  });
  for (const command of ["validate", "revoke"] as const)
    actions.register("agents", {
      name: `agents.connection.${command}`,
      description:
        command === "validate"
          ? "Queue non-inference metadata validation outside the transaction."
          : "Revoke a connection and erase its encrypted credential.",
      permission: "agents:manage",
      mutation: true,
    riskTier: "admin",
      input: AgentConnectionChange,
      output: AgentConnection,
      authorize: managementOwner,
      handler: async (i, c) => {
        await managementLock(c);
        const old = await connection(i.id, c);
        if (old.version !== i.expectedVersion)
          throw new ActionError(
            "CONFLICT",
            "Connection changed; refresh before continuing",
          );
        const isCustomEndpoint =
          old.provider === "openai_compatible" || old.provider === "ollama";
        if (command === "validate" && old.encryptedKey) requireKey();
        if (
          command === "validate" &&
          (old.status === "revoked" || (!isCustomEndpoint && !old.encryptedKey))
        )
          throw new ActionError(
            "INVALID_INPUT",
            "Revoked connection requires a new key",
          );
        // Validation does not rotate the credential version; its lease fences stale responses.
        const nextVersion =
          command === "revoke" ? old.version + 1 : old.version;
        const [saved] = await c.tx
          .update(connections)
          .set({
            status: command === "validate" ? "queued" : "revoked",
            version: nextVersion,
            ...(command === "revoke" ? { encryptedKey: null } : {}),
            checkedAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(connections.organizationId, c.organizationId),
              eq(connections.id, old.id),
            ),
          )
          .returning();
        await managementEvent(
          bus,
          c,
          `connection.${command}`,
          old.id,
          nextVersion,
        );
        return AgentConnection.parse(saved);
      },
    });
  actions.register("agents", {
    name: "agents.budget.configure",
    description:
      "Set the monthly estimated spend limit and maximum simultaneous reserved attempts.",
    permission: "agents:manage",
    mutation: true,
    riskTier: "admin",
    governanceCategories: ["spend"],
    input: ConfigureAgentBudget,
    output: AgentBudget,
    authorize: managementOwner,
    handler: async (i, c) => {
      requireKey();
      await managementLock(c);
      const [old] = await c.tx
        .select()
        .from(budgets)
        .where(eq(budgets.organizationId, c.organizationId));
      if ((old?.version ?? null) !== i.expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Budget changed; refresh before continuing",
        );
      const values = {
        organizationId: c.organizationId,
        monthlyMicroUsd: i.monthlyMicroUsd,
        maxConcurrent: i.maxConcurrent,
        version: (old?.version ?? 0) + 1,
      };
      const [saved] = old
        ? await c.tx
            .update(budgets)
            .set(values)
            .where(eq(budgets.organizationId, c.organizationId))
            .returning()
        : await c.tx.insert(budgets).values(values).returning();
      await managementEvent(
        bus,
        c,
        "budget.configured",
        c.organizationId,
        values.version,
      );
      return saved;
    },
  });
  actions.register("agents", {
    name: "agents.attempt.reconcile",
    description:
      "Reconcile an uncertain attempt with owner-confirmed usage and cost.",
    permission: "agents:manage",
    mutation: true,
    riskTier: "admin",
    input: ReconcileAgentAttempt,
    output: AgentAttempt,
    authorize: managementOwner,
    handler: async (i, c) => {
      await managementLock(c);
      const [old] = await c.tx
        .select()
        .from(attempts)
        .where(
          and(
            eq(attempts.organizationId, c.organizationId),
            eq(attempts.id, i.id),
          ),
        );
      if (!old) throw new ActionError("NOT_FOUND", "Attempt unavailable");
      if (old.version !== i.expectedVersion || old.status !== "uncertain")
        throw new ActionError(
          "CONFLICT",
          "Only the current uncertain attempt may be reconciled",
        );
      if (old.leaseExpiresAt > new Date().toISOString())
        throw new ActionError(
          "CONFLICT",
          "Wait for the provider lease to expire before reconciling",
        );
      const [saved] = await c.tx
        .update(attempts)
        .set({
          status: "reconciled",
          version: old.version + 1,
          inputTokens: i.inputTokens,
          outputTokens: i.outputTokens,
          costMicroUsd: i.costMicroUsd,
          outcome: "Owner confirmed usage and cost",
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(attempts.organizationId, c.organizationId),
            eq(attempts.id, i.id),
          ),
        )
        .returning();
      await managementEvent(
        bus,
        c,
        "attempt.reconciled",
        old.id,
        old.version + 1,
      );
      return AgentAttempt.parse(saved);
    },
  });
}
