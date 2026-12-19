import { randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ConnectEmailProvider,
  EMAIL_CONNECTION_PORTS,
  EMAIL_CONNECTION_WEBHOOK_EVENTS,
  EmailConnectionChange,
  EmailConnectionDiscovery,
  EmailConnectionFailureCode,
  EmailConnectionProviderId,
  EmailConnectionView,
  EmailWebhookSigningSecret,
  ListEmailConnections,
  ProvisionEmailConnectionWebhookResult,
  RefreshEmailConnection,
  SetEmailConnectionWebhookSecret,
  type Actor,
  type EmailConnectionProvider,
} from "@owneverything/contracts";
import {
  ActionError,
  touchRecord,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { Db, DbExecutor } from "../db/index.ts";
import { actionReceipts } from "../db/records.ts";
import type { EventBus } from "../events/bus.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { openSecret, sealSecret } from "../security/credentials.ts";
import { validateOutboundUrlSyntax } from "../security/outbound.ts";
import { resolveConnectionEncryptionKey } from "../workspace/connections.ts";
import { workspaceEmailConnections } from "../workspace/email-connection-schema.ts";
import { requireWorkspaceMember, workspaceRole } from "../workspace/members.ts";
import { EMAIL_MANAGE, EMAIL_READ } from "./suppressions.ts";

/**
 * Workspace email connections (ADR 0089): one mail provider account, connected
 * once, that Outbound and Inbox link their mailboxes to, and the one webhook
 * the provider delivers its events on.
 */

/** Enough for a workspace with several accounts; a bound on stored keys. */
export const EMAIL_CONNECTION_LIMIT = 5;
/** Long enough for one bounded find-or-create at the provider. */
const WEBHOOK_LEASE_MS = 60_000;
/** A verified delivery is recorded at most this often, not once per message. */
const VERIFIED_WRITE_INTERVAL_MS = 60_000;

type Row = typeof workspaceEmailConnections.$inferSelect;
type Failure = z.infer<typeof EmailConnectionFailureCode>;

const PROVIDER_NAMES: Record<EmailConnectionProviderId, string> = {
  agentmail: "AgentMail",
};

const apiKeyAad = (organizationId: string, id: string) => [
  organizationId,
  id,
  "api-key",
];
const webhookSecretAad = (
  organizationId: string,
  id: string,
  version: number,
) => [organizationId, id, version, "webhook-secret"];

/** The path a provider posts events to. The connection ID is not a secret. */
export function emailConnectionWebhookPath(
  provider: string,
  connectionId: string,
): string {
  return `/webhooks/email/${provider}/${connectionId}`;
}

/**
 * The address a provider posts events to, or null when this installation has
 * no public HTTPS address of its own. It is always derived from
 * `OWNEVERYTHING_PUBLIC_URL`, never from a request, so a caller cannot have
 * the provider deliver a workspace's mail events anywhere else.
 */
export function emailConnectionWebhookUrl(
  provider: string,
  connectionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = env["OWNEVERYTHING_PUBLIC_URL"]?.trim();
  if (!raw) return null;
  try {
    const { url } = validateOutboundUrlSyntax(raw, {
      allowHttp: false,
      allowLoopbackHttp: false,
      allowPrivateNetwork: false,
      useEnvAllowedPrivateHosts: false,
    });
    if (url.protocol !== "https:" || !url.hostname.includes(".")) return null;
    return new URL(
      emailConnectionWebhookPath(provider, connectionId),
      url.origin,
    ).href;
  } catch {
    return null;
  }
}

/** What a person can do about a provider failure. Never the provider's text. */
function failureMessage(code: Failure, provider: string): string {
  const name = PROVIDER_NAMES[provider as EmailConnectionProviderId] ?? provider;
  switch (code) {
    case "unauthorized":
      return `${name} did not accept this API key. Check that you copied all of it.`;
    case "missing_permission":
      return `This ${name} API key is not allowed to do that. Use a key for the whole organization, or set the webhook up by hand.`;
    case "limit_exceeded":
      return `${name} reports that a plan limit was reached.`;
    case "rate_limited":
      return `${name} is rate limiting requests. Wait a minute and try again.`;
    case "webhook_conflict":
      return `${name} already has a webhook for this address that this workspace did not create. Paste its signing secret under Manual webhook setup, or delete it in ${name} and try again.`;
    case "invalid_request":
      return `${name} refused the request.`;
    case "provider_unavailable":
    case "invalid_response":
    case "request_failed":
      return `${name} could not be reached. Try again.`;
  }
}

function view(
  row: Row,
  viewer: { owner: boolean; userId: string | null },
): EmailConnectionView {
  const discovery = EmailConnectionDiscovery.safeParse(row.discoveryJson);
  const errorCode = EmailConnectionFailureCode.safeParse(row.lastErrorCode);
  return EmailConnectionView.parse({
    id: row.id,
    provider: row.provider,
    label: row.label,
    status: row.status,
    hasApiKey: Boolean(row.apiKeyEncrypted),
    hasWebhookSecret: Boolean(row.webhookSecretEncrypted),
    webhookMode: row.webhookMode,
    webhookEventTypes: [...row.webhookEventTypes],
    webhookUrl: viewer.owner
      ? emailConnectionWebhookUrl(row.provider, row.id)
      : null,
    webhookPath: viewer.owner
      ? emailConnectionWebhookPath(row.provider, row.id)
      : null,
    webhookVerifiedAt: row.webhookVerifiedAt?.toISOString() ?? null,
    connectedByYou:
      viewer.userId !== null && row.keyHolderIds.includes(viewer.userId),
    discovery: viewer.owner && discovery.success ? discovery.data : null,
    discoveredAt: row.discoveredAt?.toISOString() ?? null,
    lastErrorCode: errorCode.success ? errorCode.data : null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

async function findRow(
  db: DbExecutor,
  organizationId: string,
  id: string,
): Promise<Row | undefined> {
  const [row] = await db
    .select()
    .from(workspaceEmailConnections)
    .where(
      and(
        eq(workspaceEmailConnections.organizationId, organizationId),
        eq(workspaceEmailConnections.id, id),
      ),
    )
    .limit(1);
  return row;
}

function openApiKey(row: Row, organizationId: string): string | null {
  if (!row.apiKeyEncrypted || row.status === "disconnected") return null;
  try {
    return openSecret(
      row.apiKeyEncrypted,
      resolveConnectionEncryptionKey(),
      apiKeyAad(organizationId, row.id),
      "Email connection credential unavailable",
    );
  } catch {
    return null;
  }
}

function openWebhookSecret(row: Row, organizationId: string): string | null {
  if (!row.webhookSecretEncrypted || row.status === "disconnected") return null;
  try {
    return openSecret(
      row.webhookSecretEncrypted,
      resolveConnectionEncryptionKey(),
      webhookSecretAad(organizationId, row.id, row.webhookSecretVersion),
      "Email connection credential unavailable",
    );
  } catch {
    return null;
  }
}

/* ---- Trusted server helpers: workers and the verified webhook, never an action result ---- */

/** What a module needs to know to link a mailbox. No plaintext, no ciphertext. */
export interface EmailConnectionSummary {
  id: string;
  provider: string;
  /** Connected, with a key on record. A linked mailbox can send only then. */
  usable: boolean;
  hasWebhookSecret: boolean;
  /**
   * Members who supplied the account's key themselves. Only they may point a
   * private mailbox at it: anyone else would gain mail they could not read.
   */
  keyHolderIds: readonly string[];
  /** The inboxes the provider listed for the key, as last discovered. */
  inboxes: readonly { inboxId: string; email: string | null }[];
}

/**
 * True when `providerInboxId` is the provider's inbox for `address` on this
 * connection. Sending policy judges the address while the provider is
 * addressed by the inbox ID, and events name the inbox by that ID, so the two
 * must be one inbox. When the provider listed an inbox for the address, only
 * that inbox's own ID will do. When it listed none, the ID must be the address
 * itself, and must not be an inbox the provider listed for another address.
 */
export function isConnectionInbox(
  connection: Pick<EmailConnectionSummary, "inboxes">,
  providerInboxId: string,
  address: string,
): boolean {
  const id = providerInboxId.trim().toLowerCase();
  const wanted = address.trim().toLowerCase();
  if (!id || !wanted) return false;
  const forAddress = connection.inboxes.filter(
    (inbox) => inbox.email?.toLowerCase() === wanted,
  );
  if (forAddress.length > 0)
    return forAddress.some((inbox) => inbox.inboxId.toLowerCase() === id);
  const listed = connection.inboxes.find(
    (inbox) => inbox.inboxId.toLowerCase() === id,
  );
  if (listed?.email) return false;
  return id === wanted;
}

export async function describeEmailConnection(
  db: DbExecutor,
  organizationId: string,
  connectionId: string,
): Promise<EmailConnectionSummary | null> {
  const row = await findRow(db, organizationId, connectionId);
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    usable: row.status !== "disconnected" && Boolean(row.apiKeyEncrypted),
    hasWebhookSecret:
      row.status !== "disconnected" && Boolean(row.webhookSecretEncrypted),
    keyHolderIds: [...row.keyHolderIds],
    inboxes: (
      EmailConnectionDiscovery.safeParse(row.discoveryJson).data?.inboxes
        .items ?? []
    ).map((inbox) => ({ inboxId: inbox.inboxId, email: inbox.email })),
  };
}

/**
 * For the transaction that claims a send: true while the connection still has
 * its key, holding a share lock on its row until that transaction ends. A
 * disconnect waits for the claim and so cannot land between this check and
 * the claim being committed. It cannot recall a send already claimed.
 */
export async function lockEmailConnectionForSend(
  tx: DbExecutor,
  organizationId: string,
  connectionId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({
      status: workspaceEmailConnections.status,
      apiKeyEncrypted: workspaceEmailConnections.apiKeyEncrypted,
    })
    .from(workspaceEmailConnections)
    .where(
      and(
        eq(workspaceEmailConnections.organizationId, organizationId),
        eq(workspaceEmailConnections.id, connectionId),
      ),
    )
    .for("share");
  return !!row && row.status !== "disconnected" && !!row.apiKeyEncrypted;
}

/**
 * The provider API key of a connected account, for a send. Null when the
 * connection is missing, disconnected, for another provider or unreadable, so
 * the caller fails closed.
 */
export async function readEmailConnectionApiKey(
  db: DbExecutor,
  organizationId: string,
  connectionId: string,
  expectedProvider?: string,
): Promise<string | null> {
  const row = await findRow(db, organizationId, connectionId);
  if (!row || (expectedProvider && row.provider !== expectedProvider))
    return null;
  return openApiKey(row, organizationId);
}

/**
 * The signing secret a provider's deliveries are verified with. Null for every
 * connection that cannot receive, whatever the reason, so the webhook answers
 * all of them alike.
 */
export async function readEmailConnectionWebhookSecret(
  db: DbExecutor,
  organizationId: string,
  connectionId: string,
  expectedProvider: string,
): Promise<string | null> {
  const row = await findRow(db, organizationId, connectionId);
  if (!row || row.provider !== expectedProvider) return null;
  const secret = openWebhookSecret(row, organizationId);
  return secret && EmailWebhookSigningSecret.safeParse(secret).success
    ? secret
    : null;
}

/** Records that a correctly signed delivery arrived, at most once a minute. */
export async function markEmailConnectionWebhookVerified(
  db: DbExecutor,
  organizationId: string,
  connectionId: string,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(workspaceEmailConnections)
    .set({ webhookVerifiedAt: now })
    .where(
      and(
        eq(workspaceEmailConnections.organizationId, organizationId),
        eq(workspaceEmailConnections.id, connectionId),
        ne(workspaceEmailConnections.status, "disconnected"),
        or(
          isNull(workspaceEmailConnections.webhookVerifiedAt),
          lt(
            workspaceEmailConnections.webhookVerifiedAt,
            new Date(now.getTime() - VERIFIED_WRITE_INTERVAL_MS),
          ),
        ),
      ),
    );
}

/* ---- Actions ---- */

const Discovered = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), discovery: EmailConnectionDiscovery }),
  z.strictObject({ ok: z.literal(false), code: EmailConnectionFailureCode }),
]);

