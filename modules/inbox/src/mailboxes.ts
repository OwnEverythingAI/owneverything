import type { InboxRolePermissions } from "./access.ts";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  isWorkspaceMember,
  workspaceRole,
  type ServerPlugin,
} from "@owneverything/core";
import {
  InboxChange,
  InboxId,
  InboxResult,
  InboxSetup,
  InboxProviderPort,
} from "@owneverything/contracts";
import {
  access,
  changed,
  conflict,
  human,
  mailbox,
  mailboxRecord,
  now,
  unavailable,
} from "./access.ts";
import { mailboxes, oauthStates, replies } from "./schema.ts";
import { credentialKey, sealCredential } from "./credentials.ts";
export interface InboxConfig {
  rolePermissions?: InboxRolePermissions;
  encryptionKey?: string;
  googleClientId?: string;
  callbackUrl?: string;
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
      return {
        configured: configured(),
        mailboxes: rows
          .filter(
            (m) => m.ownerId === c.actor.id || m.memberIds.includes(c.actor.id),
          )
          .map((m) => mailboxRecord(m, c.actor.id)),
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
    name: "inbox.mailbox.update",
    description:
      "Set mailbox name, pause synchronization and explicitly grant current members access to all retained mail.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    input: InboxChange.extend({
      name: z.string().trim().min(1).max(100).optional(),
      enabled: z.boolean().optional(),
      memberIds: z.array(z.string().min(1).max(200)).max(100).optional(),
    }),
    output: InboxResult,
    authorize: async (i, c) => {
      await access(i.id, c, true, false, true);
    },
    handler: async (i, c) => {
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
      await c.tx
        .update(mailboxes)
        .set({
          ...(i.name !== undefined ? { name: i.name } : {}),
          ...(i.enabled !== undefined ? { enabled: i.enabled } : {}),
          ...(i.memberIds !== undefined
            ? { memberIds: [...new Set(i.memberIds)] }
            : {}),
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
    name: "inbox.mailbox.disconnect",
    description:
      "Erase the local credential and stop new synchronization or sends. Already submitted sends may complete.",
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
          credentialVersion: m.credentialVersion + 1,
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
