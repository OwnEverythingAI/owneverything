import { randomUUID } from "node:crypto";
import { z } from "zod";
import { OutboundEmail } from "@owneverything/contracts";
import {
  PreClaimDispatchError,
  dispatchOutboundEmail,
  hasEmailOutboundPort,
  type ActionRuntime,
  type Db,
  type PortRegistry,
  type Principal,
} from "@owneverything/core";
import { readSupportEmailSettings, SUPPORT_EMAIL_WORKER } from "./email.ts";
import { ReplyClaim } from "./email-worker-actions.ts";

/** Errors that carry a short adapter code. */
const coded = z.object({ code: z.string().max(200) });

const MAX_PRECLAIM_DEFER_ATTEMPTS = 5;
const MAX_PRECLAIM_CACHE_ENTRIES = 5000;
const supportPreClaimDeferCounts = new Map<string, number>();

function bumpSupportDeferCount(key: string): number {
  const next = (supportPreClaimDeferCounts.get(key) ?? 0) + 1;
  if (!supportPreClaimDeferCounts.has(key) && supportPreClaimDeferCounts.size >= MAX_PRECLAIM_CACHE_ENTRIES) {
    const oldest = supportPreClaimDeferCounts.keys().next().value;
    if (oldest !== undefined) supportPreClaimDeferCounts.delete(oldest);
  }
  supportPreClaimDeferCounts.set(key, next);
  return next;
}

/**
 * Send at most one queued reply (ADR 0080). Every database step is an
 * ordinary action; the provider call goes through the core two-transaction
 * email chokepoint (`dispatchOutboundEmail`) outside any transaction, right
 * after authority was rechecked. A failure once the call has started leaves
 * the reply uncertain for a person to reconcile; nothing here retries it
 * (ADR 0036). Returns whether work was done.
 */
export async function runSupportEmailOnce(
  platform: { runtime: ActionRuntime; db: Db; ports: PortRegistry },
  organizationId: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  if (!hasEmailOutboundPort(platform.ports)) return false;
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
  let outcome: Awaited<ReturnType<typeof dispatchOutboundEmail>>;
  try {
    outcome = await dispatchOutboundEmail({
      db: platform.db,
      ports: platform.ports,
      organizationId,
      sourceModule: "support",
      sourceRecordId: claim.id,
      senderKey: "support:default",
      credentials: { apiKey },
      message,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    const deferKey = `${organizationId}:${claim.id}`;
    if (error instanceof PreClaimDispatchError) {
      const attempts = bumpSupportDeferCount(deferKey);
      if (attempts > MAX_PRECLAIM_DEFER_ATTEMPTS) {
        supportPreClaimDeferCounts.delete(deferKey);
        await call("support.email.finish", {
          ...claim,
          outcome: "blocked",
          reason: "Pre-send check deferred repeatedly; retry limit reached.",
        });
        return true;
      }
      await call("support.email.finish", {
        ...claim,
        outcome: "deferred",
        reason: "Pre-send check deferred; retrying automatically.",
      });
      return false;
    }
    supportPreClaimDeferCounts.delete(deferKey);
    const code = coded.safeParse(error);
    await call("support.email.finish", {
      ...claim,
      outcome: "failed",
      ...(code.success ? { code: code.data.code } : {}),
    });
    return true;
  }
  supportPreClaimDeferCounts.delete(`${organizationId}:${claim.id}`);
  if (outcome.status === "accepted") {
    await call("support.email.finish", {
      ...claim,
      outcome: "sent",
      receipt: {
        providerMessageId: outcome.providerMessageId,
        internetMessageId: outcome.internetMessageId,
        providerThreadId: outcome.providerThreadId,
      },
    });
  } else if (outcome.status === "rejected") {
    await call("support.email.finish", {
      ...claim,
      outcome: "rejected",
      code: outcome.code,
    });
  } else if (outcome.status === "blocked") {
    await call("support.email.finish", {
      ...claim,
      outcome: "blocked",
      ...(outcome.blockReason === "send_barrier" ? { deferred: true } : {}),
      ...(outcome.blockReason === "suppressed"
        ? { reason: "Recipient suppressed by suppression list." }
        : {}),
      code: outcome.blockReason,
    });
  } else {
    await call("support.email.finish", {
      ...claim,
      outcome: "failed",
      code: outcome.errorCode,
    });
  }
  return true;
}
