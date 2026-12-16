import { z } from "zod";
import { defineEvent } from "./events.ts";
import { definePort } from "./ports.ts";

/**
 * Workspace email connections (ADR 0089). An owner connects a mail provider
 * account once; Outbound, Inbox and Support link their mailboxes to that
 * connection instead of each keeping a copy of the key, and the provider
 * delivers every event to one verified webhook.
 */

/** Providers a connection can be made to. Each has its own explicit port (ADR 0024). */
export const EmailConnectionProviderId = z.enum(["agentmail"]);
export type EmailConnectionProviderId = z.infer<
  typeof EmailConnectionProviderId
>;

export const EmailConnectionStatus = z.enum(["active", "error", "disconnected"]);
export type EmailConnectionStatus = z.infer<typeof EmailConnectionStatus>;

export const EmailConnectionWebhookMode = z.enum(["auto", "manual"]);
export type EmailConnectionWebhookMode = z.infer<
  typeof EmailConnectionWebhookMode
>;

/**
 * Why a provider call did not succeed. A fixed list: an adapter never passes
 * on the provider's own text, which can quote a request or a credential.
 */
export const EmailConnectionFailureCode = z.enum([
  "unauthorized",
  "missing_permission",
  "limit_exceeded",
  "rate_limited",
  "provider_unavailable",
  "invalid_response",
  "request_failed",
  "invalid_request",
  /** A webhook for this address exists but is not this workspace's to change. */
  "webhook_conflict",
]);
export type EmailConnectionFailureCode = z.infer<
  typeof EmailConnectionFailureCode
>;

/** The provider events one workspace webhook subscribes to. */
export const EMAIL_CONNECTION_WEBHOOK_EVENTS = [
  "message.received",
  "message.bounced",
  "message.complained",
] as const;

/** A Standard Webhooks signing secret as Svix issues it. */
export const EmailWebhookSigningSecret = z
  .string()
  .trim()
  .regex(
    /^whsec_[A-Za-z0-9+/]{16,}={0,2}$/,
    "Use the signing secret that starts with whsec_",
  )
  .max(500);

/** One inbox the credential can see. `inboxId` is the provider's own identifier. */
export const DiscoveredEmailInbox = z.strictObject({
  inboxId: z.string().min(1).max(320),
  /** The inbox's address, lower-cased; null when the provider did not report one. */
  email: z.string().max(254).nullable(),
  displayName: z.string().max(200).nullable(),
});
export type DiscoveredEmailInbox = z.infer<typeof DiscoveredEmailInbox>;

export const DiscoveredEmailDomainStatus = z.enum([
  "verified",
  "pending",
  "failed",
  "unknown",
]);

/** One sending domain as the provider reports it. */
export const DiscoveredEmailDomain = z.strictObject({
  domainId: z.string().min(1).max(320),
  domain: z.string().min(1).max(253),
  status: DiscoveredEmailDomainStatus,
  /** DNS records the provider still reports as missing or invalid. */
  missingRecords: z.number().int().min(0).max(100),
});
export type DiscoveredEmailDomain = z.infer<typeof DiscoveredEmailDomain>;

const discoveredList = <Item extends z.ZodType>(item: Item, max: number) =>
  z.strictObject({
    /** `error` when the credential may not list this resource; `items` is then empty. */
    status: z.enum(["ok", "error"]),
    code: EmailConnectionFailureCode.nullable(),
    items: z.array(item).max(max),
    /** True when the provider holds more than the adapter read. */
    truncated: z.boolean(),
  });

/**
 * What a credential can see. Inboxes and domains fail independently, so a key
 * that may not list domains still connects. Holds no secret.
 */
export const EmailConnectionDiscovery = z.strictObject({
  inboxes: discoveredList(DiscoveredEmailInbox, 300),
  domains: discoveredList(DiscoveredEmailDomain, 100),
});
export type EmailConnectionDiscovery = z.infer<typeof EmailConnectionDiscovery>;

export type EmailConnectionResult<Value> =
  | ({ ok: true } & Value)
  | { ok: false; code: EmailConnectionFailureCode };

/**
 * Account administration for one mail provider (ADR 0089): what a credential
 * can see, and the single webhook this workspace receives its events on.
 * Credentials belong to the workspace and are passed on every call; an adapter
 * never reads the environment, a file or the database, never follows a
 * redirect, bounds every response and reports an expected failure as a code
 * from `EmailConnectionFailureCode` instead of throwing.
 */
