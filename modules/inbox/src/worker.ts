import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { InboxProviderPort, InboxSyncPage } from "@owneverything/contracts";
import type {
  ActionRuntime,
  Db,
  PortRegistry,
  Principal,
} from "@owneverything/core";
import { mailboxes, replies, threads } from "./schema.ts";
import { credentialKey, openCredential } from "./credentials.ts";
import { Claim } from "./worker-actions.ts";
export async function runInboxOnce(
  platform: { runtime: ActionRuntime; db: Db; ports: PortRegistry },
  organizationId: string,
  encryptionKey: string,
): Promise<boolean> {
  const adapter = platform.ports.get(InboxProviderPort);
  if (!adapter) return false;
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
    if (!m?.credential || !m.email) throw new Error("Mailbox unavailable");
    const refreshToken = openCredential(
      m.credential,
      credentialKey(encryptionKey),
      organizationId,
      m.id,
      m.credentialVersion,
    );
    if (!(await call("inbox.worker.authorize", claim)))
      throw new Error("Authorization changed");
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
      const sent = await adapter.send({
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
      const page = InboxSyncPage.parse(
        await adapter.sync({
          refreshToken,
          expectedEmail: m.email,
          since: m.captureSince,
          cursor: m.cursor,
        }),
      );
      const result = (await call("inbox.worker.sync", { ...claim, page })) as {
        applied: boolean;
      };
      if (!result.applied)
        await call("inbox.worker.finish", { ...claim, ok: false });
    }
  } catch {
    await call("inbox.worker.finish", { ...claim, ok: false });
  }
  return true;
}
