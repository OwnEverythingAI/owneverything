import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  EmailOutboundPort,
  EmailSendReceipt,
  InboxProviderPort,
  InboxSyncPage,
  OutboundEmail,
  type EmailOutbound,
} from "@owneverything/contracts";
import {
  assertSendBarrierCleared,
  isRecipientSuppressedByReplay,
  type ActionRuntime,
  type Db,
  type PortRegistry,
  type Principal,
} from "@owneverything/core";
import { mailboxes, replies, threads } from "./schema.ts";
import { credentialKey, openCredential } from "./credentials.ts";
import { resendEmailOutbound } from "./resend.ts";
import { Claim } from "./worker-actions.ts";

function sanitizeSubject(subject: string): string {
  return (
    subject.replace(/[\r\n]+/g, " ").trim().slice(0, 998) || "Your message"
  );
}

function replySubject(subject: string): string {
  const line = sanitizeSubject(subject);
  return (/^re:/i.test(line) ? line : `Re: ${line}`).slice(0, 998);
}

export async function runInboxOnce(
  platform: { runtime: ActionRuntime; db: Db; ports: PortRegistry },
  organizationId: string,
  encryptionKey: string,
  options: {
    resendOutbound?: EmailOutbound;
    signal?: AbortSignal;
    gmailPubSubTopic?: string;
    gmailWatchRenewBeforeMs?: number;
  } = {},
): Promise<boolean> {
  await assertSendBarrierCleared(platform.db, organizationId);
  const gmailAdapter = platform.ports.get(InboxProviderPort);
  const agentMailAdapter = platform.ports.get(EmailOutboundPort);
  const resendAdapter = options.resendOutbound ?? resendEmailOutbound;

  const principal: Principal = {
    organizationId,
    actor: { kind: "service", id: "inbox.worker" },
    permissions: ["inbox:run"],
  };
  const call = (name: string, input: unknown) =>
    platform.runtime.execute(name, input, principal, randomUUID());
  if (!(await call("inbox.worker.pending", {}))) return false;
  const result = (await call("inbox.worker.claim", {})) as { claim: unknown };
  const claim = Claim.nullable().parse(result.claim);
  if (!claim) return false;
  try {
    const [m] = await platform.db
      .select()
      .from(mailboxes)
      .where(
        and(
          eq(mailboxes.organizationId, organizationId),
          eq(mailboxes.id, claim.id),
          eq(mailboxes.leaseToken, claim.leaseToken),
          eq(mailboxes.credentialVersion, claim.credentialVersion),
        ),
      );
    if (!m || !m.email) throw new Error("Mailbox unavailable");
    if (!(await call("inbox.worker.authorize", claim))) {
      await call("inbox.worker.finish", { ...claim, ok: false, blocked: true });
      return true;
    }

    if (claim.replyId) {
      const [r] = await platform.db
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, organizationId),
            eq(replies.id, claim.replyId),
          ),
        );
      if (!r) throw new Error("Reply unavailable");
      const [t] = await platform.db
        .select()
        .from(threads)
        .where(
          and(
            eq(threads.organizationId, organizationId),
            eq(threads.id, r.threadId),
          ),
        );
      if (!t) throw new Error("Thread unavailable");

      const recipients = r.to
        .split(",")
        .map((addr) => addr.trim())
        .filter(Boolean);
      let suppressed = false;
      try {
        for (const recipient of recipients) {
          if (
            await isRecipientSuppressedByReplay(
              platform.db,
              organizationId,
              recipient,
              {
                scopes: ["outbound"],
                reasons: ["hard_bounce", "complaint"],
                matchMode: "any",
              },
            )
          ) {
            suppressed = true;
            break;
          }
        }
      } catch {
        await call("inbox.worker.finish", {
          ...claim,
          ok: false,
          deferred: true,
          error: "Pre-send suppression check failed; deferred before submission",
        });
        return false;
      }
      if (suppressed) {
        await call("inbox.worker.finish", {
          ...claim,
          ok: false,
          blocked: true,
          error: "Recipient suppressed by replayed suppression list",
        });
        return true;
      }

      if (m.provider === "gmail") {
        if (!gmailAdapter || !m.credential) {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
          });
          return true;
        }
        const refreshToken = openCredential(
          m.credential,
          credentialKey(encryptionKey),
          organizationId,
          m.id,
          m.credentialVersion,
        );
        const gmailThreadId =
          r.kind === "compose" || t.providerId.startsWith("compose:")
            ? null
            : t.providerId;
        const sent = await gmailAdapter.send({
          refreshToken,
          expectedEmail: m.email,
          threadId: gmailThreadId,
          replyId: r.id,
          to: r.to,
          subject:
            r.kind === "compose" ? sanitizeSubject(r.subject) : r.subject,
          body: r.body,
          inReplyTo: r.inReplyTo,
          authorize: async () =>
            Boolean(await call("inbox.worker.authorize", claim)),
        });
        await call("inbox.worker.finish", {
          ...claim,
          ok: sent !== null,
          blocked: sent === null,
          ...(sent
            ? {
                providerId: sent.id,
                ...(sent.threadId ? { providerThreadId: sent.threadId } : {}),
              }
            : {}),
        });
      } else {
        const outbound =
          m.outboundProvider && m.outboundProvider !== "gmail"
            ? m.outboundProvider
            : m.provider === "cloudflare"
              ? "resend"
              : m.provider;
        const outboundAdapter =
          outbound === "agentmail"
            ? agentMailAdapter?.provider === "agentmail"
              ? agentMailAdapter
              : undefined
            : resendAdapter;
        if (!m.apiKeyEncrypted || !outboundAdapter) {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            error:
              outbound === "agentmail" && !outboundAdapter
                ? "AgentMail outbound adapter is not configured"
                : "Outbound API key is not configured",
          });
          return true;
        }
        const apiKey = openCredential(
          m.apiKeyEncrypted,
          credentialKey(encryptionKey),
          organizationId,
          m.id,
          m.credentialVersion,
        );
        if (!(await call("inbox.worker.authorize", claim))) {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
          });
          return true;
        }
        const outboundMessage = OutboundEmail.parse({
          from:
            outbound === "agentmail"
              ? (m.providerInboxId ?? r.fromAddress ?? m.email)
              : (r.fromAddress ?? m.email),
          to: r.to,
          subject:
            r.kind === "compose"
              ? sanitizeSubject(r.subject)
              : replySubject(r.subject),
          text: r.body,
          inReplyTo: r.inReplyTo ?? null,
          references: r.inReplyTo ? [r.inReplyTo] : [],
          replyToProviderMessageId: null,
          idempotencyKey: `reply:${r.id}:v${r.version}`,
        });
        const sent = await outboundAdapter.send({
          credentials: { apiKey },
          message: outboundMessage,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (sent.status === "sent") {
          const receipt = EmailSendReceipt.parse(sent);
          await call("inbox.worker.finish", {
            ...claim,
            ok: true,
            providerId: receipt.providerMessageId,
            internetMessageId: receipt.internetMessageId,
            providerThreadId: receipt.providerThreadId,
          });
        } else if (sent.status === "rejected") {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            error: `Send rejected by provider (${sent.code})`,
          });
        } else {
          throw new Error("Invalid outbound response");
        }
      }
    } else {
      if (m.provider !== "gmail" || !gmailAdapter || !m.credential) {
        await call("inbox.worker.finish", {
          ...claim,
          ok: false,
          blocked: true,
        });
        return true;
      }
      const refreshToken = openCredential(
        m.credential,
        credentialKey(encryptionKey),
        organizationId,
        m.id,
        m.credentialVersion,
      );
      const page = InboxSyncPage.parse(
        await gmailAdapter.sync({
          refreshToken,
          expectedEmail: m.email,
          since: m.captureSince,
          cursor: m.cursor,
        }),
      );
      let watchUpdate: { topicName: string; expiration: string } | undefined;
      const topic = options.gmailPubSubTopic?.trim();
      if (topic && gmailAdapter.watch) {
        const renewBeforeMs =
          options.gmailWatchRenewBeforeMs ?? 24 * 60 * 60 * 1000;
        const expMs = m.watchExpiration
          ? Date.parse(m.watchExpiration)
          : Number.NaN;
        const needsWatch =
          !m.watchExpiration ||
          m.watchTopicName !== topic ||
          Number.isNaN(expMs) ||
          expMs - Date.now() <= renewBeforeMs;
        if (needsWatch) {
          try {
            const watchResult = await gmailAdapter.watch({
              refreshToken,
              expectedEmail: m.email,
              topicName: topic,
            });
            watchUpdate = {
              topicName: topic,
              expiration: watchResult.expiration,
            };
          } catch {
            console.warn(
              `Gmail watch registration failed for mailbox ${m.id}; falling back to idle reconciliation`,
            );
          }
        }
      }
      const syncResult = (await call("inbox.worker.sync", {
        ...claim,
        page,
        ...(watchUpdate ? { watch: watchUpdate } : {}),
      })) as {
        applied: boolean;
      };
      if (!syncResult.applied)
        await call("inbox.worker.finish", { ...claim, ok: false });
    }
  } catch {
    await call("inbox.worker.finish", { ...claim, ok: false });
  }
  return true;
}