export interface EmailConnectionProvider {
  /** The adapter's short name, equal to its `EmailConnectionProviderId`. */
  readonly provider: string;
  /**
   * Lists inboxes and domains. `ok: false` only when the provider refuses the
   * credential itself; a resource the credential may not list is reported in
   * that resource's own `status`.
   */
  discover(input: {
    credentials: Readonly<Record<string, string>>;
    signal?: AbortSignal;
  }): Promise<EmailConnectionResult<EmailConnectionDiscovery>>;
  /**
   * Finds the webhook this workspace registered earlier (the one that carries
   * `clientId` and delivers to exactly `url`) or creates it, and returns its
   * signing secret. Calling it again changes nothing. A webhook somebody else
   * made is never changed: one that already delivers to `url` under another
   * name, or narrowed to some inboxes, is `webhook_conflict`, and so is a list
   * too long to search completely.
   */
  ensureWebhook(input: {
    credentials: Readonly<Record<string, string>>;
    /** Computed by the server from its public address. Never a caller's value. */
    url: string;
    eventTypes: readonly string[];
    /** A stable name for this workspace's webhook at the provider. */
    clientId: string;
    /** The webhook registered earlier, when one is on record. */
    knownWebhookId?: string | null;
    signal?: AbortSignal;
  }): Promise<
    EmailConnectionResult<{
      outcome: "created" | "reused";
      webhookId: string;
      secret: string;
      eventTypes: string[];
    }>
  >;
  /**
   * Deletes the webhook this workspace registered, and only that one: a
   * webhook that does not carry `clientId` is left alone. Already gone is
   * success.
   */
  removeWebhook(input: {
    credentials: Readonly<Record<string, string>>;
    webhookId: string;
    clientId: string;
    signal?: AbortSignal;
  }): Promise<EmailConnectionResult<object>>;
}

/** One explicit port per provider (ADR 0024); every one carries the same contract. */
export const EmailConnectionAgentMailPort = definePort<EmailConnectionProvider>(
  "email.connection.agentmail",
  "experimental",
);

export const EMAIL_CONNECTION_PORTS = {
  agentmail: EmailConnectionAgentMailPort,
} as const satisfies Record<
  EmailConnectionProviderId,
  ReturnType<typeof definePort<EmailConnectionProvider>>
>;

/* ---- Views and action inputs ---- */

/** A connection as an owner sees it. Never a key, a signing secret or ciphertext. */
export const EmailConnectionView = z.strictObject({
  id: z.uuid(),
  provider: EmailConnectionProviderId,
  label: z.string(),
  status: EmailConnectionStatus,
  hasApiKey: z.boolean(),
  hasWebhookSecret: z.boolean(),
  webhookMode: EmailConnectionWebhookMode.nullable(),
  webhookEventTypes: z.array(z.string()),
  /**
   * Where the provider delivers events, when this installation knows its own
   * public HTTPS address. Null otherwise and for members who are not owners.
   */
  webhookUrl: z.string().nullable(),
  /** The path part alone, for an installation that cannot name its address. */
  webhookPath: z.string().nullable(),
  /** When the last correctly signed delivery arrived; null when none has. */
  webhookVerifiedAt: z.iso.datetime().nullable(),
  /**
   * True for a member who supplied this account's key themselves. Only they
   * may point a private Inbox mailbox at it (ADR 0036).
   */
  connectedByYou: z.boolean(),
  /** The cached answer of the last discovery. Null for members who are not owners. */
  discovery: EmailConnectionDiscovery.nullable(),
  discoveredAt: z.iso.datetime().nullable(),
  lastErrorCode: EmailConnectionFailureCode.nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type EmailConnectionView = z.infer<typeof EmailConnectionView>;

export const ListEmailConnections = z.strictObject({
  includeDisconnected: z.boolean().default(false),
});
export type ListEmailConnections = z.infer<typeof ListEmailConnections>;

const ConnectionApiKey = z
  .string()
  .trim()
  .min(8)
  .max(500)
  .regex(/^[\x21-\x7e]+$/, "Use the API key on one line, without spaces");

/**
 * Connect a provider account. A connection keeps the key it was made with: to
 * change the key, connect again and move the mailboxes to the new connection,
 * so nothing approved for one account is ever sent with another.
 */
export const ConnectEmailProvider = z.strictObject({
  provider: EmailConnectionProviderId,
  apiKey: ConnectionApiKey,
  label: z.string().trim().min(1).max(100).optional(),
});
export type ConnectEmailProvider = z.infer<typeof ConnectEmailProvider>;

export const EmailConnectionChange = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export type EmailConnectionChange = z.infer<typeof EmailConnectionChange>;

export const RefreshEmailConnection = z.strictObject({ id: z.uuid() });
export type RefreshEmailConnection = z.infer<typeof RefreshEmailConnection>;

export const SetEmailConnectionWebhookSecret = EmailConnectionChange.extend({
  webhookSecret: EmailWebhookSigningSecret,
});
export type SetEmailConnectionWebhookSecret = z.infer<
  typeof SetEmailConnectionWebhookSecret
>;

/** The outcome of asking the provider to deliver to this workspace's webhook. */
export const ProvisionEmailConnectionWebhookResult = z.strictObject({
  connection: EmailConnectionView,
  outcome: z.enum(["created", "reused"]),
});
export type ProvisionEmailConnectionWebhookResult = z.infer<
  typeof ProvisionEmailConnectionWebhookResult
>;

export const emailConnectionEvents = [
  defineEvent(
    "workspace.email.connection.changed",
    z.strictObject({
      id: z.uuid(),
      provider: EmailConnectionProviderId,
      status: EmailConnectionStatus,
      version: z.number().int().positive(),
      change: z.enum([
        "connected",
        "refreshed",
        "webhook_configured",
        "disconnected",
      ]),
    }),
  ),
] as const;
