import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  AgentAttempt,
  AgentConnection,
  AgentOperations,
  AnthropicManagedAgentProviderPort,
  type ManagedAgentProvider,
} from "@owneverything/contracts";
import { actionReceipts, type ServerPlugin } from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import { createAgentsServerPlugin } from "@owneverything/mod-agents/server";
import { runManagedAgentOnce } from "@owneverything/mod-agents/worker";
import {
  createTestPlatform,
  createMember,
  call,
  skipWithoutDatabase,
} from "@owneverything/testing";
import {
  attempts,
  connections,
  workerHealth,
} from "../../../../modules/agents/src/schema.ts";

const skip = skipWithoutDatabase();
const key = randomBytes(32).toString("base64");
const secret = "provider-key-do-not-persist";
const model = {
  id: "allowed-model",
  inputMicroUsdPerMillion: 2_000_000,
  outputMicroUsdPerMillion: 4_000_000,
};

async function fixture(
  provider: ManagedAgentProvider = {
    validate: async () => {},
  },
  withKey = true,
) {
  const adapter: ServerPlugin = {
    manifest: {
      name: "managed-test-provider",
      version: "1.0.0",
      apiVersion: "^0.5.0",
      description: "Test adapter",
      entities: [],
      actions: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      provides: [AnthropicManagedAgentProviderPort.key],
    },
    install({ ports }) {
      ports.provide(
        "managed-test-provider",
        AnthropicManagedAgentProviderPort,
        provider,
      );
    },
  };
  const f = await createTestPlatform({
    plugins: [
      ...corePlugins,
      createAgentsServerPlugin(withKey ? { encryptionKey: key } : {}),
      adapter,
    ],
  });
  const owner = await createMember(f.platform, f.organizationId, "owner");
  const execute = call(f.platform, owner.principal);
  const operations = async () =>
    AgentOperations.parse(await execute("agents.operations.get", {}));
  const connection = AgentConnection.parse(
    await execute("agents.connection.save", {
      id: null,
      expectedVersion: null,
      name: "Primary",
      provider: "anthropic",
      apiKey: secret,
      models: [model],
    }),
  );
  const tick = () => runManagedAgentOnce(f.platform, f.organizationId, key);
  async function validate() {
    await execute("agents.connection.validate", {
      id: connection.id,
      expectedVersion: connection.version,
    });
    await tick();
    assert.equal((await operations()).connections[0]!.status, "validated");
  }
  await execute("agents.budget.configure", {
    monthlyMicroUsd: 1_000_000,
    maxConcurrent: 2,
    expectedVersion: null,
  });
  return {
    ...f,
    owner,
    execute,
    operations,
    connection,
    tick,
    validate,
  };
}

test(
  "encrypted connection actions redact secrets, enforce workspace ownership and versions, and revoke erases ciphertext",
  skip,
  async () => {
    const f = await fixture();
    try {
      const [stored] = await f.platform.db
        .select()
        .from(connections)
        .where(eq(connections.organizationId, f.organizationId));
      assert.ok(stored?.encryptedKey);
      assert.doesNotMatch(JSON.stringify(stored), new RegExp(secret));
      await f.validate();
      const ops = await f.operations();
      assert.doesNotMatch(
        JSON.stringify(ops),
        /encryptedKey|leaseToken|provider-key/,
      );
      assert.equal(ops.worker?.healthy, true);
      const editor = await createMember(f.platform, f.organizationId, "editor");
      await assert.rejects(
        call(f.platform, {
          ...editor.principal,
          permissions: ["agents:manage"],
        })("agents.operations.get", {}),
        /owner/i,
      );
      const outsider = await createMember(f.platform, randomUUID(), "owner");
      await assert.rejects(
        call(f.platform, outsider.principal)("agents.connection.revoke", {
          id: f.connection.id,
          expectedVersion: 1,
        }),
        /unavailable/i,
      );
      const saved = AgentConnection.parse(
        await f.execute("agents.connection.save", {
          id: f.connection.id,
          expectedVersion: 1,
          name: "Updated",
          provider: "anthropic",
          models: [model],
        }),
      );
      assert.equal(saved.version, 2);
      assert.equal(saved.status, "unchecked");
      await assert.rejects(
        f.execute("agents.connection.revoke", {
          id: saved.id,
          expectedVersion: 1,
        }),
        /changed/,
      );
      await f.execute("agents.connection.revoke", {
        id: saved.id,
        expectedVersion: 2,
      });
      const [revoked] = await f.platform.db
        .select()
        .from(connections)
        .where(eq(connections.organizationId, f.organizationId));
      assert.equal(revoked?.encryptedKey, null);
      const receipts = await f.platform.db
        .select()
        .from(actionReceipts)
        .where(eq(actionReceipts.organizationId, f.organizationId));
      assert.doesNotMatch(JSON.stringify(receipts), new RegExp(secret));
    } finally {
      await f.close();
    }
  },
);

