import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  EmailOutboundPort,
  EmailSendReceipt,
  OutboundEmail,
} from "@owneverything/contracts";
import {
  assertSendBarrierCleared,
  isRecipientSuppressedByReplay,
  type ActionRuntime,
  type Db,
  type PortRegistry,
  type Principal,
} from "@owneverything/core";
import { readSupportEmailSettings, SUPPORT_EMAIL_WORKER } from "./email.ts";
import { ReplyClaim } from "./email-worker-actions.ts";

/** Errors that carry a short adapter code. */
const coded = z.object({ code: z.string().max(200) });

/**
 * Send at most one queued reply (ADR 0080). Every database step is an
 * ordinary action; the provider call happens between them, outside any
 * transaction, right after authority was rechecked. A failure once the call
 * has started leaves the reply uncertain for a person to reconcile; nothing
 * here retries it (ADR 0036). Returns whether work was done.
 */
export async function runSupportEmailOnce(
  platform: { runtime: ActionRuntime; db: Db; ports: PortRegistry },
  organizationId: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  await assertSendBarrierCleared(platform.db, organizationId);
  const adapter = platform.ports.get(EmailOutboundPort);
  if (!adapter) return false;
  const principal: Principal = {
    organizationId,
    actor: { kind: "service", id: SUPPORT_EMAIL_WORKER },
    permissions: ["support:mail"],
  };
  const call = (name: string, input: unknown) =>
    platform.runtime.execute(name, input, principal, randomUUID());
  if (!(await call("support.email.pending", {}))) return false;
  const { claim } = z
    .object({ claim: ReplyClaim.nullable() })
    .parse(await call("support.email.claim", {}));
  if (!claim) return true;
  let apiKey: string | null = null;
  let message: OutboundEmail | null = null;
  try {
    // The credential never passes through an action: it is read here, decrypted.
    apiKey = (await readSupportEmailSettings(platform.db, organizationId))
      .apiKey;
    message = OutboundEmail.nullable().parse(
      await call("support.email.authorize", claim),
    );
  } catch {
    // Nothing was submitted, so the reply is stopped rather than uncertain.
  }
  if (!apiKey || !message) {
    await call("support.email.finish", { ...claim, outcome: "blocked" });
    return true;
  }
  let suppressed = false;
  try {
    suppressed = await isRecipientSuppressedByReplay(
      platform.db,
      organizationId,
      message.to,
      {
        scopes: ["outbound"],
        reasons: ["hard_bounce", "complaint"],
        matchMode: "any",
      },
    );
  } catch {
    await call("support.email.finish", {
      ...claim,
      outcome: "deferred",
      reason: "Pre-send suppression check failed; deferred before submission.",
    });
    return false;
  }
  if (suppressed) {
    await call("support.email.finish", {
      ...claim,
      outcome: "blocked",
      reason: "Recipient suppressed by replayed suppression list.",
    });
    return true;
  }
  let sent: Awaited<ReturnType<typeof adapter.send>>;
  let receipt: EmailSendReceipt | null = null;
  try {
    sent = await adapter.send({
      credentials: { apiKey },
      message,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    // Adapter output is untrusted: anything but a readable receipt or an
    // explicit refusal is an unknown outcome.
    if (sent.status === "sent") receipt = EmailSendReceipt.parse(sent);
    else if (sent.status !== "rejected") throw new Error("Invalid result");
  } catch (error) {
    const code = coded.safeParse(error);
    await call("support.email.finish", {
      ...claim,
      outcome: "failed",
      ...(code.success ? { code: code.data.code } : {}),
    });
    return true;
  }
  await call(
    "support.email.finish",
    receipt
      ? { ...claim, outcome: "sent", receipt }
      : {
          ...claim,
          outcome: "rejected",
          ...(sent.status === "rejected" ? { code: sent.code } : {}),
        },
  );
  return true;
}
