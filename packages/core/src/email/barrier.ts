import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  ClearSendBarrier,
  ClearSendBarrierResult,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import { emailBarrierClears } from "../workspace/email-dispatch-schema.ts";
import { workspaceRole } from "../workspace/members.ts";
import {
  isSendBarrierBlocked,
  markSendBarrierClearedInMemory,
  parseSendBarrierEnv,
  resetSendBarrierCacheForTests,
} from "../security/send-barrier.ts";

export const EMAIL_MANAGE = "email:manage";

export function resetBareSendBarrierStateForTest(): void {
  resetSendBarrierCacheForTests();
}

export function activeSendBarrierToken(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return env["OWNEVERYTHING_SEND_BARRIER_TOKEN"]?.trim() || null;
}

export async function isSendBarrierActive(
  tx: DbExecutor,
  organizationId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const parsed = parseSendBarrierEnv(env);
  if (parsed.state === "clear") {
    return false;
  }
  if (parsed.state === "malformed") {
    return isSendBarrierBlocked(tx, organizationId, env);
  }
  const token = parsed.barrierId === null ? activeSendBarrierToken(env) : null;
  if (token) {
    const [cleared] = await tx
      .select({ barrierToken: emailBarrierClears.barrierToken })
      .from(emailBarrierClears)
      .where(
        and(
          eq(emailBarrierClears.organizationId, organizationId),
          eq(emailBarrierClears.barrierToken, token),
        ),
      )
      .limit(1);
    return !cleared;
  }
  return isSendBarrierBlocked(tx, organizationId, env);
}

export function registerBarrierActions(
  actions: ActionRegistry,
  bus: EventBus,
): void {
  actions.register("workspace", {
    name: "workspace.email.barrier.clear",
    description:
      "Clear the external outbound email send barrier after suppression reconciliation completes.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: ClearSendBarrier,
    output: ClearSendBarrierResult,
    authorize: async (_input, ctx: ActionContext) => {
      if (ctx.actor.kind === "service") return;
      if (ctx.actor.kind === "user") {
        const role = await workspaceRole(
          ctx.tx,
          ctx.organizationId,
          ctx.actor.id,
        );
        if (role === "owner") return;
      }
      throw new ActionError(
        "FORBIDDEN",
        "Only workspace owners or trusted services can clear the email send barrier",
      );
    },
    handler: async (input, ctx) => {
      if (process.env["OWNEVERYTHING_SEND_BARRIER"] !== "pending_reconciliation") {
        throw new ActionError(
          "CONFLICT",
          "External email send barrier is not active",
        );
      }

      const configuredToken = activeSendBarrierToken();
      const requestedToken = input.token?.trim() || null;
      if (requestedToken === "default") {
        throw new ActionError(
          "CONFLICT",
          "Cannot use reserved 'default' barrier token",
        );
      }

      if (!configuredToken) {
        if (requestedToken !== null) {
          throw new ActionError(
            "CONFLICT",
            "Barrier token does not match active bare send barrier",
          );
        }
        const now = new Date();
        const newlyCleared = await isSendBarrierBlocked(
          ctx.tx,
          ctx.organizationId,
          process.env,
          { updateMemoryCache: false },
        );
        const ephemeralToken = `ephemeral-${ctx.organizationId}`;
        if (newlyCleared) {
          await bus.publish(
            {
              id: randomUUID(),
              type: "workspace.email.barrier.cleared",
              aggregateId: ephemeralToken,
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              occurredAt: now.toISOString(),
              payload: { token: ephemeralToken },
            },
            { tx: ctx.tx },
          );
        }
        if (!ctx.onCommit) {
          throw new ActionError(
            "CONFLICT",
            "Bare send barrier clear requires transactional onCommit hook",
          );
        }
        ctx.onCommit(() => {
          markSendBarrierClearedInMemory(ctx.organizationId, null);
        });
        return { cleared: true, token: ephemeralToken };
      }

      if (requestedToken !== null && requestedToken !== configuredToken) {
        throw new ActionError(
          "CONFLICT",
          "Barrier token does not match active send barrier token",
        );
      }

      const token = configuredToken;
      const now = new Date();
      const inserted = await ctx.tx
        .insert(emailBarrierClears)
        .values({
          organizationId: ctx.organizationId,
          barrierToken: token,
          clearedAt: now,
          clearedBy: ctx.actor.id,
        })
        .onConflictDoNothing({
          target: [
            emailBarrierClears.organizationId,
            emailBarrierClears.barrierToken,
          ],
        })
        .returning({ barrierToken: emailBarrierClears.barrierToken });

      if (inserted.length > 0) {
        await bus.publish(
          {
            id: randomUUID(),
            type: "workspace.email.barrier.cleared",
            aggregateId: token,
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            occurredAt: now.toISOString(),
            payload: { token },
          },
          { tx: ctx.tx },
        );
      }

      return { cleared: true, token };
    },
  });
}
