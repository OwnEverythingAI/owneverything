import { randomUUID } from "node:crypto";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  EmailDispatchPage,
  EmailDispatchRecord,
  EmailSender,
  EmailSenderPage,
  ListEmailDispatches,
  ListEmailSenders,
  ReconcileEmailDispatch,
  RegisterEmailSender,
  SetEmailSenderStatus,
  VerifyEmailSenderDns,
  DnsPreflightResult,
} from "@owneverything/contracts";
import {
  ActionError,
  touchRecord,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { EventBus } from "../events/bus.ts";
import {
  emailDispatches,
  emailSenders,
} from "../workspace/email-dispatch-schema.ts";
import { requireWorkspaceMember, workspaceRole } from "../workspace/members.ts";
import { verifySenderDnsPreflight } from "./dns-preflight.ts";
import { acquireEmailSenderLock } from "./locks.ts";
import { EMAIL_MANAGE, EMAIL_READ } from "./suppressions.ts";

type SenderRow = typeof emailSenders.$inferSelect;
type DispatchRow = typeof emailDispatches.$inferSelect;

const TWO_LABEL_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "me.uk",
  "ac.uk",
  "gov.uk",
  "net.uk",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "co.nz",
  "org.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.br",
  "org.br",
  "co.za",
  "com.mx",
  "co.in",
  "com.sg",
  "com.hk",
  "co.kr",
  "com.tw",
  "com.tr",
]);

export const BULK_PROVIDERS = new Set(["resend", "postmark", "ses"]);

export function isApexOrRootDomain(
  rawDomain: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const domain = rawDomain.trim().toLowerCase().replace(/\.+$/, "");
  if (!domain) return true;
  const configuredRoots = (env["OWNEVERYTHING_ROOT_DOMAINS"] ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/\.+$/, ""))
    .filter(Boolean);
  if (configuredRoots.includes(domain)) return true;

  const parts = domain.split(".").filter(Boolean);
  if (parts.length <= 2) return true;
  if (parts.length === 3) {
    const suffix = `${parts[1]}.${parts[2]}`;
    if (TWO_LABEL_PUBLIC_SUFFIXES.has(suffix)) return true;
  }
  return false;
}

