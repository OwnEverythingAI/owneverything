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
import type {
  ActionRuntime,
  Db,
  PortRegistry,
  Principal,
} from "@owneverything/core";
import { mailboxes, replies, threads } from "./schema.ts";
import { credentialKey, openCredential } from "./credentials.ts";
import { resendEmailOutbound } from "./resend.ts";
import { Claim } from "./worker-actions.ts";

function replySubject(subject: string): string {
  const line = subject.replace(/[\r\n]+/g, " ").trim() || "Your message";
  return (/^re:/i.test(line) ? line : `Re: ${line}`).slice(0, 998);
}

export async function runInboxOnce(
  platform: { runtime: ActionRuntime; db: Db; ports: PortRegistry },
  organizationId: string,
  encryptionKey: string,
  options: { resendOutbound?: EmailOutbound; signal?: AbortSignal } = {},
): Promise<boolean> {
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
        const sent = await gmailAdapter.send({
          refreshToken,
          expectedEmail: m.email,
          threadId: t.providerId,
          replyId: r.id,
          to: r.to,
          subject: r.subject,
          body: r.body,
          inReplyTo: r.inReplyTo,
          authorize: async () =>
            Boolean(await call("inbox.worker.authorize", claim)),
        });
        await call("inbox.worker.finish", {
          ...claim,
          ok: sent !== null,
          blocked: sent === null,
          ...(sent ? { providerId: sent.id } : {}),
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
          subject: replySubject(r.subject),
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
      const syncResult = (await call("inbox.worker.sync", {
        ...claim,
        page,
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