test(
  "validation errors remain sanitized and unavailable deployment encryption fails closed",
  skip,
  async () => {
    const f = await fixture({
      validate: async () => {
        throw new Error(secret);
      },
    });
    try {
      await f.execute("agents.connection.validate", {
        id: f.connection.id,
        expectedVersion: 1,
      });
      assert.equal(await f.tick(), true);
      assert.equal((await f.operations()).connections[0]!.status, "invalid");
      assert.doesNotMatch(
        JSON.stringify(await f.operations()),
        new RegExp(secret),
      );
    } finally {
      await f.close();
    }
    const g = await createTestPlatform({
      organizationId: f.organizationId,
      plugins: [...corePlugins, createAgentsServerPlugin()],
    });
    try {
      const owner = await createMember(g.platform, g.organizationId, "owner");
      const execute = call(g.platform, owner.principal);
      assert.equal(
        AgentOperations.parse(await execute("agents.operations.get", {}))
          .configured,
        false,
      );
      const revoked = AgentConnection.parse(
        await execute("agents.connection.revoke", {
          id: f.connection.id,
          expectedVersion: 1,
        }),
      );
      assert.equal(revoked.status, "revoked");
      await assert.rejects(
        execute("agents.connection.save", {
          id: null,
          expectedVersion: null,
          name: "Missing deployment key",
          provider: "anthropic",
          apiKey: secret,
          models: [model],
        }),
        /encryption is not configured/,
      );
    } finally {
      await g.close();
    }
  },
);

