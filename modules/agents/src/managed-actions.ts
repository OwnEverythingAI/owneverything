import { randomUUID } from "node:crypto";
import { and, eq, asc, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type ActionContext,
  type ActionRegistry,
  type EventBus,
  type PortRegistry,
} from "@owneverything/core";
import {
  AgentProvider,
  AnthropicManagedAgentProviderPort,
  GoogleManagedAgentProviderPort,
  OllamaManagedAgentProviderPort,
  OpenAICompatibleManagedAgentProviderPort,
  OpenAIManagedAgentProviderPort,
} from "@owneverything/contracts";
import { attempts, connections, workerHealth } from "./schema.ts";
import {
  managementLock,
  managementWorker,
  connection,
  managementEvent,
} from "./management.ts";

export const ValidationClaim = z.object({
  id: z.uuid(),
  version: z.number(),
  leaseToken: z.uuid(),
  provider: AgentProvider,
  baseUrl: z.string().nullable(),
  models: z.array(z.string()),
});

export function installManagedActions(
  actions: ActionRegistry,
  bus: EventBus,
  ports: PortRegistry,
  keyConfigured: boolean,
) {
  const now = () => new Date().toISOString();
  const providerReady = (provider: string) =>
    provider === "anthropic"
      ? !!ports.get(AnthropicManagedAgentProviderPort)
      : provider === "openai"
        ? !!ports.get(OpenAIManagedAgentProviderPort)
        : provider === "google"
          ? !!ports.get(GoogleManagedAgentProviderPort)
          : provider === "openai_compatible"
            ? !!ports.get(OpenAICompatibleManagedAgentProviderPort)
            : !!ports.get(OllamaManagedAgentProviderPort);

  async function expire(c: ActionContext) {
    const expired = await c.tx
      .select()
      .from(attempts)
      .where(
        and(
          eq(attempts.organizationId, c.organizationId),
          eq(attempts.status, "reserved"),
          sql`${attempts.leaseExpiresAt} < ${now()}`,
        ),
      );
    for (const a of expired) {
      await c.tx
        .update(attempts)
        .set({
          status: "uncertain",
          version: a.version + 1,
          outcome:
            "Worker lease expired; confirm provider usage before retrying",
          updatedAt: now(),
        })
        .where(
          and(
            eq(attempts.organizationId, c.organizationId),
            eq(attempts.id, a.id),
          ),
        );
      await managementEvent(bus, c, "attempt.uncertain", a.id, a.version + 1);
    }
  }

  actions.register("agents", {
    name: "agents.managed.pending",
    description:
      "Check queued work and heartbeat age without creating idle receipts.",
    permission: "agents:run",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({}),
    output: z.object({
      validation: z.boolean(),
      heartbeat: z.boolean(),
    }),
    authorize: managementWorker,
    handler: async (_, c) => {
      const [health] = await c.tx
        .select()
        .from(workerHealth)
        .where(eq(workerHealth.organizationId, c.organizationId));
      const validation = await c.tx
        .select({
          id: connections.id,
          provider: connections.provider,
          status: connections.status,
          encryptedKey: connections.encryptedKey,
        })
        .from(connections)
        .where(
          and(
            eq(connections.organizationId, c.organizationId),
            sql`(${connections.status} = 'queued' or (${connections.status} = 'checking' and ${connections.leaseExpiresAt} < ${now()}))`,
          ),
        );
      return {
        validation: validation.some(
          (v) =>
            (keyConfigured || !v.encryptedKey) &&
            (v.status === "checking" || providerReady(v.provider)),
        ),
        heartbeat:
          !health || Date.parse(health.lastSeenAt) < Date.now() - 30000,
      };
    },
  });

  actions.register("agents", {
    name: "agents.managed.heartbeat",
    description: "Record the managed worker heartbeat.",
    permission: "agents:run",
    mutation: true,
    riskTier: "admin",
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({ workerId: z.string().min(1).max(120) }),
    output: z.boolean(),
    authorize: managementWorker,
    handler: async (i, c) => {
      await c.tx
        .insert(workerHealth)
        .values({
          organizationId: c.organizationId,
          workerId: i.workerId,
          lastSeenAt: now(),
        })
        .onConflictDoUpdate({
          target: workerHealth.organizationId,
          set: { workerId: i.workerId, lastSeenAt: now() },
        });
      return true;
    },
  });

  actions.register("agents", {
    name: "agents.managed.validationClaim",
    description: "Claim a queued provider model-metadata validation.",
    permission: "agents:run",
    mutation: true,
    riskTier: "admin",
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({}),
    output: ValidationClaim.or(z.literal(false)),
    authorize: managementWorker,
    handler: async (_, c) => {
      await managementLock(c);
      await c.tx
        .update(connections)
        .set({
          status: "invalid",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now(),
        })
        .where(
          and(
            eq(connections.organizationId, c.organizationId),
            eq(connections.status, "checking"),
            sql`${connections.leaseExpiresAt} < ${now()}`,
          ),
        );
      const list = await c.tx
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.organizationId, c.organizationId),
            eq(connections.status, "queued"),
          ),
        )
        .orderBy(asc(connections.updatedAt));
      const row = list.find(
        (v) => (keyConfigured || !v.encryptedKey) && providerReady(v.provider),
      );
      if (!row) return false;
      const leaseToken = randomUUID();
      await c.tx
        .update(connections)
        .set({
          status: "checking",
          leaseToken,
          leaseExpiresAt: new Date(Date.now() + 120000).toISOString(),
          updatedAt: now(),
        })
        .where(
          and(
            eq(connections.organizationId, c.organizationId),
            eq(connections.id, row.id),
          ),
        );
      return {
        id: row.id,
        version: row.version,
        leaseToken,
        provider: row.provider,
        baseUrl: row.baseUrl ?? null,
        models: row.models.map((m) => m.id),
      };
    },
  });

  actions.register("agents", {
    name: "agents.managed.validationFinish",
    description: "Store a sanitized model-metadata validation outcome.",
    permission: "agents:run",
    mutation: true,
    riskTier: "admin",
    automationCallable: false,
    governanceExcluded: true,
    input: ValidationClaim.pick({ id: true, version: true, leaseToken: true })
      .extend({ valid: z.boolean() })
      .strict(),
    output: z.boolean(),
    authorize: managementWorker,
    handler: async (i, c) => {
      await managementLock(c);
      const old = await connection(i.id, c);
      if (
        old.version !== i.version ||
        old.leaseToken !== i.leaseToken ||
        old.status !== "checking"
      )
        return false;
      const valid =
        i.valid && !!old.leaseExpiresAt && old.leaseExpiresAt > now();
      await c.tx
        .update(connections)
        .set({
          status: valid ? "validated" : "invalid",
          checkedAt: now(),
          updatedAt: now(),
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(
          and(
            eq(connections.organizationId, c.organizationId),
            eq(connections.id, i.id),
          ),
        );
      await managementEvent(
        bus,
        c,
        valid ? "connection.validated" : "connection.invalid",
        old.id,
        old.version,
      );
      return valid;
    },
  });

  return { expire, providerReady };
}
