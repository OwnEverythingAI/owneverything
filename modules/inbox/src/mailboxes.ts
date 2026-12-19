import type { InboxRolePermissions } from "./access.ts";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  describeEmailConnection,
  isConnectionInbox,
  isWorkspaceMember,
  workspaceRole,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  ConfigureWebhookMailbox,
  InboxChange,
  InboxId,
  InboxResult,
  InboxSetup,
  InboxProviderPort,
  MailboxAliasRule,
  UpdateMailboxAliases,
  type EmailOutbound,
} from "@owneverything/contracts";
import {
  access,
  changed,
  conflict,
  human,
  mailbox,
  mailboxConnectionUsable,
  mailboxRecord,
  now,
  unavailable,
} from "./access.ts";
import { mailboxes, oauthStates, replies } from "./schema.ts";
import {
  credentialKey,
  openCredential,
  sealCredential,
} from "./credentials.ts";
import {
  assertUniqueAliasRuleIds,
  enforceMailboxAliasLimit,
} from "./routing.ts";
export interface InboxConfig {
  rolePermissions?: InboxRolePermissions;
  encryptionKey?: string;
  googleClientId?: string;
  callbackUrl?: string;
  resendOutbound?: EmailOutbound;
  gmailIdleSyncIntervalMs?: number;
  gmailWatchReconcileIntervalMs?: number;
  gmailWatchRenewBeforeMs?: number;
  gmailErrorBackoffBaseMs?: number;
  gmailErrorBackoffMaxMs?: number;
  gmailPubSubTopic?: string;
}

async function validateAliases(
  c: ActionContext,
  ownerId: string,
  memberIds: readonly string[],
  aliases: readonly MailboxAliasRule[],
) {
  assertUniqueAliasRuleIds(aliases);
  enforceMailboxAliasLimit(aliases.length);
  for (const rule of aliases) {
    if (
      rule.assigneeId &&
      (!(ownerId === rule.assigneeId || memberIds.includes(rule.assigneeId)) ||
        !(await isWorkspaceMember(c.tx, c.organizationId, rule.assigneeId)))
    ) {
      throw new ActionError(
        "INVALID_INPUT",
        "Alias rule assignee must be a current member with mailbox access",
      );
    }
  }
}

/**
 * A workspace email connection (ADR 0089) this person may point a mailbox at.
 * The connection's key can read every inbox of the account, and a mailbox is
 * private to its owner (ADR 0036), so two rules hold: only a member who
 * supplied that key may link to it, and one provider inbox feeds one mailbox.
 * Every other refusal reads the same, so it says nothing about the account.
 */
async function assertLinkableConnection(
  c: ActionContext,
  emailConnectionId: string,
  provider: string,
  providerInboxId: string | null | undefined,
  email: string,
  mailboxId: string | null,
) {
  const connection = await describeEmailConnection(
    c.tx,
    c.organizationId,
    emailConnectionId,
  );
  if (
    !connection?.usable ||
    connection.provider !== provider ||
    !connection.keyHolderIds.includes(c.actor.id)
  ) {
    throw new ActionError(
      "INVALID_INPUT",
      "That email connection is not available to you. Connect the account with its API key first.",
    );
  }
  if (!providerInboxId) {
    throw new ActionError(
      "INVALID_INPUT",
      "providerInboxId is required when a mailbox uses an email connection",
    );
  }
  // The provider inbox must be the inbox of the mailbox's address: replies
  // are judged by sending policy on the address and leave from the inbox.
  if (!isConnectionInbox(connection, providerInboxId, email)) {
    throw new ActionError(
      "INVALID_INPUT",
      "That provider inbox is not the inbox of this mailbox's address on the connection. Refresh the connection's inbox list and choose the inbox again.",
    );
  }
  // Linking erases the mailbox's own signing secret. Mail must have somewhere
  // to arrive first, or a working mailbox would go silent.
  if (!connection.hasWebhookSecret) {
    throw new ActionError(
      "INVALID_INPUT",
      "Set up the email connection's webhook before receiving mail through it",
    );
  }
  const [taken] = await c.tx
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(
      and(
        eq(mailboxes.organizationId, c.organizationId),
        eq(mailboxes.emailConnectionId, emailConnectionId),
        sql`lower(${mailboxes.providerInboxId}) = ${providerInboxId.toLowerCase()}`,
        mailboxId ? ne(mailboxes.id, mailboxId) : undefined,
      ),
    )
    .limit(1);
  if (taken) {
    throw new ActionError(
      "CONFLICT",
      "That inbox already feeds a mailbox in this workspace. Ask its owner to share it with you.",
    );
  }
}

