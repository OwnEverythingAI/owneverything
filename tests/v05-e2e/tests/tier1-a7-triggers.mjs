import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runWorkerCli } from "../lib/cli.mjs";
import { startMockWebhookRunner } from "../lib/mocks.mjs";
import { pollUntil, registerActiveAgent, resolvePhase2Actions } from "./helpers.mjs";

export function registerTier1A7(registry) {
  registry.register({
    id: "T1-A7-01",
    tier: 1,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "Exact Event Subscription Trigger (support.ticket.created)",
    async run(harness) {
      const webhookSecret = `whsec-trig-${randomUUID()}`;
      harness.secretRegistry.add("trig_webhook_secret", webhookSecret);
      const runner = await startMockWebhookRunner({ webhookSecret });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          await client.action("workspace.app.enable", { appId: "support" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Agent profile & event subscription trigger configuration",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "support-trig" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              secret: webhookSecret,
              timeoutMs: 15_000,
            },
            triggers: [
              { kind: "event", pattern: "support.ticket.created", enabled: true },
            ],
            permissions: ["support:read"],
          });

          const ticket = await client.action("support.ticket.create", {
            subject: "Trigger Test Ticket",
            description: "Need triage",
          });
          const delivery = await pollUntil(
            () =>
              runner.deliveries.find(
                (d) =>
                  d.signatureValid &&
                  d.payload?.trigger?.eventType === "support.ticket.created",
              ),
            { label: "support.ticket.created wakes subscribed agent" },
          );
          assert.ok(JSON.stringify(delivery.payload).includes(ticket.id));
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T1-A7-02",
    tier: 1,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "Wildcard/Pattern Event Subscription Trigger (github.*)",
    async run(harness) {
      const webhookSecret = `whsec-gh-${randomUUID()}`;
      const ghSecret = `gh_webhook_secret_${randomUUID()}`;
      harness.secretRegistry.add("gh_runner_webhook_secret", webhookSecret);
      harness.secretRegistry.add("gh_webhook_secret", ghSecret);
      const runner = await startMockWebhookRunner({ webhookSecret });
      try {
        await harness.withWorkspace(
          { serverEnv: { OWNEVERYTHING_GITHUB_WEBHOOK_SECRET: ghSecret } },
          async (ctx) => {
            const { client, owner } = ctx;
            await client.action("workspace.app.enable", { appId: "github" });
            const actions = await resolvePhase2Actions(
              { ...ctx, harness },
              {
                saveProfile: {
                  candidates: ["agents.profile.save"],
                  description: "Wildcard event subscription trigger profile configuration",
                },
              },
            );
            const agent = await registerActiveAgent(client, owner.userId, { slug: "eng-pm" });
            await client.action(actions.saveProfile, {
              agentId: agent.agentId,
              runnerKind: "webhook",
              webhookConfig: {
                url: `${runner.baseUrl}/wakeup`,
                secret: webhookSecret,
                timeoutMs: 15_000,
              },
              triggers: [{ kind: "event", pattern: "github.*", enabled: true }],
              permissions: ["github:read"],
            });

            await client.action("github.repository.connect", { owner: "acme", name: "app" });
            const ghRes = await client.sendGitHubWebhook({
              secret: ghSecret,
              event: "pull_request",
              payload: {
                action: "closed",
                repository: { name: "app", owner: { login: "acme" } },
                pull_request: {
                  number: 42,
                  title: "Ship release",
                  state: "closed",
                  merged: true,
                  merged_at: new Date().toISOString(),
                  user: { login: "alice" },
                  html_url: "https://github.com/acme/app/pull/42",
                  head: { ref: "feat/ship", sha: "a".repeat(40) },
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                  closed_at: new Date().toISOString(),
                },
              },
            });
            assert.equal(ghRes.status, 200, ghRes.text);

            const delivery = await pollUntil(
              () =>
                runner.deliveries.find(
                  (d) =>
                    d.signatureValid &&
                    /^github\./.test(d.payload?.trigger?.eventType ?? ""),
                ),
              { label: "github.* wildcard trigger wakes Engineering PM" },
            );
            assert.ok(delivery);
          },
        );
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T1-A7-03",
    tier: 1,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http", "cli", "db"],
    status: "P2",
    title: "Scheduled Heartbeat Trigger",
    async run(harness) {
      const webhookSecret = `whsec-hb-${randomUUID()}`;
      harness.secretRegistry.add("hb_webhook_secret", webhookSecret);
      const runner = await startMockWebhookRunner({ webhookSecret });
      try {
        await harness.withWorkspace({ embeddedWorker: "0" }, async (ctx) => {
          const {
            client,
            owner,
            databaseUrl,
            organizationId,
            db,
            baseUrl,
            agentEncryptionKey,
          } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Heartbeat trigger profile config",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "hb-bot" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              secret: webhookSecret,
              timeoutMs: 15_000,
            },
            triggers: [
              {
                kind: "heartbeat",
                intervalMinutes: 1,
                prompt: "Scheduled heartbeat check",
                enabled: true,
              },
            ],
          });

          await db.query(
            `UPDATE agents_profiles SET next_heartbeat_at = $1 WHERE organization_id = $2 AND agent_id = $3`,
            [new Date(Date.now() - 120_000).toISOString(), organizationId, agent.agentId],
          );

          const workerEnv = {
            OWNEVERYTHING_AGENT_ENCRYPTION_KEY: agentEncryptionKey,
            OWNEVERYTHING_PUBLIC_URL: baseUrl,
          };
          const once1 = await runWorkerCli(harness.config.repoRoot, ["once"], {
            databaseUrl,
            organizationId,
            extraEnv: workerEnv,
          });
          assert.equal(once1.code, 0, once1.stderr);

          const once2 = await runWorkerCli(harness.config.repoRoot, ["once"], {
            databaseUrl,
            organizationId,
            extraEnv: workerEnv,
          });
          assert.equal(once2.code, 0, once2.stderr);

          await pollUntil(
            () =>
              runner.deliveries.find(
                (d) => d.signatureValid && d.payload?.trigger?.kind === "heartbeat",
              ),
            { label: "heartbeat trigger dispatches wakeup via worker once" },
          );
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T1-A7-04",
    tier: 1,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "Manual @mention / Chat Trigger",
    async run(harness) {
      const webhookSecret = `whsec-mention-${randomUUID()}`;
      harness.secretRegistry.add("mention_webhook_secret", webhookSecret);
      const runner = await startMockWebhookRunner({ webhookSecret });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner profile config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Manual @mention / chat trigger",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "mention-bot" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              secret: webhookSecret,
              timeoutMs: 15_000,
            },
            triggers: [{ kind: "mention", enabled: true }],
          });

          await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "mention",
            promptContext: "@agent:mention-bot summarize open blockers",
          });
          await pollUntil(
            () =>
              runner.deliveries.find(
                (d) => d.signatureValid && d.payload?.trigger?.kind === "mention",
              ),
            { label: "manual @mention wakes target agent" },
          );
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T1-A7-05",
    tier: 1,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "Multiple Triggers Same Agent Deduplicated via Idempotency",
    async run(harness) {
      const webhookSecret = `whsec-dedup-${randomUUID()}`;
      harness.secretRegistry.add("dedup_webhook_secret", webhookSecret);
      const runner = await startMockWebhookRunner({ webhookSecret });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          await client.action("workspace.app.enable", { appId: "support" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner & trigger config",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "dedup-bot" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              secret: webhookSecret,
              timeoutMs: 15_000,
            },
            triggers: [
              { kind: "event", pattern: "support.ticket.created", enabled: true },
            ],
          });

          const idempotencyKey = `dedup-${randomUUID()}`;
          await client.action(
            "support.ticket.create",
            { subject: "Deduplicated ticket", description: "Same event" },
            { idempotencyKey },
          );
          // Replay identical action with identical idempotencyKey -> must NOT double-trigger
          await client.action(
            "support.ticket.create",
            { subject: "Deduplicated ticket", description: "Same event" },
            { idempotencyKey },
          );

          await pollUntil(() => runner.deliveries.length >= 1, { label: "initial event delivery" });
          await new Promise((r) => setTimeout(r, 600));
          assert.equal(
            runner.deliveries.length,
            1,
            `Expected exactly 1 deduplicated wakeup delivery, got ${runner.deliveries.length}`,
          );
        });
      } finally {
        await runner.close();
      }
    },
  });
}
