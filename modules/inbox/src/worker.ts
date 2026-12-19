import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  ExecutionAuthorizationPort,
  InboxProviderPort,
  InboxSyncPage,
  MailAddress,
  OutboundEmail,
  type EmailOutbound,
} from "@owneverything/contracts";
import {
  PreClaimDispatchError,
  dispatchEmailWithTransport,
  dispatchOutboundEmail,
  getEmailOutboundProvider,
  lockEmailConnectionForSend,
  readEmailConnectionApiKey,
  type ActionRuntime,
  type Db,
  type PortRegistry,
  type Principal,
} from "@owneverything/core";
import { mailboxes, replies, threads } from "./schema.ts";
import { credentialKey, openCredential } from "./credentials.ts";
import { resendEmailOutbound } from "./resend.ts";
import { Claim } from "./worker-actions.ts";

const MAX_PRECLAIM_DEFER_ATTEMPTS = 5;
const MAX_PRECLAIM_CACHE_ENTRIES = 5000;
const inboxPreClaimDeferCounts = new Map<string, number>();

function bumpInboxDeferCount(key: string): number {
  const next = (inboxPreClaimDeferCounts.get(key) ?? 0) + 1;
  if (!inboxPreClaimDeferCounts.has(key) && inboxPreClaimDeferCounts.size >= MAX_PRECLAIM_CACHE_ENTRIES) {
    const oldest = inboxPreClaimDeferCounts.keys().next().value;
    if (oldest !== undefined) inboxPreClaimDeferCounts.delete(oldest);
  }
  inboxPreClaimDeferCounts.set(key, next);
  return next;
}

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
  const gmailAdapter = platform.ports.get(InboxProviderPort);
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
        const gmailThreadId =
          r.kind === "compose" || t.providerId.startsWith("compose:")
            ? null
            : t.providerId;
        const gmailSubject =
          r.kind === "compose" ? sanitizeSubject(r.subject) : r.subject;
        const outcome = await dispatchEmailWithTransport({
          db: platform.db,
          ports: platform.ports,
          organizationId,
          sourceModule: "inbox",
          sourceRecordId: r.id,
          senderKey: `inbox:${m.id}`,
          approvedBy: r.approvedBy,
          ...(r.executionAuthorizationId
            ? {
                executionAuthorizationId: r.executionAuthorizationId,
                expectedAction: "inbox.reply.approve",
                expectedTargetRecordRef: {
                  module: "inbox",
                  type: "reply",
                  id: r.id,
                },
              }
            : {}),
          transport: "inbox.mail",
          provider: "gmail",
          fromAddress: m.email,
          to: r.to,
          subject: gmailSubject,
          text: r.body,
          idempotencyKey: `reply:${r.id}:v${r.version}`,
          beforeClaimCheck: async (tx) => {
            const [currentReply] = await tx
              .select({
                status: replies.status,
                to: replies.to,
                mailboxId: replies.mailboxId,
                executionAuthorizationId: replies.executionAuthorizationId,
              })
              .from(replies)
              .where(
                and(
                  eq(replies.organizationId, organizationId),
                  eq(replies.id, r.id),
                ),
              )
              .limit(1)
              .for("share");
            if (!currentReply || currentReply.status !== "sending") {
              return { ok: false, reason: "reply_not_sending" };
            }
            if (
              (currentReply.executionAuthorizationId ?? null) !==
              (r.executionAuthorizationId ?? null)
            ) {
              return { ok: false, reason: "authorization_mismatch" };
            }
            if (currentReply.executionAuthorizationId) {
              const authPort = platform.ports.get(ExecutionAuthorizationPort);
              if (!authPort) {
                return { ok: false, reason: "authorization_port_unavailable" };
              }
              const authRes = await authPort.verifyInTx(tx, {
                organizationId,
                executionAuthorizationId: currentReply.executionAuthorizationId,
                action: "inbox.reply.approve",
                expectedTargetRecordRef: {
                  module: "inbox",
                  type: "reply",
                  id: r.id,
                },
                requireUnpausedGrant: true,
              });
              if (!authRes.ok) {
                return {
                  ok: false,
                  reason: authRes.policyRevoked
                    ? "policy_revoked"
                    : "authorization_revoked",
                };
              }
              if (authRes.factsJson != null) {
                const authRecipient = authRes.factsJson["recipientEmail"];
                if (
                  authRecipient != null &&
                  currentReply.to.trim().toLowerCase() !==
                    String(authRecipient).trim().toLowerCase()
                ) {
                  return { ok: false, reason: "authorization_mismatch" };
                }
                const authSender = authRes.factsJson["senderId"];
                if (
                  authSender != null &&
                  currentReply.mailboxId !== String(authSender)
                ) {
                  return { ok: false, reason: "authorization_mismatch" };
                }
              }
            }
            return { ok: true };
          },
          sendTransport: async () => {
            const sent = await gmailAdapter.send({
              refreshToken,
              expectedEmail: m.email!,
              threadId: gmailThreadId,
              replyId: r.id,
              to: r.to,
              subject: gmailSubject,
              body: r.body,
              inReplyTo: r.inReplyTo,
              authorize: async () =>
                Boolean(await call("inbox.worker.authorize", claim)),
            });
            if (sent === null) {
              return { status: "blocked", code: "authorization_revoked" };
            }
            return {
              status: "sent",
              providerMessageId: sent.id,
              internetMessageId: null,
              providerThreadId: sent.threadId ?? null,
            };
          },
        });
        if (outcome.status === "accepted") {
          await call("inbox.worker.finish", {
            ...claim,
            ok: true,
            providerId: outcome.providerMessageId,
            ...(outcome.providerThreadId
              ? { providerThreadId: outcome.providerThreadId }
              : {}),
          });
        } else if (outcome.status === "rejected") {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            error: `Send rejected by provider (${outcome.code})`,
          });
        } else if (outcome.status === "blocked") {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            ...(outcome.blockReason === "send_barrier"
              ? { deferred: true }
              : outcome.blockReason === "suppressed"
                ? { error: "Recipient suppressed by suppression list" }
                : {}),
          });
        } else {
          await call("inbox.worker.finish", { ...claim, ok: false });
        }
      } else {
        const outbound =
          m.outboundProvider && m.outboundProvider !== "gmail"
            ? m.outboundProvider
            : m.provider === "cloudflare"
              ? "resend"
              : m.provider;
        const isAgentMail = outbound === "agentmail";
        const agentMailAvailable =
          getEmailOutboundProvider(platform.ports) === "agentmail";
        // A linked mailbox has one source for its key: the workspace email
        // connection (ADR 0089). Disconnected means no key and no send.
        const apiKey = m.emailConnectionId
          ? await readEmailConnectionApiKey(
              platform.db,
              organizationId,
              m.emailConnectionId,
              outbound,
            )
          : m.apiKeyEncrypted
            ? openCredential(
                m.apiKeyEncrypted,
                credentialKey(encryptionKey),
                organizationId,
                m.id,
                m.credentialVersion,
              )
            : null;
        if (!apiKey || (isAgentMail && !agentMailAvailable)) {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            error:
              isAgentMail && !agentMailAvailable
                ? "AgentMail outbound adapter is not configured"
                : m.emailConnectionId
                  ? "The mailbox's email connection is disconnected"
                  : "Outbound API key is not configured",
          });
          return true;
        }
        if (!(await call("inbox.worker.authorize", claim))) {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
          });
          return true;
        }
        const outboundMessage = OutboundEmail.parse({
          from: isAgentMail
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
        // `from` is how the provider addresses the inbox. When that is the
        // provider's own ID and not an address, sending policy is still
        // judged on the mailbox's address, or it would see no domain at all.
        const opaqueInbox =
          isAgentMail &&
          !!m.providerInboxId &&
          !MailAddress.safeParse(m.providerInboxId).success;
        if (opaqueInbox && !m.email) {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            error: "The mailbox has no sender address",
          });
          return true;
        }
        const outcome = await dispatchOutboundEmail({
          db: platform.db,
          ports: platform.ports,
          organizationId,
          sourceModule: "inbox",
          sourceRecordId: r.id,
          ...(opaqueInbox && m.email ? { senderAddress: m.email } : {}),
          // Inside the transaction that claims the send: the mailbox must
          // still be linked and credentialed as it was when the key was read,
          // and a linked connection must still have its key. The connection
          // row is share-locked until the claim commits, so a disconnect
          // cannot land while the claim waits on another lock.
          beforeClaimCheck: async (tx) => {
            const [current] = await tx
              .select({
                emailConnectionId: mailboxes.emailConnectionId,
                credentialVersion: mailboxes.credentialVersion,
                enabled: mailboxes.enabled,
              })
              .from(mailboxes)
              .where(
                and(
                  eq(mailboxes.organizationId, organizationId),
                  eq(mailboxes.id, m.id),
                ),
              )
              .for("share");
            if (
              !current ||
              !current.enabled ||
              current.emailConnectionId !== m.emailConnectionId ||
              current.credentialVersion !== m.credentialVersion
            )
              return { ok: false, reason: "mailbox_credential_changed" };
            if (
              current.emailConnectionId &&
              !(await lockEmailConnectionForSend(
                tx,
                organizationId,
                current.emailConnectionId,
              ))
            )
              return { ok: false, reason: "credential_unavailable" };
            const [currentReply] = await tx
              .select({
                status: replies.status,
                to: replies.to,
                mailboxId: replies.mailboxId,
                executionAuthorizationId: replies.executionAuthorizationId,
              })
              .from(replies)
              .where(
                and(
                  eq(replies.organizationId, organizationId),
                  eq(replies.id, r.id),
                ),
              )
              .limit(1)
              .for("share");
            if (!currentReply || currentReply.status !== "sending") {
              return { ok: false, reason: "reply_not_sending" };
            }
            if (
              (currentReply.executionAuthorizationId ?? null) !==
              (r.executionAuthorizationId ?? null)
            ) {
              return { ok: false, reason: "authorization_mismatch" };
            }
            if (currentReply.executionAuthorizationId) {
              const authPort = platform.ports.get(ExecutionAuthorizationPort);
              if (!authPort) {
                return { ok: false, reason: "authorization_port_unavailable" };
              }
              const authRes = await authPort.verifyInTx(tx, {
                organizationId,
                executionAuthorizationId: currentReply.executionAuthorizationId,
                action: "inbox.reply.approve",
                expectedTargetRecordRef: {
                  module: "inbox",
                  type: "reply",
                  id: r.id,
                },
                requireUnpausedGrant: true,
              });
              if (!authRes.ok) {
                return {
                  ok: false,
                  reason: authRes.policyRevoked
                    ? "policy_revoked"
                    : "authorization_revoked",
                };
              }
              if (authRes.factsJson != null) {
                const authRecipient = authRes.factsJson["recipientEmail"];
                if (
                  authRecipient != null &&
                  currentReply.to.trim().toLowerCase() !==
                    String(authRecipient).trim().toLowerCase()
                ) {
                  return { ok: false, reason: "authorization_mismatch" };
                }
                const authSender = authRes.factsJson["senderId"];
                if (
                  authSender != null &&
                  currentReply.mailboxId !== String(authSender)
                ) {
                  return { ok: false, reason: "authorization_mismatch" };
                }
              }
            }
            return { ok: true };
          },
          senderKey: `inbox:${m.id}`,
          approvedBy: r.approvedBy,
          ...(r.executionAuthorizationId
            ? {
                executionAuthorizationId: r.executionAuthorizationId,
                expectedAction: "inbox.reply.approve",
                expectedTargetRecordRef: {
                  module: "inbox",
                  type: "reply",
                  id: r.id,
                },
              }
            : {}),
          credentials: { apiKey },
          message: outboundMessage,
          ...(isAgentMail
            ? { expectedProvider: "agentmail" }
            : { overrideAdapter: resendAdapter }),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (outcome.status === "accepted") {
          await call("inbox.worker.finish", {
            ...claim,
            ok: true,
            providerId: outcome.providerMessageId,
            ...(outcome.internetMessageId
              ? { internetMessageId: outcome.internetMessageId }
              : {}),
            ...(outcome.providerThreadId
              ? { providerThreadId: outcome.providerThreadId }
              : {}),
          });
        } else if (outcome.status === "rejected") {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            error: `Send rejected by provider (${outcome.code})`,
          });
        } else if (outcome.status === "blocked") {
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            ...(outcome.blockReason === "send_barrier"
              ? { deferred: true }
              : {
                  error:
                    outcome.blockReason === "adapter_unavailable" && isAgentMail
                      ? "AgentMail outbound adapter is not configured"
                      : `Send blocked (${outcome.blockReason})`,
                }),
          });
        } else {
          await call("inbox.worker.finish", { ...claim, ok: false });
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
  } catch (error) {
    if (error instanceof PreClaimDispatchError) {
      if (claim.replyId) {
        const deferKey = `${organizationId}:${claim.replyId}`;
        const attempts = bumpInboxDeferCount(deferKey);
        if (attempts > MAX_PRECLAIM_DEFER_ATTEMPTS) {
          inboxPreClaimDeferCounts.delete(deferKey);
          await call("inbox.worker.finish", {
            ...claim,
            ok: false,
            blocked: true,
            error: "Pre-send check deferred repeatedly; retry limit reached.",
          });
          return true;
        }
      }
      await call("inbox.worker.finish", {
        ...claim,
        ok: false,
        deferred: true,
        error: "Pre-send check deferred; retrying automatically.",
      });
      return false;
    }
    if (claim.replyId) {
      inboxPreClaimDeferCounts.delete(`${organizationId}:${claim.replyId}`);
    }
    await call("inbox.worker.finish", { ...claim, ok: false });
  }
  if (claim.replyId) {
    inboxPreClaimDeferCounts.delete(`${organizationId}:${claim.replyId}`);
  }
  return true;
}