test(
  "budget usage tracks settled and held attempts, enforces lease expiry on reconciliation, and preserves stale worker health detection",
  skip,
  async () => {
    const f = await fixture();
    try {
      await f.validate();
      const now = new Date().toISOString();
      const uncertainId = randomUUID();
      const futureLease = new Date(Date.now() + 120_000).toISOString();
      await f.platform.db.insert(attempts).values([
        {
          organizationId: f.organizationId,
          id: randomUUID(),
          runId: randomUUID(),
          projectId: randomUUID(),
          provider: "anthropic",
          connectionId: f.connection.id,
          connectionVersion: f.connection.version,
          model: model.id,
          inputRate: model.inputMicroUsdPerMillion,
          outputRate: model.outputMicroUsdPerMillion,
          status: "settled",
          reservedMicroUsd: 216384,
          costMicroUsd: 280,
          inputTokens: 100,
          outputTokens: 20,
          outcome: "Provider response received",
          createdAt: now,
          updatedAt: now,
          leaseToken: randomUUID(),
          leaseExpiresAt: now,
        },
        {
          organizationId: f.organizationId,
          id: uncertainId,
          runId: randomUUID(),
          projectId: randomUUID(),
          provider: "anthropic",
          connectionId: f.connection.id,
          connectionVersion: f.connection.version,
          model: model.id,
          inputRate: model.inputMicroUsdPerMillion,
          outputRate: model.outputMicroUsdPerMillion,
          status: "uncertain",
          reservedMicroUsd: 216384,
          costMicroUsd: null,
          inputTokens: null,
          outputTokens: null,
          outcome: "Worker lease expired; confirm provider usage before retrying",
          createdAt: "2000-01-01T00:00:00.000Z",
          updatedAt: now,
          leaseToken: randomUUID(),
          leaseExpiresAt: futureLease,
        },
      ]);

      let ops = await f.operations();
      assert.equal(ops.spentMicroUsd, 280);
      assert.equal(ops.heldMicroUsd, 216384);
      assert.equal(ops.attempts.length, 2);

      // Active leases cannot be reconciled yet.
      await assert.rejects(
        f.execute("agents.attempt.reconcile", {
          id: uncertainId,
          expectedVersion: 1,
          inputTokens: 100,
          outputTokens: 10,
          costMicroUsd: 240,
        }),
        /lease to expire/,
      );

      // Expire the lease; historical month stays excluded from current month's spentMicroUsd after reconcile.
      await f.platform.db
        .update(attempts)
        .set({ leaseExpiresAt: "2000-01-01T00:00:00.000Z" })
        .where(
          and(
            eq(attempts.organizationId, f.organizationId),
            eq(attempts.id, uncertainId),
          ),
        );

      // Version mismatch is rejected.
      await assert.rejects(
        f.execute("agents.attempt.reconcile", {
          id: uncertainId,
          expectedVersion: 2,
          inputTokens: 0,
          outputTokens: 0,
          costMicroUsd: 0,
        }),
        /current uncertain/,
      );

      const reconciled = AgentAttempt.parse(
        await f.execute("agents.attempt.reconcile", {
          id: uncertainId,
          expectedVersion: 1,
          inputTokens: 100,
          outputTokens: 10,
          costMicroUsd: 240,
        }),
      );
      assert.equal(reconciled.status, "reconciled");
      assert.equal(reconciled.version, 2);

      ops = await f.operations();
      assert.equal(ops.heldMicroUsd, 0);
      // Historical reconciled attempt stays in its original month rather than shifting into this month.
      assert.equal(ops.spentMicroUsd, 280);

      await f.platform.db
        .update(workerHealth)
        .set({ lastSeenAt: "2000-01-01T00:00:00.000Z" })
        .where(eq(workerHealth.organizationId, f.organizationId));
      assert.equal((await f.operations()).worker?.healthy, false);
    } finally {
      await f.close();
    }
  },
);

test(
  "old uncertain holds stay discoverable beyond 100 newer settled attempts",
  skip,
  async () => {
    const f = await fixture();
    try {
      await f.validate();
      const oldId = randomUUID();
      const futureLease = new Date(Date.now() + 120_000).toISOString();
      await f.platform.db.insert(attempts).values({
        organizationId: f.organizationId,
        id: oldId,
        runId: randomUUID(),
        projectId: randomUUID(),
        provider: "anthropic",
        connectionId: f.connection.id,
        connectionVersion: f.connection.version,
        model: model.id,
        inputRate: model.inputMicroUsdPerMillion,
        outputRate: model.outputMicroUsdPerMillion,
        status: "uncertain",
        reservedMicroUsd: 216384,
        costMicroUsd: null,
        inputTokens: null,
        outputTokens: null,
        outcome: "Worker lease expired",
        createdAt: "2000-01-01T00:00:00.000Z",
        updatedAt: "2000-01-01T00:00:00.000Z",
        leaseToken: randomUUID(),
        leaseExpiresAt: futureLease,
      });
      await f.platform.db.insert(attempts).values(
        Array.from({ length: 105 }, () => {
          const ts = new Date().toISOString();
          return {
            organizationId: f.organizationId,
            id: randomUUID(),
            runId: randomUUID(),
            projectId: randomUUID(),
            provider: "anthropic" as const,
            connectionId: f.connection.id,
            connectionVersion: f.connection.version,
            model: model.id,
            inputRate: model.inputMicroUsdPerMillion,
            outputRate: model.outputMicroUsdPerMillion,
            status: "settled" as const,
            reservedMicroUsd: 216384,
            costMicroUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            outcome: "Settled",
            createdAt: ts,
            updatedAt: ts,
            leaseToken: randomUUID(),
            leaseExpiresAt: ts,
          };
        }),
      );
      const ops = await f.operations();
      assert.ok(ops.attempts.some((a) => a.id === oldId));
      assert.equal(ops.attempts.length, 101);
      assert.equal(ops.heldMicroUsd, 216384);
    } finally {
      await f.close();
    }
  },
);
