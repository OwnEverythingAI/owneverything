import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type {
  EventEnvelope,
  OpenIntegrationPackV2,
} from "@owneverything/contracts";
import {
  workspaceExternalLinks,
  type EventBus,
  type PublishOptions,
} from "@owneverything/core";
import {
  INBOUND_HOOK_TOKEN_SECRET_KEY,
  hashInboundHookToken,
} from "../external-apps.ts";
import { createExternalInboundWebhookService } from "../inbound-webhooks.ts";
import { externalApps, inboundWebhookDeliveries } from "../schema.ts";
import { sealExternalAppSecrets } from "../secrets.ts";

/**
 * In-memory replay harness for bundled integration packs. It runs recorded
 * webhook payloads through the real inbound webhook service against a fake
 * database that keeps deliveries and external links, so a test can assert
 * what a pack's manifest does without Postgres or the vendor.
 *
 * Test support only: `src/fixtures` is left out of the published package.
 */
export const REPLAY_ORG_ID = "org-pack-replay";
export const REPLAY_NOW_MS = 1_750_000_000_000;

const ENCRYPTION_KEY = randomBytes(32);

type ExternalAppRow = typeof externalApps.$inferSelect;
type DeliveryInsert = typeof inboundWebhookDeliveries.$inferInsert;

/** The link columns a webhook `updateLink` matches on or changes. */
export interface ReplayLink {
  organizationId: string;
  externalAppId: string;
  externalType: string;
  externalId: string;
  module: string;
  recordType: string;
  recordId: string;
  title: string;
  status: string | null;
  badgeTone: string;
  deepLinkUrl: string | null;
}

function sqlStringParams(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) sqlStringParams(item, out);
    return out;
  }
  const record = node as Record<string, unknown>;
  if (typeof record["value"] === "string") out.push(record["value"]);
  if (Array.isArray(record["queryChunks"]))
    for (const chunk of record["queryChunks"]) sqlStringParams(chunk, out);
  return out;
}

/** An installed, enabled pack row with sealed secrets and a hook token. */
export function installPack(options: {
  manifest: OpenIntegrationPackV2;
  hookToken: string;
  secrets?: Record<string, string>;
  enabledWebhookEvents?: string[];
}): ExternalAppRow {
  const appId = randomUUID();
  const now = new Date(REPLAY_NOW_MS);
  return {
    organizationId: REPLAY_ORG_ID,
    id: appId,
    slug: options.manifest.id,
    agentId: `external-app:${appId}`,
    manifestUrl: null,
    manifest: options.manifest,
    state: "enabled",
    configJson: {},
    encryptedSecrets: sealExternalAppSecrets(
      {
        setupSecrets: {
          ...(options.secrets ?? {}),
          [INBOUND_HOOK_TOKEN_SECRET_KEY]: options.hookToken,
        },
      },
      ENCRYPTION_KEY,
      REPLAY_ORG_ID,
      appId,
      1,
    ),
    secretKeys: Object.keys(options.secrets ?? {}),
    hasWebhookSecret: false,
    webhookSecretVersion: 1,
    secretsVersion: 1,
    registeredBy: "user-owner",
    responsibleUserId: "user-owner",
    lastHealthStatus: "healthy",
    lastHealthAt: now,
    lastHealthError: null,
    baseUrlOverride: null,
    trustTier: "curated",
    inboundHookTokenHash: hashInboundHookToken(options.hookToken),
    enabledWebhookEvents: options.enabledWebhookEvents ?? [],
    confirmedVerifiedReads: [],
    pinnedMcpTools: {},
    toolApprovalOverrides: {},
    createdAt: now,
    updatedAt: now,
    removedAt: null,
    version: 1,
  };
}

/**
 * The inbound webhook service over a fake database. `links` is the external
 * link table: a webhook `updateLink` changes the rows whose app, external type
 * and external id all match, and never adds one, as in Postgres.
 */
export function createWebhookReplay(
  app: ExternalAppRow,
  links: ReplayLink[] = [],
) {
  const deliveries = new Map<string, DeliveryInsert>();
  const published: Array<{ event: EventEnvelope; options?: PublishOptions }> =
    [];
  const bus: EventBus = {
    async publish(event, options) {
      published.push({ event, ...(options ? { options } : {}) });
    },
    subscribe() {
      return { unsubscribe() {} };
    },
  };

  const tx = {
    insert(table: unknown) {
      assert.equal(table, inboundWebhookDeliveries);
      return {
        values(row: DeliveryInsert) {
          const key = `${row.organizationId}\0${row.appId}\0${row.deliveryKey}`;
          const inserted = !deliveries.has(key);
          if (inserted) deliveries.set(key, row);
          return {
            onConflictDoNothing() {
              return {
                async returning() {
                  return inserted ? [{ id: row.id }] : [];
                },
                then(
                  resolve: (value: unknown) => void,
                  reject?: (reason: unknown) => void,
                ) {
                  return Promise.resolve(undefined).then(resolve, reject);
                },
              };
            },
          };
        },
      };
    },
    update(table: unknown) {
      assert.equal(table, workspaceExternalLinks);
      return {
        set(fields: Partial<ReplayLink>) {
          return {
            async where(clause: unknown) {
              const params = new Set(sqlStringParams(clause));
              for (const link of links) {
                // Any further value in the clause is an allowed current
                // status (`whenStatusIn`).
                const allowed = [...params].filter(
                  (value) =>
                    ![
                      link.organizationId,
                      link.externalAppId,
                      link.externalType,
                      link.externalId,
                    ].includes(value),
                );
                if (
                  params.has(link.organizationId) &&
                  params.has(link.externalAppId) &&
                  params.has(link.externalType) &&
                  params.has(link.externalId) &&
                  (allowed.length === 0 ||
                    (link.status !== null && allowed.includes(link.status)))
                ) {
                  const { title, status, badgeTone, deepLinkUrl } = fields;
                  if (title !== undefined) link.title = title;
                  if (status !== undefined) link.status = status;
                  if (badgeTone !== undefined) link.badgeTone = badgeTone;
                  if (deepLinkUrl !== undefined) link.deepLinkUrl = deepLinkUrl;
                }
              }
              return [];
            },
          };
        },
      };
    },
  };

  const db = {
    select() {
      return {
        from(table: unknown) {
          assert.equal(table, externalApps);
          return {
            where(clause: unknown) {
              const tokenHash = sqlStringParams(clause).find((p) =>
                /^[a-f0-9]{64}$/.test(p),
              );
              return {
                async limit() {
                  return tokenHash === app.inboundHookTokenHash ? [app] : [];
                },
              };
            },
          };
        },
      };
    },
    async transaction<T>(fn: (transaction: typeof tx) => Promise<T>) {
      return fn(tx);
    },
  };

  const service = createExternalInboundWebhookService({
    bus,
    encryptionKey: ENCRYPTION_KEY.toString("base64"),
    now: () => REPLAY_NOW_MS,
  });

  return {
    deliveries,
    links,
    published,
    /** Posts one JSON payload to the hook, as the vendor would. */
    deliver(
      hookToken: string,
      payload: unknown,
      headers: Record<string, string> = {},
    ) {
      return service.receiveWebhook(db, {
        hookToken,
        headers,
        rawBody: Buffer.from(JSON.stringify(payload)),
      });
    },
  };
}
