import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MemoryOutboundPort, SlackTimestamp } from "@owneverything/contracts";
import type {
  ActionRuntime,
  PortRegistry,
  Principal,
} from "@owneverything/core";
import {
  MEMORY_OUTBOUND_SERVICE,
  ReplyClaim,
  ReplyPayload,
} from "./worker-actions.ts";

/** Errors that carry a short provider code, such as the Slack adapter's failures. */
const coded = z.object({ code: z.string().max(200) });

/**
 * Process at most one approved reply (ADR 0041). Every database step is an
 * ordinary action; the provider call happens between them, outside any
 * transaction. A failure after the call starts leaves the reply uncertain for
 * owner reconciliation; it is never retried here. Returns whether work was done.
 */
export async function runMemoryReplyOnce(
  platform: { runtime: ActionRuntime; ports: PortRegistry },
  organizationId: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  const adapter = platform.ports.get(MemoryOutboundPort);
  if (!adapter) return false;
  const principal: Principal = {
    organizationId,
    actor: { kind: "service", id: MEMORY_OUTBOUND_SERVICE },
    permissions: ["memory:send"],
  };
  const call = (name: string, input: unknown) =>
    platform.runtime.execute(name, input, principal, randomUUID());
  if (!(await call("memory.worker.pending", {}))) return false;
  const { claim } = z
    .object({ claim: ReplyClaim.nullable() })
    .parse(await call("memory.worker.claim", {}));
  if (!claim) return true;
  const payload = ReplyPayload.nullable().parse(
    await call("memory.worker.authorize", claim),
  );
  if (!payload) {
    await call("memory.worker.finish", { ...claim, outcome: "blocked" });
    return true;
  }
  let messageId: string;
  try {
    const sent = await adapter.reply({
      ...payload,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    messageId = SlackTimestamp.parse(sent.messageId);
  } catch (error) {
    const code = coded.safeParse(error);
    await call("memory.worker.finish", {
      ...claim,
      outcome: "failed",
      ...(code.success ? { code: code.data.code } : {}),
    });
    return true;
  }
  await call("memory.worker.finish", { ...claim, outcome: "sent", messageId });
  return true;
}