export function viewEmailSender(row: SenderRow): EmailSender {
  return {
    id: row.id,
    senderKey: row.senderKey,
    module: row.module,
    fromAddress: row.fromAddress,
    domain: row.domain,
    mailLane: row.mailLane,
    providerKind: row.providerKind,
    transport: row.transport,
    isRootDomain: row.isRootDomain,
    status: row.status,
    dailyCap: row.dailyCap,
    rampStage: row.rampStage,
    sentCountTotal: row.sentCountTotal,
    bouncedCountTotal: row.bouncedCountTotal,
    complainedCountTotal: row.complainedCountTotal,
    dnsCheckedAt: row.dnsCheckedAt?.toISOString() ?? null,
    dnsStatus: row.dnsStatusJson ?? null,
    circuitBreakerReason: row.circuitBreakerReason,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function viewEmailDispatch(row: DispatchRow): EmailDispatchRecord {
  return {
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    batchId: row.batchId,
    senderId: row.senderId,
    sourceModule: row.sourceModule,
    sourceRecordId: row.sourceRecordId,
    mailLane: row.mailLane,
    transport: row.transport,
    fromAddress: row.fromAddress,
    recipientNormalized: row.recipientNormalized,
    recipientDomain: row.recipientDomain,
    subject: row.subject,
    approvalId: row.approvalId,
    approvalVersion: row.approvalVersion,
    approvalContentVersion: row.approvalContentVersion,
    approvalFingerprint: row.approvalFingerprint,
    status: row.status,
    blockReason: row.blockReason,
    provider: row.provider,
    providerMessageId: row.providerMessageId,
    internetMessageId: row.internetMessageId,
    providerThreadId: row.providerThreadId,
    errorCode: row.errorCode,
    claimedAt: row.claimedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    reconciledAt: row.reconciledAt?.toISOString() ?? null,
    reconciledBy: row.reconciledBy,
  };
}

function parseTimestampIdCursor(cursor: string): { at: Date; id: string } {
  const split = cursor.indexOf("|");
  if (split <= 0) {
    throw new ActionError("INVALID_INPUT", "Invalid cursor");
  }
  const at = new Date(cursor.slice(0, split));
  const id = cursor.slice(split + 1);
  if (Number.isNaN(at.getTime()) || !z.uuid().safeParse(id).success) {
    throw new ActionError("INVALID_INPUT", "Invalid cursor");
  }
  return { at, id };
}

export function registerSenderActions(
  actions: ActionRegistry,
  bus: EventBus,
): void {
  async function liveMember(_input: unknown, ctx: ActionContext) {
    if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
  }

  async function liveOwnerOnly(_input: unknown, ctx: ActionContext) {
    if (ctx.actor.kind === "user") {
      const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
      if (role === "owner") return;
    }
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage email senders and dispatches",
    );
  }

  actions.register("workspace", {
    name: "workspace.email.sender.list",
    description: "List configured outbound email senders.",
    permission: EMAIL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: true,
    input: ListEmailSenders,
    output: EmailSenderPage,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const cursor = input.after ? parseTimestampIdCursor(input.after) : null;
      const rows = await ctx.tx
        .select()
        .from(emailSenders)
        .where(
          and(
            eq(emailSenders.organizationId, ctx.organizationId),
            input.module ? eq(emailSenders.module, input.module) : undefined,
            input.mailLane ? eq(emailSenders.mailLane, input.mailLane) : undefined,
            input.status ? eq(emailSenders.status, input.status) : undefined,
            cursor
              ? or(
                  lt(emailSenders.createdAt, cursor.at),
                  and(
                    eq(emailSenders.createdAt, cursor.at),
                    lt(emailSenders.id, cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(emailSenders.createdAt), desc(emailSenders.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(viewEmailSender),
        nextAfter:
          rows.length > input.limit
            ? `${page.at(-1)!.createdAt.toISOString()}|${page.at(-1)!.id}`
            : null,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.email.sender.register",
    description:
      "Owners only: register a sender identity bound to an immutable mail lane and transport.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: RegisterEmailSender,
    output: EmailSender,
    touches: (_input, out) => [
      { module: "workspace", type: "email_sender", id: out.id },
    ],
    authorize: liveOwnerOnly,
    handler: async (input, ctx) => {
      const fromAddress = input.fromAddress.trim().toLowerCase();
      const domain = fromAddress.slice(fromAddress.lastIndexOf("@") + 1);
      const computedIsRoot = isApexOrRootDomain(domain);
      if (input.isRootDomain === false && computedIsRoot) {
        throw new ActionError(
          "INVALID_INPUT",
          `Domain "${domain}" is an apex/root domain and cannot be marked non-root; configure a dedicated subdomain`,
        );
      }
      const isRootDomain = input.isRootDomain === true || computedIsRoot;

      if (
        (input.mailLane === "outbound_1to1" ||
          input.mailLane === "broadcast_bulk") &&
        isRootDomain
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          `${input.mailLane} senders must use a dedicated subdomain, never a root/apex domain`,
        );
      }

      if (input.mailLane === "outbound_1to1") {
        if (input.transport === "email.bulk") {
          throw new ActionError(
            "INVALID_INPUT",
            "outbound_1to1 senders cannot use email.bulk transport",
          );
        }
        if (BULK_PROVIDERS.has(input.providerKind)) {
          throw new ActionError(
            "INVALID_INPUT",
            `outbound_1to1 senders cannot use bulk provider "${input.providerKind}"`,
          );
        }
      } else if (input.mailLane === "broadcast_bulk") {
        if (input.transport !== "email.bulk") {
          throw new ActionError(
            "INVALID_INPUT",
            "broadcast_bulk senders must use email.bulk transport",
          );
        }
      } else if (input.mailLane === "transactional") {
        if (input.transport === "email.bulk") {
          throw new ActionError(
            "INVALID_INPUT",
            "transactional senders cannot use email.bulk transport",
          );
        }
      }

      const [existing] = await ctx.tx
        .select({ id: emailSenders.id })
        .from(emailSenders)
        .where(
          and(
            eq(emailSenders.organizationId, ctx.organizationId),
            eq(emailSenders.senderKey, input.senderKey),
          ),
        )
        .limit(1);
      if (existing) {
        throw new ActionError(
          "CONFLICT",
          `Sender key "${input.senderKey}" is already registered`,
        );
      }

      const id = randomUUID();
      const now = new Date();
      const initialStatus =
        input.mailLane === "transactional" ? "active" : "pending_dns";
      const dailyCap =
        input.dailyCap ??
        (input.mailLane === "outbound_1to1"
          ? 10
          : input.mailLane === "broadcast_bulk"
            ? 200
            : 1000);

      const [created] = await ctx.tx
        .insert(emailSenders)
        .values({
          organizationId: ctx.organizationId,
          id,
          senderKey: input.senderKey,
          module: input.module,
          fromAddress,
          domain,
          mailLane: input.mailLane,
          providerKind: input.providerKind,
          transport: input.transport,
          isRootDomain,
          status: initialStatus,
          dailyCap,
          rampStage: 1,
          sentCountTotal: 0,
          bouncedCountTotal: 0,
          complainedCountTotal: 0,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      touchRecord(ctx, {
        module: "workspace",
        type: "email_sender",
        id: created!.id,
      });

      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.email.sender.changed",
          aggregateId: created!.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            senderId: created!.id,
            senderKey: created!.senderKey,
            mailLane: created!.mailLane,
            status: created!.status,
          },
        },
        { tx: ctx.tx },
      );

      return viewEmailSender(created!);
    },
  });

  actions.register("workspace", {
    name: "workspace.email.sender.verifyDns",
    description:
      "Owners only: run SPF/DKIM/DMARC/MX preflight verification outside any database transaction and promote pending_dns senders to active when passing.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: VerifyEmailSenderDns,
    output: EmailSender,
    touches: (_input, out) => [
      { module: "workspace", type: "email_sender", id: out.id },
    ],
    authorize: liveOwnerOnly,
    prepareOutsideTx: async (input, { db, organizationId }) => {
      const [sender] = await db
        .select({ domain: emailSenders.domain })
        .from(emailSenders)
        .where(
          and(
            eq(emailSenders.organizationId, organizationId),
            eq(emailSenders.id, input.id),
          ),
        )
        .limit(1);
      if (!sender) return null;
      return verifySenderDnsPreflight(sender.domain, {
        ...(input.dkimSelectors ? { dkimSelectors: input.dkimSelectors } : {}),
      });
    },
    handler: async (input, ctx) => {
      const [pre] = await ctx.tx
        .select({ senderKey: emailSenders.senderKey })
        .from(emailSenders)
        .where(
          and(
            eq(emailSenders.organizationId, ctx.organizationId),
            eq(emailSenders.id, input.id),
          ),
        )
        .limit(1);
      if (pre) {
        await acquireEmailSenderLock(ctx.tx, ctx.organizationId, pre.senderKey);
      }
      const [row] = await ctx.tx
        .select()
        .from(emailSenders)
        .where(
          and(
            eq(emailSenders.organizationId, ctx.organizationId),
            eq(emailSenders.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Email sender not found");
      }
      if (
        input.expectedVersion !== undefined &&
        row.version !== input.expectedVersion
      ) {
        throw new ActionError("CONFLICT", "Email sender changed; refresh");
      }
      const preflight = DnsPreflightResult.safeParse(ctx.prepared);
      if (!preflight.success) {
        throw new ActionError(
          "CONFLICT",
          "DNS preflight check must run in prepare phase before transaction",
        );
      }
      const dnsResult = preflight.data;
      const now = new Date();
      const nextStatus =
        row.mailLane !== "transactional"
          ? dnsResult.ok
            ? row.status === "pending_dns"
              ? "active"
              : row.status
            : row.status === "active"
              ? "pending_dns"
              : row.status
          : dnsResult.ok && row.status === "pending_dns"
            ? "active"
            : row.status;
      const [updated] = await ctx.tx
        .update(emailSenders)
        .set({
          dnsCheckedAt: now,
          dnsStatusJson: dnsResult,
          status: nextStatus,
          version: row.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(emailSenders.organizationId, ctx.organizationId),
            eq(emailSenders.id, row.id),
          ),
        )
        .returning();

      touchRecord(ctx, {
        module: "workspace",
        type: "email_sender",
        id: row.id,
      });

      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.email.sender.changed",
          aggregateId: row.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            senderId: row.id,
            senderKey: row.senderKey,
            mailLane: row.mailLane,
            status: updated!.status,
            dnsOk: dnsResult.ok,
          },
        },
        { tx: ctx.tx },
      );

      return viewEmailSender(updated!);
    },
  });

  actions.register("workspace", {
    name: "workspace.email.sender.setStatus",
    description:
      "Owners only: enable or disable an email sender, or explicitly reset a tripped circuit breaker after DNS verification.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: SetEmailSenderStatus,
    output: EmailSender,
    touches: (_input, out) => [
      { module: "workspace", type: "email_sender", id: out.id },
    ],
    authorize: liveOwnerOnly,
    handler: async (input, ctx) => {
      const [pre] = await ctx.tx
        .select({ senderKey: emailSenders.senderKey })
        .from(emailSenders)
        .where(
          and(
            eq(emailSenders.organizationId, ctx.organizationId),
            eq(emailSenders.id, input.id),
          ),
        )
        .limit(1);
      if (pre) {
        await acquireEmailSenderLock(ctx.tx, ctx.organizationId, pre.senderKey);
      }
      const [row] = await ctx.tx
        .select()
        .from(emailSenders)
        .where(
          and(
            eq(emailSenders.organizationId, ctx.organizationId),
            eq(emailSenders.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Email sender not found");
      }
      if (
        input.expectedVersion !== undefined &&
        row.version !== input.expectedVersion
      ) {
        throw new ActionError("CONFLICT", "Email sender changed; refresh");
      }
      if (input.status === "active") {
        if (
          row.mailLane !== "transactional" &&
          row.dnsStatusJson?.ok !== true
        ) {
          throw new ActionError(
            "CONFLICT",
            "Run DNS preflight verification before activating this sender",
          );
        }
        if (row.status === "paused_circuit_breaker" || row.circuitBreakerPaused) {
          if (!input.resetCircuitBreaker) {
            throw new ActionError(
              "CONFLICT",
              "Sender is paused by circuit breaker; pass resetCircuitBreaker: true to re-enable",
            );
          }
          if (row.mailLane !== "transactional" && !row.dnsStatusJson?.ok) {
            throw new ActionError(
              "CONFLICT",
              "Sender cannot reset circuit breaker without passing DNS verification",
            );
          }
        }
      }
      const now = new Date();
      const [updated] = await ctx.tx
        .update(emailSenders)
        .set({
          status: input.status,
          ...(input.status === "active" && input.resetCircuitBreaker
            ? {
                circuitBreakerReason: null,
                circuitBreakerPaused: false,
                circuitBreakerPausedAt: null,
                cbResetSentTotal: row.sentCountTotal,
                cbResetBouncedTotal: row.bouncedCountTotal,
                cbResetComplainedTotal: row.complainedCountTotal,
              }
            : {}),
          version: row.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(emailSenders.organizationId, ctx.organizationId),
            eq(emailSenders.id, row.id),
          ),
        )
        .returning();

      touchRecord(ctx, {
        module: "workspace",
        type: "email_sender",
        id: row.id,
      });

      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.email.sender.changed",
          aggregateId: row.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            senderId: row.id,
            senderKey: row.senderKey,
            mailLane: row.mailLane,
            status: updated!.status,
          },
        },
        { tx: ctx.tx },
      );

      return viewEmailSender(updated!);
    },
  });

  actions.register("workspace", {
    name: "workspace.email.dispatch.list",
    description: "List outbound email dispatch ledger records, newest first.",
    permission: EMAIL_MANAGE,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: ListEmailDispatches,
    output: EmailDispatchPage,
    authorize: liveOwnerOnly,
    handler: async (input, ctx) => {
      const cursor = input.after ? parseTimestampIdCursor(input.after) : null;
      const recipient = input.recipient?.trim().toLowerCase();
      const rows = await ctx.tx
        .select()
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, ctx.organizationId),
            input.status ? eq(emailDispatches.status, input.status) : undefined,
            input.senderId
              ? eq(emailDispatches.senderId, input.senderId)
              : undefined,
            input.batchId
              ? eq(emailDispatches.batchId, input.batchId)
              : undefined,
            recipient
              ? eq(emailDispatches.recipientNormalized, recipient)
              : undefined,
            cursor
              ? or(
                  lt(emailDispatches.claimedAt, cursor.at),
                  and(
                    eq(emailDispatches.claimedAt, cursor.at),
                    lt(emailDispatches.id, cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(emailDispatches.claimedAt), desc(emailDispatches.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(viewEmailDispatch),
        nextAfter:
          rows.length > input.limit
            ? `${page.at(-1)!.claimedAt.toISOString()}|${page.at(-1)!.id}`
            : null,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.email.dispatch.reconcile",
    description:
      "Owners only: manually reconcile an uncertain email dispatch record to accepted or rejected.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: ReconcileEmailDispatch,
    output: EmailDispatchRecord,
    touches: (_input, out) => [
      { module: "workspace", type: "email_dispatch", id: out.id },
    ],
    authorize: liveOwnerOnly,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, ctx.organizationId),
            eq(emailDispatches.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Email dispatch not found");
      }
      if (row.status !== "uncertain") {
        throw new ActionError(
          "CONFLICT",
          `Only uncertain dispatches can be reconciled (current status: ${row.status})`,
        );
      }
      if (input.outcome === "accepted" && !input.providerMessageId) {
        throw new ActionError(
          "INVALID_INPUT",
          "providerMessageId is required when reconciling an accepted dispatch",
        );
      }

      const now = new Date();
      const [updated] = await ctx.tx
        .update(emailDispatches)
        .set({
          status: input.outcome,
          ...(input.outcome === "accepted"
            ? {
                providerMessageId: input.providerMessageId!,
                internetMessageId: input.internetMessageId ?? null,
                errorCode: null,
              }
            : {
                errorCode: input.reason ?? row.errorCode ?? "reconciled_not_sent",
              }),
          completedAt: row.completedAt ?? now,
          reconciledAt: now,
          reconciledBy: ctx.actor.id,
        })
        .where(
          and(
            eq(emailDispatches.organizationId, ctx.organizationId),
            eq(emailDispatches.id, row.id),
          ),
        )
        .returning();

      if (input.outcome === "accepted" && row.senderId) {
        await ctx.tx
          .update(emailSenders)
          .set({
            sentCountTotal: sql`${emailSenders.sentCountTotal} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(emailSenders.organizationId, ctx.organizationId),
              eq(emailSenders.id, row.senderId),
            ),
          );
      }

      touchRecord(ctx, {
        module: "workspace",
        type: "email_dispatch",
        id: row.id,
      });

      return viewEmailDispatch(updated!);
    },
  });
}