export function installMailboxes(
  { actions, bus, ports }: Parameters<ServerPlugin["install"]>[0],
  config: InboxConfig,
) {
  const key = config.encryptionKey
    ? credentialKey(config.encryptionKey)
    : undefined;
  const configured = () =>
    !!(
      key &&
      config.googleClientId &&
      config.callbackUrl &&
      ports.get(InboxProviderPort)
    );
  const requireConfig = () => {
    if (!configured() || !key)
      throw new ActionError(
        "INVALID_INPUT",
        "Inbox Google OAuth and encryption are not configured",
      );
    return key;
  };
  actions.register("inbox", {
    name: "inbox.setup.get",
    description:
      "Read setup readiness and only mailboxes explicitly shared with you.",
    permission: "inbox:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: InboxSetup,
    authorize: async (_, c) => {
      await human(c);
    },
    handler: async (_, c) => {
      const rows = await c.tx
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.organizationId, c.organizationId))
        .orderBy(mailboxes.name);
      const visible = rows.filter(
        (m) => m.ownerId === c.actor.id || m.memberIds.includes(c.actor.id),
      );
      const records = [];
      for (const m of visible)
        records.push(
          mailboxRecord(m, c.actor.id, await mailboxConnectionUsable(m, c)),
        );
      return {
        configured: configured(),
        webhookConfigured: Boolean(key),
        mailboxes: records,
      };
    },
  });
  actions.register("inbox", {
    name: "inbox.mailbox.create",
    description:
      "Create a private mailbox connection. Connect Google separately before any mail is read.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({ name: z.string().trim().min(1).max(100) }),
    output: InboxResult,
    authorize: async (_, c) => {
      if ((await human(c, true)) !== "owner")
        throw new ActionError("FORBIDDEN", "Workspace owner required");
    },
    handler: async (input, c) => {
      const id = randomUUID();
      await c.tx.insert(mailboxes).values({
        organizationId: c.organizationId,
        id,
        ownerId: c.actor.id,
        name: input.name,
        captureSince: new Date(Date.now() - 30 * 86400000).toISOString(),
        cursor: {
          historyId: null,
          pageToken: null,
          phase: "full",
          baseline: null,
        },
        nextSyncAt: now(),
      });
      return changed(bus, c, id, "mailbox", 1);
    },
  });
  actions.register("inbox", {
    name: "inbox.mailbox.configureWebhook",
    description:
      "Create or update a provider-neutral webhook-backed mailbox (AgentMail, Resend, or Cloudflare) with sealed credentials and alias routing rules.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    automationCallable: false,
    governanceExcluded: true,
    input: ConfigureWebhookMailbox,
    output: InboxResult,
    authorize: async (i, c) => {
      if (i.id) {
        await access(i.id, c, true, false, true);
      } else if ((await human(c, true)) !== "owner") {
        throw new ActionError("FORBIDDEN", "Workspace owner required");
      }
    },
    handler: async (i, c) => {
      if (!key) {
        throw new ActionError(
          "INVALID_INPUT",
          "Inbox encryption is not configured",
        );
      }
      if (i.aliases !== undefined) {
        enforceMailboxAliasLimit(i.aliases.length);
      }
      if (i.memberIds !== undefined) {
        for (const id of i.memberIds) {
          if (!(await isWorkspaceMember(c.tx, c.organizationId, id))) {
            throw new ActionError(
              "INVALID_INPUT",
              "Choose current workspace members",
            );
          }
        }
      }

      if (i.id) {
        if (!i.expectedVersion) {
          throw new ActionError(
            "INVALID_INPUT",
            "expectedVersion is required when updating an existing mailbox",
          );
        }
        const m = await access(i.id, c, true, true, true);
        if (m.version !== i.expectedVersion) throw conflict();
        if (m.leaseToken) {
          throw new ActionError(
            "CONFLICT",
            "Wait for the current mailbox operation before reconfiguring",
          );
        }
        const nextMemberIds =
          i.memberIds !== undefined ? [...new Set(i.memberIds)] : m.memberIds;
        if (i.aliases !== undefined) {
          await validateAliases(c, m.ownerId, nextMemberIds, i.aliases);
        }
        const nextEmail = i.email.toLowerCase();
        const nextConnectionId =
          i.emailConnectionId !== undefined
            ? i.emailConnectionId
            : m.emailConnectionId;
        const nextProviderInboxId =
          i.providerInboxId !== undefined
            ? i.providerInboxId
            : m.providerInboxId;
        if (nextConnectionId) {
          if (i.apiKey !== undefined || i.webhookSecret !== undefined) {
            throw new ActionError(
              "INVALID_INPUT",
              "Use an email connection or the mailbox's own secrets, not both",
            );
          }
          if (
            nextConnectionId !== m.emailConnectionId ||
            i.provider !== m.provider ||
            nextEmail !== (m.email?.toLowerCase() ?? null) ||
            nextProviderInboxId?.toLowerCase() !==
              m.providerInboxId?.toLowerCase()
          ) {
            await assertLinkableConnection(
              c,
              nextConnectionId,
              i.provider,
              nextProviderInboxId,
              nextEmail,
              m.id,
            );
          }
        }
        const nextOutboundProvider = nextConnectionId
          ? i.provider === "cloudflare"
            ? null
            : i.provider
          : i.outboundProvider !== undefined
            ? i.outboundProvider
            : i.provider === "cloudflare"
              ? m.outboundProvider && m.outboundProvider !== "gmail"
                ? m.outboundProvider
                : i.apiKey !== undefined || m.apiKeyEncrypted
                  ? "resend"
                  : null
              : i.provider;
        const identityChanged =
          nextEmail !== (m.email?.toLowerCase() ?? null) ||
          nextConnectionId !== m.emailConnectionId ||
          i.provider !== m.provider ||
          nextOutboundProvider !== m.outboundProvider ||
          (i.providerInboxId !== undefined &&
            i.providerInboxId !== m.providerInboxId);
        const rotateSecrets =
          i.apiKey !== undefined ||
          i.webhookSecret !== undefined ||
          identityChanged;
        const nextCredVersion = rotateSecrets
          ? m.credentialVersion + 1
          : m.credentialVersion;

        let nextApiKeyEncrypted = m.apiKeyEncrypted;
        if (i.apiKey !== undefined) {
          nextApiKeyEncrypted = sealCredential(
            i.apiKey,
            key,
            c.organizationId,
            m.id,
            nextCredVersion,
          );
        } else if (!nextConnectionId && rotateSecrets && m.apiKeyEncrypted) {
          const existing = openCredential(
            m.apiKeyEncrypted,
            key,
            c.organizationId,
            m.id,
            m.credentialVersion,
          );
          nextApiKeyEncrypted = sealCredential(
            existing,
            key,
            c.organizationId,
            m.id,
            nextCredVersion,
          );
        }

        let nextWebhookSecretEncrypted = m.webhookSecretEncrypted;
        if (i.webhookSecret !== undefined) {
          nextWebhookSecretEncrypted = sealCredential(
            i.webhookSecret,
            key,
            c.organizationId,
            m.id,
            nextCredVersion,
          );
        } else if (
          !nextConnectionId &&
          rotateSecrets &&
          m.webhookSecretEncrypted
        ) {
          const existing = openCredential(
            m.webhookSecretEncrypted,
            key,
            c.organizationId,
            m.id,
            m.credentialVersion,
          );
          nextWebhookSecretEncrypted = sealCredential(
            existing,
            key,
            c.organizationId,
            m.id,
            nextCredVersion,
          );
        }

        if (nextConnectionId) {
          // One source for a mailbox's secrets: linking erases its own. They
          // are not opened first, so a copy that can no longer be read does
          // not stand in the way of moving to a connection.
          nextApiKeyEncrypted = null;
          nextWebhookSecretEncrypted = null;
        } else if (!nextWebhookSecretEncrypted && !nextApiKeyEncrypted) {
          throw new ActionError(
            "INVALID_INPUT",
            "Provide a webhook secret or outbound API key",
          );
        }

        await c.tx
          .update(mailboxes)
          .set({
            name: i.name,
            email: nextEmail,
            provider: i.provider,
            outboundProvider: nextOutboundProvider,
            emailConnectionId: nextConnectionId,
            ...(i.providerInboxId !== undefined
              ? { providerInboxId: i.providerInboxId }
              : {}),
            credential: null,
            credentialVersion: nextCredVersion,
            webhookSecretEncrypted: nextWebhookSecretEncrypted,
            apiKeyEncrypted: nextApiKeyEncrypted,
            ...(i.aliases !== undefined ? { aliasesJson: i.aliases } : {}),
            ...(i.memberIds !== undefined ? { memberIds: nextMemberIds } : {}),
            ...(i.enabled !== undefined ? { enabled: i.enabled } : {}),
            consecutiveErrors: 0,
            watchExpiration: null,
            watchTopicName: null,
            lastPushAt: null,
            pushedHistoryId: null,
            syncRequested: false,
            error: null,
            version: m.version + 1,
          })
          .where(
            and(
              eq(mailboxes.organizationId, c.organizationId),
              eq(mailboxes.id, m.id),
            ),
          );
        return changed(bus, c, m.id, "webhook-configured", m.version + 1);
      }

      if (i.emailConnectionId) {
        if (i.apiKey !== undefined || i.webhookSecret !== undefined) {
          throw new ActionError(
            "INVALID_INPUT",
            "Use an email connection or the mailbox's own secrets, not both",
          );
        }
        await assertLinkableConnection(
          c,
          i.emailConnectionId,
          i.provider,
          i.providerInboxId,
          i.email.toLowerCase(),
          null,
        );
      } else if (!i.webhookSecret && !i.apiKey) {
        throw new ActionError(
          "INVALID_INPUT",
          "Provide a webhook secret or outbound API key",
        );
      }

      const id = randomUUID();
      const memberIds = [...new Set(i.memberIds ?? [])];
      if (i.aliases !== undefined) {
        await validateAliases(c, c.actor.id, memberIds, i.aliases);
      }
      const webhookSecretEncrypted = i.webhookSecret
        ? sealCredential(i.webhookSecret, key, c.organizationId, id, 1)
        : null;
      const apiKeyEncrypted = i.apiKey
        ? sealCredential(i.apiKey, key, c.organizationId, id, 1)
        : null;
      const outboundProvider = i.emailConnectionId
        ? i.provider === "cloudflare"
          ? null
          : i.provider
        : i.outboundProvider !== undefined
          ? i.outboundProvider
          : i.provider === "cloudflare"
            ? apiKeyEncrypted
              ? "resend"
              : null
            : i.provider;

      await c.tx.insert(mailboxes).values({
        organizationId: c.organizationId,
        id,
        ownerId: c.actor.id,
        name: i.name,
        email: i.email.toLowerCase(),
        memberIds,
        enabled: i.enabled ?? true,
        provider: i.provider,
        outboundProvider,
        providerInboxId: i.providerInboxId ?? null,
        webhookSecretEncrypted,
        apiKeyEncrypted,
        emailConnectionId: i.emailConnectionId ?? null,
        aliasesJson: i.aliases ?? [],
        captureSince: now(),
        cursor: {
          historyId: null,
          pageToken: null,
          phase: "full",
          baseline: null,
        },
        nextSyncAt: now(),
      });
      return changed(bus, c, id, "webhook-configured", 1);
    },
  });
  actions.register("inbox", {
    name: "inbox.mailbox.update",
    description:
      "Set mailbox name, pause synchronization, update alias routing rules, and explicitly grant current members access to all retained mail.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    input: InboxChange.extend({
      name: z.string().trim().min(1).max(100).optional(),
      enabled: z.boolean().optional(),
      memberIds: z.array(z.string().min(1).max(200)).max(100).optional(),
      aliases: z.array(MailboxAliasRule).max(100).optional(),
    }),
    output: InboxResult,
    authorize: async (i, c) => {
      await access(i.id, c, true, false, true);
    },
    handler: async (i, c) => {
      if (i.aliases !== undefined) {
        enforceMailboxAliasLimit(i.aliases.length);
      }
      const m = await access(i.id, c, true, true, true);
      if (m.version !== i.expectedVersion) throw conflict();
      if (i.memberIds !== undefined) {
        for (const id of i.memberIds)
          if (!(await isWorkspaceMember(c.tx, c.organizationId, id)))
            throw new ActionError(
              "INVALID_INPUT",
              "Choose current workspace members",
            );
      }
      const nextMemberIds =
        i.memberIds !== undefined ? [...new Set(i.memberIds)] : m.memberIds;
      if (i.aliases !== undefined) {
        await validateAliases(c, m.ownerId, nextMemberIds, i.aliases);
      }
      await c.tx
        .update(mailboxes)
        .set({
          ...(i.name !== undefined ? { name: i.name } : {}),
          ...(i.enabled !== undefined ? { enabled: i.enabled } : {}),
          ...(i.memberIds !== undefined ? { memberIds: nextMemberIds } : {}),
          ...(i.aliases !== undefined ? { aliasesJson: i.aliases } : {}),
          version: m.version + 1,
        })
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.id, m.id),
          ),
        );
      return changed(bus, c, m.id, "mailbox", m.version + 1);
    },
  });
  actions.register("inbox", {
    name: "inbox.mailbox.updateAliases",
    description:
      "Replace the alias routing rules for a mailbox, enforcing workspace alias caps.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    input: UpdateMailboxAliases,
    output: InboxResult,
    authorize: async (i, c) => {
      await access(i.id, c, true, false, true);
    },
    handler: async (i, c) => {
      enforceMailboxAliasLimit(i.aliases.length);
      const m = await access(i.id, c, true, true, true);
      if (m.version !== i.expectedVersion) throw conflict();
      await validateAliases(c, m.ownerId, m.memberIds, i.aliases);
      await c.tx
        .update(mailboxes)
        .set({
          aliasesJson: i.aliases,
          version: m.version + 1,
        })
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.id, m.id),
          ),
        );
      return changed(bus, c, m.id, "mailbox-aliases", m.version + 1);
    },
  });
  actions.register("inbox", {
    name: "inbox.mailbox.disconnect",
    description:
      "Erase the local credentials and stop new synchronization or sends. Already submitted sends may complete.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    input: InboxChange,
    output: InboxResult,
    authorize: async (i, c) => {
      await access(i.id, c, true, false, true);
    },
    handler: async (i, c) => {
      const m = await access(i.id, c, true, true, true);
      if (m.version !== i.expectedVersion) throw conflict();
      await c.tx
        .update(mailboxes)
        .set({
          credential: null,
          webhookSecretEncrypted: null,
          apiKeyEncrypted: null,
          emailConnectionId: null,
          credentialVersion: m.credentialVersion + 1,
          consecutiveErrors: 0,
          watchExpiration: null,
          watchTopicName: null,
          lastPushAt: null,
          pushedHistoryId: null,
          syncRequested: false,
          enabled: false,
          error: null,
          version: m.version + 1,
        })
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.id, m.id),
          ),
        );
      await c.tx
        .update(replies)
        .set({
          status: "cancelled",
          error: "Mailbox disconnected",
          version: sql`${replies.version}+1`,
        })
        .where(
          and(
            eq(replies.organizationId, c.organizationId),
            eq(replies.mailboxId, m.id),
            eq(replies.status, "queued"),
          ),
        );
      return changed(bus, c, m.id, "disconnected", m.version + 1);
    },
  });
  actions.register("inbox", {
    name: "inbox.mailbox.sync",
    description:
      "Queue a provider synchronization; the worker performs network calls outside transactions.",
    permission: "inbox:write",
    mutation: true,
    // Operational trigger: blocked for Autonomous Agents, allowed via Personal AI Connections (ADR 0062).
    riskTier: "external_effect",
    agentInvocable: false,
    input: InboxChange,
    output: InboxResult,
    authorize: async (i, c) => {
      await access(i.id, c, true);
    },
    handler: async (i, c) => {
      const m = await access(i.id, c, true, true);
      if (m.version !== i.expectedVersion) throw conflict();
      if (m.provider !== "gmail")
        throw new ActionError(
          "INVALID_INPUT",
          "Webhook mailboxes receive mail automatically and do not pull-sync",
        );
      if (!m.credential || !m.enabled)
        throw new ActionError(
          "INVALID_INPUT",
          "Connect and enable this mailbox first",
        );
      await c.tx
        .update(mailboxes)
        .set({ syncRequested: true, error: null, version: m.version + 1 })
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.id, m.id),
          ),
        );
      return changed(bus, c, m.id, "sync-requested", m.version + 1);
    },
  });
  actions.register("inbox", {
    name: "inbox.oauth.start",
    description:
      "Begin Google consent for this mailbox owner with a short-lived, user-bound PKCE state.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    input: InboxChange,
    output: z.object({ url: z.url() }),
    authorize: async (i, c) => {
      await access(i.id, c, true, false, true);
    },
    handler: async (i, c) => {
      const k = requireConfig(),
        m = await access(i.id, c, true, true, true);
      if (m.version !== i.expectedVersion) throw conflict();
      if (m.leaseToken)
        throw new ActionError(
          "CONFLICT",
          "Wait for the current mailbox operation before reconnecting",
        );
      const id = randomUUID(),
        verifier = randomBytes(32).toString("base64url");
      await c.tx.insert(oauthStates).values({
        organizationId: c.organizationId,
        id,
        mailboxId: m.id,
        ownerId: c.actor.id,
        credentialVersion: m.credentialVersion,
        verifier: sealCredential(verifier, k, c.organizationId, id, 1),
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      });
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.search = new URLSearchParams({
        client_id: config.googleClientId!,
        redirect_uri: config.callbackUrl!,
        response_type: "code",
        scope:
          "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
        access_type: "offline",
        prompt: "consent",
        state: id,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return { url: url.toString() };
    },
  });
  actions.register("inbox", {
    name: "inbox.oauth.consume",
    description:
      "Consume one Google callback state for its authenticated creator; verifier remains server-side.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    input: InboxId,
    output: InboxResult,
    authorize: async (i, c) => {
      await human(c, true);
      const [s] = await c.tx
        .select()
        .from(oauthStates)
        .where(
          and(
            eq(oauthStates.organizationId, c.organizationId),
            eq(oauthStates.id, i.id),
          ),
        );
      if (!s || s.ownerId !== c.actor.id) throw unavailable();
      await access(s.mailboxId, c, true, false, true);
    },
    handler: async (i, c) => {
      const [s] = await c.tx
        .select()
        .from(oauthStates)
        .where(
          and(
            eq(oauthStates.organizationId, c.organizationId),
            eq(oauthStates.id, i.id),
          ),
        )
        .for("update");
      if (!s || s.consumed || s.expiresAt < now())
        throw new ActionError(
          "CONFLICT",
          "Google connection expired; start again",
        );
      await c.tx
        .update(oauthStates)
        .set({ consumed: true })
        .where(
          and(
            eq(oauthStates.organizationId, c.organizationId),
            eq(oauthStates.id, s.id),
          ),
        );
      return { id: s.id, version: 1 };
    },
  });
  actions.register("inbox", {
    name: "inbox.oauth.complete",
    description:
      "Trusted OAuth callback only: store an encrypted refresh token after profile verification.",
    permission: "inbox:run",
    mutation: true,
    riskTier: "admin",
    input: InboxId.extend({
      email: z.email().max(254),
      refreshToken: z.string().min(1).max(8000),
    }),
    output: InboxResult,
    authorize: async (_, c) => {
      if (c.actor.kind !== "service" || c.actor.id !== "inbox.oauth")
        throw new ActionError("FORBIDDEN", "Inbox OAuth callback required");
    },
    handler: async (i, c) => {
      const k = requireConfig();
      const [s] = await c.tx
        .select()
        .from(oauthStates)
        .where(
          and(
            eq(oauthStates.organizationId, c.organizationId),
            eq(oauthStates.id, i.id),
          ),
        )
        .for("update");
      if (!s || !s.consumed || s.completed || s.expiresAt < now())
        throw conflict();
      const m = await mailbox(s.mailboxId, c, true),
        role = await workspaceRole(c.tx, c.organizationId, s.ownerId);
      if (
        m.ownerId !== s.ownerId ||
        m.credentialVersion !== s.credentialVersion ||
        role !== "owner" ||
        m.leaseToken
      )
        throw conflict();
      if (m.email && m.email.toLowerCase() !== i.email.toLowerCase())
        throw new ActionError(
          "INVALID_INPUT",
          "Reconnect the same Google mailbox, or create a new mailbox",
        );
      await c.tx
        .update(oauthStates)
        .set({ completed: true, verifier: "" })
        .where(
          and(
            eq(oauthStates.organizationId, c.organizationId),
            eq(oauthStates.id, s.id),
          ),
        );
      await c.tx
        .update(mailboxes)
        .set({
          email: i.email.toLowerCase(),
          credential: sealCredential(
            i.refreshToken,
            k,
            c.organizationId,
            m.id,
            m.credentialVersion + 1,
          ),
          credentialVersion: m.credentialVersion + 1,
          consecutiveErrors: 0,
          watchExpiration: null,
          watchTopicName: null,
          lastPushAt: null,
          pushedHistoryId: null,
          enabled: true,
          syncRequested: true,
          error: null,
          version: m.version + 1,
        })
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.id, m.id),
          ),
        );
      return changed(bus, c, m.id, "connected", m.version + 1);
    },
  });
}