const Provisioned = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("no_public_url") }),
  z.strictObject({ kind: z.literal("unavailable") }),
  z.strictObject({
    kind: z.literal("failed"),
    leaseToken: z.uuid(),
    code: EmailConnectionFailureCode,
  }),
  z.strictObject({
    kind: z.literal("done"),
    leaseToken: z.uuid(),
    outcome: z.enum(["created", "reused"]),
    webhookId: z.string().min(1).max(320),
    secret: EmailWebhookSigningSecret,
    eventTypes: z.array(z.string().max(100)).max(100),
  }),
]);

export function registerEmailConnectionActions(
  actions: ActionRegistry,
  bus: EventBus,
  ports: PortRegistry,
): void {
  const adapter = (provider: string): EmailConnectionProvider | undefined => {
    const parsed = EmailConnectionProviderId.safeParse(provider);
    return parsed.success
      ? ports.get(EMAIL_CONNECTION_PORTS[parsed.data])
      : undefined;
  };
  const requireAdapter = (provider: string): EmailConnectionProvider => {
    const found = adapter(provider);
    if (!found)
      throw new ActionError(
        "INVALID_INPUT",
        "This installation has no adapter composed for that mail provider",
      );
    return found;
  };
  const clientId = (connectionId: string) => `owneverything:${connectionId}`;

  async function liveMember(_input: unknown, ctx: ActionContext) {
    if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
  }
  /** A person who is a workspace owner right now. Never a service or an agent. */
  async function liveOwnerOnly(_input: unknown, ctx: ActionContext) {
    if (
      ctx.actor.kind === "user" &&
      (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) ===
        "owner"
    )
      return;
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage email connections",
    );
  }
  /**
   * The same rule for `prepareOutsideTx`, which runs before `authorize`: no
   * provider is called for anyone who is not an owner.
   */
  async function requireOwnerOutsideTx(
    db: Db,
    organizationId: string,
    actor: Actor,
  ) {
    if (
      actor.kind === "user" &&
      (await workspaceRole(db, organizationId, actor.id)) === "owner"
    )
      return;
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage email connections",
    );
  }
  const viewer = (ctx: ActionContext, owner: boolean) => ({
    owner,
    userId: ctx.actor.kind === "user" ? ctx.actor.id : null,
  });

  async function publish(
    ctx: ActionContext,
    row: Row,
    change: "connected" | "refreshed" | "webhook_configured" | "disconnected",
    occurredAt: Date,
  ) {
    touchRecord(ctx, {
      module: "workspace",
      type: "email_connection",
      id: row.id,
    });
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.email.connection.changed",
        aggregateId: row.id,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: occurredAt.toISOString(),
        payload: {
          id: row.id,
          provider: row.provider,
          status: row.status,
          version: row.version,
          change,
        },
      },
      { tx: ctx.tx },
    );
  }

  async function lockRow(ctx: ActionContext, id: string): Promise<Row> {
    const [row] = await ctx.tx
      .select()
      .from(workspaceEmailConnections)
      .where(
        and(
          eq(workspaceEmailConnections.organizationId, ctx.organizationId),
          eq(workspaceEmailConnections.id, id),
        ),
      )
      .for("update");
    if (!row) throw new ActionError("NOT_FOUND", "Email connection not found");
    return row;
  }
  const leaseHeld = (row: Row, now: Date) =>
    Boolean(
      row.webhookLeaseToken &&
        row.webhookLeaseExpiresAt &&
        row.webhookLeaseExpiresAt > now,
    );
  /**
   * Whoever controls a connection's signing secret can sign deliveries to it,
   * and so put mail into the private mailboxes linked to it. Only a member who
   * supplied the account's key themselves may change how its webhook is set
   * up; being an owner is not enough.
   */
  const requireKeyHolder = (row: Row, actor: Actor) => {
    if (actor.kind === "user" && row.keyHolderIds.includes(actor.id)) return;
    throw new ActionError(
      "FORBIDDEN",
      "Only a member who connected this account with its API key can set up its webhook. Connect it with the key yourself first.",
    );
  };

  actions.register("workspace", {
    name: "workspace.email.connection.list",
    description:
      "List connected mail provider accounts and the state of their webhook. Never returns a key or a signing secret.",
    permission: EMAIL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: ListEmailConnections,
    output: z.array(EmailConnectionView),
    authorize: liveMember,
    handler: async (input, ctx) => {
      const owner =
        ctx.actor.kind === "user" &&
        (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) ===
          "owner";
      const rows = await ctx.tx
        .select()
        .from(workspaceEmailConnections)
        .where(
          and(
            eq(workspaceEmailConnections.organizationId, ctx.organizationId),
            input.includeDisconnected
              ? undefined
              : ne(workspaceEmailConnections.status, "disconnected"),
          ),
        )
        .orderBy(
          asc(workspaceEmailConnections.createdAt),
          asc(workspaceEmailConnections.id),
        );
      return rows.map((row) => view(row, viewer(ctx, owner)));
    },
  });

  actions.register("workspace", {
    name: "workspace.email.connection.connect",
    description:
      "Owners only: connect a mail provider account by its API key. The key is checked with the provider, stored encrypted and never returned.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: ConnectEmailProvider,
    output: EmailConnectionView,
    authorize: liveOwnerOnly,
    prepareOutsideTx: async (input, { db, organizationId, actor }) => {
      await requireOwnerOutsideTx(db, organizationId, actor);
      const provider = requireAdapter(input.provider);
      try {
        const result = await provider.discover({
          credentials: { apiKey: input.apiKey },
        });
        return result.ok
          ? {
              ok: true,
              discovery: { inboxes: result.inboxes, domains: result.domains },
            }
          : { ok: false, code: result.code };
      } catch {
        return { ok: false, code: "request_failed" };
      }
    },
    handler: async (input, ctx) => {
      const prepared = Discovered.safeParse(ctx.prepared);
      if (!prepared.success)
        throw new ActionError(
          "CONFLICT",
          "The provider check must run before the connection is stored",
        );
      if (!prepared.data.ok)
        throw new ActionError(
          "INVALID_INPUT",
          failureMessage(prepared.data.code, input.provider),
        );
      const key = resolveConnectionEncryptionKey();
      const now = new Date();
      // Two connects cannot both find no matching row, or both find room
      // under the limit: row locks do not cover a row that is not there yet.
      await ctx.tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_connection", ctx.organizationId])}, 0))`,
      );
      const existing = await ctx.tx
        .select()
        .from(workspaceEmailConnections)
        .where(
          and(
            eq(workspaceEmailConnections.organizationId, ctx.organizationId),
            ne(workspaceEmailConnections.status, "disconnected"),
          ),
        )
        .for("update");
      // The same key pasted again is the same connection, not a second one.
      const same = existing.find(
        (row) =>
          row.provider === input.provider &&
          openApiKey(row, ctx.organizationId) === input.apiKey,
      );
      if (same) {
        const [updated] = await ctx.tx
          .update(workspaceEmailConnections)
          .set({
            status: "active",
            discoveryJson: prepared.data.discovery,
            discoveredAt: now,
            lastErrorCode: null,
            // Pasting the key proves holding it.
            keyHolderIds: [...new Set([...same.keyHolderIds, ctx.actor.id])],
            // `version` guards the webhook and disconnect. Nothing here
            // changes either, so a registration in flight is not invalidated.
            updatedAt: now,
          })
          .where(
            and(
              eq(workspaceEmailConnections.organizationId, ctx.organizationId),
              eq(workspaceEmailConnections.id, same.id),
            ),
          )
          .returning();
        await publish(ctx, updated!, "refreshed", now);
        return view(updated!, viewer(ctx, true));
      }
      if (existing.length >= EMAIL_CONNECTION_LIMIT)
        throw new ActionError(
          "INVALID_INPUT",
          `A workspace can hold ${EMAIL_CONNECTION_LIMIT} email connections. Disconnect one first.`,
        );
      const id = randomUUID();
      const [created] = await ctx.tx
        .insert(workspaceEmailConnections)
        .values({
          organizationId: ctx.organizationId,
          id,
          provider: input.provider,
          label: input.label ?? PROVIDER_NAMES[input.provider],
          status: "active",
          apiKeyEncrypted: sealSecret(
            input.apiKey,
            key,
            apiKeyAad(ctx.organizationId, id),
          ),
          discoveryJson: prepared.data.discovery,
          discoveredAt: now,
          createdBy: ctx.actor.id,
          keyHolderIds: [ctx.actor.id],
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await publish(ctx, created!, "connected", now);
      return view(created!, viewer(ctx, true));
    },
  });

  actions.register("workspace", {
    name: "workspace.email.connection.refresh",
    description:
      "Owners only: ask the provider again which inboxes and domains the connected key can see.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: RefreshEmailConnection,
    output: EmailConnectionView,
    authorize: liveOwnerOnly,
    prepareOutsideTx: async (input, { db, organizationId, actor }) => {
      await requireOwnerOutsideTx(db, organizationId, actor);
      const row = await findRow(db, organizationId, input.id);
      const apiKey = row ? openApiKey(row, organizationId) : null;
      const provider = row ? adapter(row.provider) : undefined;
      if (!row || !apiKey || !provider) return null;
      try {
        const result = await provider.discover({ credentials: { apiKey } });
        return result.ok
          ? {
              ok: true,
              discovery: { inboxes: result.inboxes, domains: result.domains },
            }
          : { ok: false, code: result.code };
      } catch {
        return { ok: false, code: "request_failed" };
      }
    },
    handler: async (input, ctx) => {
      const row = await lockRow(ctx, input.id);
      if (row.status === "disconnected")
        throw new ActionError("CONFLICT", "This connection was disconnected");
      const prepared = Discovered.safeParse(ctx.prepared);
      if (!prepared.success)
        throw new ActionError(
          "CONFLICT",
          "The connection could not be checked with its provider",
        );
      const now = new Date();
      const [updated] = await ctx.tx
        .update(workspaceEmailConnections)
        .set(
          prepared.data.ok
            ? {
                // `version` guards the webhook and disconnect; a refresh
                // changes neither, so it leaves `version` alone and cannot
                // invalidate a registration in flight.
                status: "active",
                discoveryJson: prepared.data.discovery,
                discoveredAt: now,
                lastErrorCode: null,
                updatedAt: now,
              }
            : {
                // Only a refused key changes the state. A provider outage says
                // nothing about the connection.
                status:
                  prepared.data.code === "unauthorized" ? "error" : row.status,
                lastErrorCode: prepared.data.code,
                updatedAt: now,
              },
        )
        .where(
          and(
            eq(workspaceEmailConnections.organizationId, ctx.organizationId),
            eq(workspaceEmailConnections.id, row.id),
          ),
        )
        .returning();
      await publish(ctx, updated!, "refreshed", now);
      return view(updated!, viewer(ctx, true));
    },
  });

  actions.register("workspace", {
    name: "workspace.email.connection.provisionWebhook",
    description:
      "Owners only: have the provider deliver this account's events to this workspace's webhook, creating it or reusing the one this workspace made, and store its signing secret encrypted.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: EmailConnectionChange,
    output: ProvisionEmailConnectionWebhookResult,
    authorize: liveOwnerOnly,
    prepareOutsideTx: async (
      input,
      { db, organizationId, actor, idempotencyKey },
    ) => {
      await requireOwnerOutsideTx(db, organizationId, actor);
      // A retry key that already has a receipt is answered from it, or
      // refused as a different request, before the handler runs. Either way
      // the provider is not asked again.
      if (idempotencyKey) {
        const [receipt] = await db
          .select({ key: actionReceipts.key })
          .from(actionReceipts)
          .where(
            and(
              eq(actionReceipts.organizationId, organizationId),
              eq(actionReceipts.key, idempotencyKey),
            ),
          )
          .limit(1);
        if (receipt) return { kind: "unavailable" };
      }
      const current = await findRow(db, organizationId, input.id);
      if (!current) return { kind: "unavailable" };
      requireKeyHolder(current, actor);
      const provider = adapter(current.provider);
      const url = emailConnectionWebhookUrl(current.provider, current.id);
      if (!url) return { kind: "no_public_url" };
      if (!provider) return { kind: "unavailable" };
      // One request at a time talks to the provider about this webhook. The
      // claim is a single statement, so two requests cannot both hold it.
      const now = new Date();
      const leaseToken = randomUUID();
      const [claimed] = await db
        .update(workspaceEmailConnections)
        .set({
          webhookLeaseToken: leaseToken,
          webhookLeaseExpiresAt: new Date(now.getTime() + WEBHOOK_LEASE_MS),
        })
        .where(
          and(
            eq(workspaceEmailConnections.organizationId, organizationId),
            eq(workspaceEmailConnections.id, input.id),
            eq(workspaceEmailConnections.version, input.expectedVersion),
            ne(workspaceEmailConnections.status, "disconnected"),
            isNotNull(workspaceEmailConnections.apiKeyEncrypted),
            or(
              isNull(workspaceEmailConnections.webhookLeaseToken),
              isNull(workspaceEmailConnections.webhookLeaseExpiresAt),
              lt(workspaceEmailConnections.webhookLeaseExpiresAt, now),
            ),
          ),
        )
        .returning();
      if (!claimed) return { kind: "unavailable" };
      const apiKey = openApiKey(claimed, organizationId);
      if (!apiKey)
        return { kind: "failed", leaseToken, code: "unauthorized" };
      try {
        const result = await provider.ensureWebhook({
          credentials: { apiKey },
          url,
          eventTypes: EMAIL_CONNECTION_WEBHOOK_EVENTS,
          clientId: clientId(claimed.id),
          knownWebhookId:
            claimed.webhookMode === "auto" ? claimed.webhookProviderId : null,
        });
        return result.ok
          ? {
              kind: "done",
              leaseToken,
              outcome: result.outcome,
              webhookId: result.webhookId,
              secret: result.secret,
              eventTypes: result.eventTypes,
            }
          : { kind: "failed", leaseToken, code: result.code };
      } catch {
        return { kind: "failed", leaseToken, code: "request_failed" };
      }
    },
    handler: async (input, ctx) => {
      const prepared = Provisioned.safeParse(ctx.prepared);
      if (!prepared.success)
        throw new ActionError(
          "CONFLICT",
          "The provider answered in a way this workspace could not use. Try again.",
        );
      const outcome = prepared.data;
      if (outcome.kind === "no_public_url")
        throw new ActionError(
          "INVALID_INPUT",
          "This installation does not know its public HTTPS address (OWNEVERYTHING_PUBLIC_URL), so it cannot register a webhook. Use Manual webhook setup.",
        );
      if (outcome.kind === "unavailable")
        throw new ActionError(
          "CONFLICT",
          "This connection changed or is being set up by another request. Refresh and try again.",
        );
      // Whatever happens below, the claim is given back: after a rollback by
      // the hook, after a commit by the update itself.
      const leaseToken = outcome.leaseToken;
      ctx.onAbort?.(async (tx) => {
        await tx
          .update(workspaceEmailConnections)
          .set({
            webhookLeaseToken: null,
            webhookLeaseExpiresAt: null,
            ...(outcome.kind === "failed"
              ? { lastErrorCode: outcome.code }
              : {}),
          })
          .where(
            and(
              eq(workspaceEmailConnections.organizationId, ctx.organizationId),
              eq(workspaceEmailConnections.id, input.id),
              eq(workspaceEmailConnections.webhookLeaseToken, leaseToken),
            ),
          );
      });
      const row = await lockRow(ctx, input.id);
      requireKeyHolder(row, ctx.actor);
      if (
        row.webhookLeaseToken !== leaseToken ||
        row.version !== input.expectedVersion ||
        row.status === "disconnected"
      )
        throw new ActionError(
          "CONFLICT",
          "This connection changed while its webhook was being set up. Refresh and try again.",
        );
      if (outcome.kind === "failed")
        throw new ActionError(
          outcome.code === "webhook_conflict" ? "CONFLICT" : "INVALID_INPUT",
          failureMessage(outcome.code, row.provider),
        );
      const now = new Date();
      const unchanged =
        openWebhookSecret(row, ctx.organizationId) === outcome.secret;
      const secretVersion = unchanged
        ? row.webhookSecretVersion
        : row.webhookSecretVersion + 1;
      const [updated] = await ctx.tx
        .update(workspaceEmailConnections)
        .set({
          ...(unchanged
            ? {}
            : {
                webhookSecretEncrypted: sealSecret(
                  outcome.secret,
                  resolveConnectionEncryptionKey(),
                  webhookSecretAad(ctx.organizationId, row.id, secretVersion),
                ),
                webhookSecretVersion: secretVersion,
                // A new secret has verified nothing yet.
                webhookVerifiedAt: null,
              }),
          webhookMode: "auto",
          webhookProviderId: outcome.webhookId,
          webhookEventTypes: [...new Set(outcome.eventTypes)].slice(0, 100),
          webhookLeaseToken: null,
          webhookLeaseExpiresAt: null,
          lastErrorCode: null,
          version: row.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceEmailConnections.organizationId, ctx.organizationId),
            eq(workspaceEmailConnections.id, row.id),
          ),
        )
        .returning();
      await publish(ctx, updated!, "webhook_configured", now);
      return {
        connection: view(updated!, viewer(ctx, true)),
        outcome: outcome.outcome,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.email.connection.setWebhookSecret",
    description:
      "Owners only: store the signing secret of a webhook a person created at the provider by hand. Stored encrypted and never returned.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: SetEmailConnectionWebhookSecret,
    output: EmailConnectionView,
    authorize: liveOwnerOnly,
    handler: async (input, ctx) => {
      const row = await lockRow(ctx, input.id);
      requireKeyHolder(row, ctx.actor);
      const now = new Date();
      if (row.version !== input.expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Email connection changed; refresh before saving",
        );
      if (row.status === "disconnected")
        throw new ActionError("CONFLICT", "This connection was disconnected");
      if (leaseHeld(row, now))
        throw new ActionError(
          "CONFLICT",
          "This connection's webhook is being set up. Try again in a minute.",
        );
      const secretVersion = row.webhookSecretVersion + 1;
      const [updated] = await ctx.tx
        .update(workspaceEmailConnections)
        .set({
          webhookSecretEncrypted: sealSecret(
            input.webhookSecret,
            resolveConnectionEncryptionKey(),
            webhookSecretAad(ctx.organizationId, row.id, secretVersion),
          ),
          webhookSecretVersion: secretVersion,
          webhookMode: "manual",
          // A webhook a person made is theirs: this server never deletes it.
          webhookProviderId: null,
          webhookEventTypes: [...EMAIL_CONNECTION_WEBHOOK_EVENTS],
          webhookVerifiedAt: null,
          lastErrorCode: null,
          version: row.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceEmailConnections.organizationId, ctx.organizationId),
            eq(workspaceEmailConnections.id, row.id),
          ),
        )
        .returning();
      await publish(ctx, updated!, "webhook_configured", now);
      return view(updated!, viewer(ctx, true));
    },
  });

  actions.register("workspace", {
    name: "workspace.email.connection.disconnect",
    description:
      "Owners only: erase a connection's key and signing secret. Mailboxes linked to it stop sending and receiving until they are linked to another connection.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: EmailConnectionChange,
    output: EmailConnectionView,
    authorize: liveOwnerOnly,
    handler: async (input, ctx) => {
      const row = await lockRow(ctx, input.id);
      const now = new Date();
      if (row.version !== input.expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Email connection changed; refresh before disconnecting",
        );
      if (row.status === "disconnected")
        throw new ActionError("CONFLICT", "This connection was disconnected");
      if (leaseHeld(row, now))
        throw new ActionError(
          "CONFLICT",
          "This connection's webhook is being set up. Try again in a minute.",
        );
      // Read before erasure, used only after the erasure commits.
      const apiKey = openApiKey(row, ctx.organizationId);
      const registered =
        row.webhookMode === "auto" ? row.webhookProviderId : null;
      const provider = adapter(row.provider);
      const [updated] = await ctx.tx
        .update(workspaceEmailConnections)
        .set({
          status: "disconnected",
          apiKeyEncrypted: null,
          webhookSecretEncrypted: null,
          webhookSecretVersion: row.webhookSecretVersion + 1,
          webhookMode: null,
          webhookProviderId: null,
          webhookEventTypes: [],
          webhookVerifiedAt: null,
          discoveryJson: null,
          discoveredAt: null,
          lastErrorCode: null,
          version: row.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceEmailConnections.organizationId, ctx.organizationId),
            eq(workspaceEmailConnections.id, row.id),
          ),
        )
        .returning();
      if (apiKey && registered && provider) {
        // Best effort, and only the webhook this server registered. If it
        // survives, its deliveries are refused: the secret is gone.
        ctx.onCommit?.(async () => {
          await provider
            .removeWebhook({
              credentials: { apiKey },
              webhookId: registered,
              clientId: clientId(row.id),
              signal: AbortSignal.timeout(8000),
            })
            .catch(() => undefined);
        });
      }
      await publish(ctx, updated!, "disconnected", now);
      return view(updated!, viewer(ctx, true));
    },
  });
}
