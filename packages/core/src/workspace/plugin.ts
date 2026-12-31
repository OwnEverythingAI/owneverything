import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  EmailDispatchCheckInput,
  EmailDispatchPort,
  EmailDispatchTransactionalInput,
  EmailDisplayName,
  ListWorkspaceCompanies,
  ListWorkspaceMembers,
  NotificationDeliveryPort,
  OutboundEmail,
  SuppressionMirrorPort,
  SuppressionReplayPort,
  WorkspaceCompany,
  WorkspaceMember,
} from "@owneverything/contracts";
import { ActionError, type ActionContext } from "../actions/registry.ts";
import type { Db, DbExecutor } from "../db/index.ts";
import { companies } from "../db/records.ts";
import { memberships, user } from "../auth/schema.ts";
import type { ServerPlugin } from "../plugins/server.ts";
import type { RolePermissions } from "../auth/index.ts";
import { workspaceManifest } from "./manifest.ts";
import { loadApprovalPolicyStrict } from "./approval-policy.ts";
import { requireWorkspaceMember } from "./members.ts";
import { registerAgentCredentialActions } from "./credentials.ts";
import { registerPersonalTokenActions } from "./personal-tokens.ts";
import { registerNotificationActions } from "./notifications.ts";
import {
  notificationDeliveryPrincipal,
  registerNotificationDeliveryActions,
  runNotificationDeliveryOnce,
} from "./notification-deliveries.ts";
import { workspaceNotificationDeliveries } from "./notification-delivery-schema.ts";
import { emailDispatches, emailSenders } from "./email-dispatch-schema.ts";
import {
  PreClaimDispatchError,
  dispatchOutboundEmail,
  earliestPendingInFlightClaim,
  reconcileExpiredEmailDispatches,
} from "../email/chokepoint.ts";
import {
  EMAIL_READ,
  findActiveSuppression,
  suppressContactInTx,
} from "../email/suppressions.ts";
import {
  createResendTransactionalOutbound,
  resolveResendTransactionalApiUrl,
} from "../email/resend.ts";
import { ensureCaptureTransactionalSenderInTx } from "../email/senders.ts";
import { registerAgentIdentityActions } from "./registered-agents.ts";
import { registerAuditActions } from "./audit.ts";
import {
  openAppSecrets,
  registerAppCatalogActions,
  resolveAppEncryptionKey,
} from "./apps.ts";
import { workspaceApps } from "./app-schema.ts";
import { registerCustomModuleActions } from "./custom-modules.ts";
import { registerUiPluginActions } from "./ui-plugins.ts";
import {
  workspaceApprovals,
  workspaceGrantState,
} from "./approval-schema.ts";
import { ONGOING_DORMANCY_MS } from "./approval-policy.ts";
import { APPROVAL_MANAGE, registerApprovalActions } from "./approvals.ts";
import { registerConnectionActions } from "./connections.ts";
import { registerEmailConnectionActions } from "../email/connections.ts";
import { registerExternalAppActions } from "./external-apps.ts";
import { registerExternalLinkActions } from "./external-links.ts";
import {
  registerSuppressionActions as registerReconcileSuppressionActions,
  SUPPRESSION_RECONCILE,
} from "./suppressions.ts";
import {
  registerSuppressionMirrorActions,
  runSuppressionMirrorOnce,
  suppressionMirrorPrincipal,
} from "./suppression-mirror-worker.ts";
import { workspaceSuppressionMirrors } from "./suppression-schema.ts";
import { registerWorkspaceEmailActions } from "./email-actions.ts";

/** People must still be members; service and agent principals are host-trusted. */
async function liveMember(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
}

type TransactionalTransportResolution =
  | {
      kind: "resend";
      apiKey: string;
      captureDefaultConfirmationFrom: string | null;
      defaultFromName: string | null;
    }
  | {
      kind: "default_port";
      apiKey: string | undefined;
      captureDefaultConfirmationFrom: string | null;
      defaultFromName: string | null;
    }
  | { kind: "error"; code: string };

async function resolveTransactionalEmailTransport(
  database: Db,
  organizationId: string,
  matchingSender?: { id: string; providerKind: string },
): Promise<TransactionalTransportResolution> {
  let appRows: Array<{
    appId: string;
    enabled: boolean;
    configJson: Record<string, unknown>;
    encryptedSecrets: string | null;
    secretKeys: string[];
    version: number;
  }>;
  try {
    appRows = await database
      .select({
        appId: workspaceApps.appId,
        enabled: workspaceApps.enabled,
        configJson: workspaceApps.configJson,
        encryptedSecrets: workspaceApps.encryptedSecrets,
        secretKeys: workspaceApps.secretKeys,
        version: workspaceApps.version,
      })
      .from(workspaceApps)
      .where(
        and(
          eq(workspaceApps.organizationId, organizationId),
          inArray(workspaceApps.appId, ["capture", "broadcasts"]),
        ),
      );
  } catch {
    return { kind: "error", code: "pre_claim_error" };
  }

  const byApp = new Map(appRows.map((row) => [row.appId, row]));
  const rawCaptureFrom = byApp.get("capture")?.configJson?.[
    "defaultConfirmationFrom"
  ];
  const captureDefaultConfirmationFrom =
    typeof rawCaptureFrom === "string" && rawCaptureFrom.trim()
      ? rawCaptureFrom.trim().toLowerCase()
      : null;

  const parseDisplayName = (raw: unknown): string | null => {
    if (typeof raw !== "string") return null;
    const parsed = EmailDisplayName.safeParse(raw);
    return parsed.success ? parsed.data : null;
  };
  const captureFromName = parseDisplayName(
    byApp.get("capture")?.configJson?.["defaultConfirmationFromName"],
  );
  const broadcastsRow = byApp.get("broadcasts");
  const broadcastsFromName = broadcastsRow?.enabled
    ? parseDisplayName(broadcastsRow.configJson?.["defaultFromName"])
    : null;
  const defaultFromName = captureFromName ?? broadcastsFromName;

  const readSecretKey = (
    appId: "capture" | "broadcasts",
    requireEnabled: boolean,
  ): { apiKey?: string; error?: string } => {
    const row = byApp.get(appId);
    if (
      !row ||
      (requireEnabled && !row.enabled) ||
      !row.encryptedSecrets ||
      !row.secretKeys.includes("emailApiKey")
    ) {
      return {};
    }
    try {
      const key = resolveAppEncryptionKey();
      const secrets = openAppSecrets(
        row.encryptedSecrets,
        key,
        organizationId,
        appId,
        row.version,
      );
      const apiKey = secrets["emailApiKey"]?.trim();
      return apiKey ? { apiKey } : {};
    } catch {
      return { error: "credentials_unavailable" };
    }
  };

  // Priority 1: explicit transactional Resend key configured on Capture.
  const captureSecret = readSecretKey("capture", false);
  if (captureSecret.error) {
    return { kind: "error", code: captureSecret.error };
  }
  if (captureSecret.apiKey) {
    return {
      kind: "resend",
      apiKey: captureSecret.apiKey,
      captureDefaultConfirmationFrom,
      defaultFromName,
    };
  }

  // Priority 2: respect a registered non-Resend transactional sender (e.g. AgentMail).
  const senderProvider = matchingSender?.providerKind.trim().toLowerCase();
  if (
    senderProvider &&
    senderProvider !== "resend" &&
    senderProvider !== "custom"
  ) {
    return {
      kind: "default_port",
      apiKey: process.env["OWNEVERYTHING_EMAIL_API_KEY"]?.trim() || undefined,
      captureDefaultConfirmationFrom,
      defaultFromName,
    };
  }

  // Priority 3: fall back to Broadcasts' Resend API key when Broadcasts is enabled.
  const broadcastsSecret = readSecretKey("broadcasts", true);
  if (broadcastsSecret.error) {
    return { kind: "error", code: broadcastsSecret.error };
  }
  if (broadcastsSecret.apiKey) {
    return {
      kind: "resend",
      apiKey: broadcastsSecret.apiKey,
      captureDefaultConfirmationFrom,
      defaultFromName,
    };
  }

  // Priority 4: workspace default EmailOutboundPort + OWNEVERYTHING_EMAIL_API_KEY.
  return {
    kind: "default_port",
    apiKey: process.env["OWNEVERYTHING_EMAIL_API_KEY"]?.trim() || undefined,
    captureDefaultConfirmationFrom,
    defaultFromName,
  };
}

/**
 * Core actions over shared entities (ADR 0014). Install it before modules so
 * Projects, Support, Documents, Messaging and customer plugins can invoke
 * `workspace.*` instead of re-implementing directory queries. It also owns
 * unified in-app notifications (ADR 0054) and the audit surface (ADR 0060).
 */
export function createWorkspacePlugin(options?: {
  readonly rolePermissions?: RolePermissions;
}): ServerPlugin {
  return {
    manifest: workspaceManifest,
    install({ actions, bus, configurations, schedules, ports, execute, workers, prompts }) {
    actions.register("workspace", {
      name: "workspace.company.list",
      description:
        "List shared company names by ID for links and pickers; use after to paginate.",
      permission: "customer:read",
      mutation: false,
      riskTier: "read",
      input: ListWorkspaceCompanies,
      output: z.array(WorkspaceCompany),
      authorize: liveMember,
      handler: (input, ctx) =>
        ctx.tx
          .select({ id: companies.id, name: companies.name })
          .from(companies)
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              input.after ? gt(companies.id, input.after) : undefined,
            ),
          )
          .orderBy(companies.id)
          .limit(input.limit),
    });
    actions.register("workspace", {
      name: "workspace.member.list",
      description:
        "List current workspace member names by ID for assignment and sharing; use after to paginate.",
      permission: "member:read",
      mutation: false,
      riskTier: "read",
      // A member's AI client starts most work here (ADR 0076).
      agent: { alwaysLoad: true },
      input: ListWorkspaceMembers,
      output: z.array(WorkspaceMember),
      authorize: liveMember,
      handler: (input, ctx) =>
        ctx.tx
          .select({ id: user.id, name: user.name })
          .from(memberships)
          .innerJoin(user, eq(user.id, memberships.userId))
          .where(
            and(
              eq(memberships.organizationId, ctx.organizationId),
              input.after ? gt(user.id, input.after) : undefined,
            ),
          )
          .orderBy(user.id)
          .limit(input.limit),
    });
    actions.register("workspace", {
      name: "workspace.member.whoami",
      description:
        "Return the acting member's ID, live workspace role, organization ID, and Personal AI token ID.",
      permission: "member:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      personalAiCallable: true,
      input: z.strictObject({}),
      output: z.object({
        memberId: z.string(),
        role: z.enum(["owner", "editor", "viewer"]),
        organizationId: z.string(),
        tokenId: z.string().nullable(),
      }),
      authorize: liveMember,
      handler: async (_input, ctx) => {
        const [membership] = await ctx.tx
          .select({ role: memberships.role })
          .from(memberships)
          .where(
            and(
              eq(memberships.organizationId, ctx.organizationId),
              eq(memberships.userId, ctx.actor.id),
            ),
          );
        if (!membership) {
          throw new ActionError(
            "FORBIDDEN",
            "Current workspace membership is required",
          );
        }
        return {
          memberId: ctx.actor.id,
          role: membership.role,
          organizationId: ctx.organizationId,
          tokenId:
            ctx.actor.kind === "user"
              ? (ctx.actor.personalAi?.tokenId ?? null)
              : null,
        };
      },
    });
    registerAgentCredentialActions(actions, bus);
    registerPersonalTokenActions(actions, bus);
    registerNotificationActions(actions, bus);
    registerAgentIdentityActions(actions, bus);
    registerAuditActions({ actions, bus, configurations, schedules });
    registerAppCatalogActions(actions, bus);
    registerCustomModuleActions(actions, bus, prompts);
    registerUiPluginActions(actions, bus, prompts);
    registerApprovalActions(
      actions,
      bus,
      ports,
      configurations,
      options?.rolePermissions,
    );
    registerConnectionActions(actions, bus);
    registerEmailConnectionActions(actions, bus, ports);
    registerExternalAppActions(actions, bus, ports);
    registerExternalLinkActions(actions);
    registerReconcileSuppressionActions(actions, ports);
    registerWorkspaceEmailActions(actions, bus);

    if (!ports.get(SuppressionReplayPort)) {
      ports.provide(workspaceManifest.name, SuppressionReplayPort, {
        async replaySuppressions(tx, input) {
          let appliedCount = 0;
          for (const item of input.suppressions) {
            if (item.channel !== "email") continue;
            const parsedCreatedAt = new Date(item.createdAt);
            const { created, promoted } = await suppressContactInTx(tx as DbExecutor, bus, {
              organizationId: input.organizationId,
              matchKind: item.matchKind,
              target: item.targetNormalized,
              scope: item.scope,
              reason: item.reason,
              sourceEventId: item.sourceEventId,
              ...(Number.isNaN(parsedCreatedAt.getTime())
                ? {}
                : { createdAt: parsedCreatedAt }),
              actor: { kind: "service", id: SUPPRESSION_RECONCILE },
            });
            if (created || promoted) appliedCount += 1;
          }
          return { appliedCount };
        },
      });
    }

    ports.provide(workspaceManifest.name, EmailDispatchPort, {
      async checkSuppression(dbOrTx, input) {
        const parsed = EmailDispatchCheckInput.parse(input);
        const match = await findActiveSuppression(
          dbOrTx as DbExecutor,
          parsed.organizationId,
          parsed.email,
          parsed.scopes,
        );
        if (!match) return { suppressed: false };
        return {
          suppressed: true,
          scope: match.scope,
          reason: match.reason,
        };
      },
      async dispatchTransactional(dbArg, input) {
        const parsed = EmailDispatchTransactionalInput.parse(input);
        const database = dbArg as Db;
        const senderAddrLower = parsed.senderAddress.trim().toLowerCase();

        let matchingSender:
          | { id: string; providerKind: string }
          | undefined;
        try {
          [matchingSender] = await database
            .select({
              id: emailSenders.id,
              providerKind: emailSenders.providerKind,
            })
            .from(emailSenders)
            .where(
              and(
                eq(emailSenders.organizationId, parsed.organizationId),
                eq(emailSenders.mailLane, "transactional"),
                sql`lower(${emailSenders.fromAddress}) = ${senderAddrLower}`,
              ),
            )
            .orderBy(
              sql`case when ${emailSenders.module} = 'capture' and ${emailSenders.status} = 'active' then 0 when ${emailSenders.module} = 'capture' then 1 when ${emailSenders.status} = 'active' then 2 else 3 end`,
            )
            .limit(1);
        } catch {
          return {
            status: "deferred",
            code: "pre_claim_error",
          };
        }

        const resolvedTransport = await resolveTransactionalEmailTransport(
          database,
          parsed.organizationId,
          matchingSender,
        );
        if (resolvedTransport.kind === "error") {
          return {
            status: "deferred",
            code: resolvedTransport.code,
          };
        }

        const effectiveFromName =
          parsed.fromName ?? resolvedTransport.defaultFromName;
        const outboundMessage = OutboundEmail.parse({
          from: parsed.senderAddress,
          ...(effectiveFromName ? { fromName: effectiveFromName } : {}),
          to: parsed.to,
          ...(parsed.replyTo !== undefined ? { replyTo: parsed.replyTo } : {}),
          subject: parsed.subject,
          text: parsed.text,
          ...(parsed.html !== undefined ? { html: parsed.html } : {}),
          ...(parsed.headers !== undefined ? { headers: parsed.headers } : {}),
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: parsed.idempotencyKey,
        });

        // Backfill a transactional email_senders row for workspaces that already
        // saved Capture's owner-configured defaultConfirmationFrom before auto-registration.
        if (
          !matchingSender &&
          resolvedTransport.captureDefaultConfirmationFrom &&
          resolvedTransport.captureDefaultConfirmationFrom === senderAddrLower
        ) {
          try {
            const ensured = await database.transaction((tx) =>
              ensureCaptureTransactionalSenderInTx(
                tx,
                parsed.organizationId,
                senderAddrLower,
              ),
            );
            if (ensured) matchingSender = ensured;
          } catch (err) {
            if (err instanceof ActionError) {
              return { status: "rejected", code: "sender_not_configured" };
            }
            return { status: "deferred", code: "pre_claim_error" };
          }
        }

        const useResend = resolvedTransport.kind === "resend";
        const senderProvider = matchingSender?.providerKind.trim().toLowerCase();
        const senderIdForDispatch =
          matchingSender &&
          (!useResend ||
            senderProvider === "resend" ||
            senderProvider === "custom")
            ? matchingSender.id
            : undefined;

        let outcome: Awaited<ReturnType<typeof dispatchOutboundEmail>>;
        try {
          outcome = await dispatchOutboundEmail({
            db: database,
            bus,
            ports,
            organizationId: parsed.organizationId,
            sourceModule: "capture",
            mailLaneHint: "transactional",
            ...(senderIdForDispatch ? { senderId: senderIdForDispatch } : {}),
            ...(parsed.checkSuppressionScopes?.length
              ? { checkSuppressionScopes: parsed.checkSuppressionScopes }
              : {}),
            credentials: resolvedTransport.apiKey
              ? { apiKey: resolvedTransport.apiKey }
              : {},
            ...(useResend
              ? {
                  overrideAdapter: createResendTransactionalOutbound({
                    baseUrl: resolveResendTransactionalApiUrl(),
                  }),
                }
              : {}),
            message: outboundMessage,
          });
        } catch (err) {
          if (err instanceof PreClaimDispatchError) {
            return {
              status: "deferred",
              code: "pre_claim_error",
            };
          }
          return {
            status: "uncertain",
            code: "dispatch_error",
          };
        }

        if (outcome.status === "accepted") {
          return {
            status: "sent",
            providerMessageId: outcome.providerMessageId,
          };
        }
        if (outcome.status === "uncertain") {
          return {
            status: "uncertain",
            code: outcome.errorCode,
          };
        }
        if (outcome.status === "blocked") {
          if (outcome.blockReason === "send_barrier") {
            return { status: "deferred", code: "send_barrier" };
          }
          return outcome.blockReason === "suppressed"
            ? { status: "suppressed", code: "suppressed" }
            : { status: "rejected", code: outcome.blockReason };
        }
        return {
          status: "rejected",
          code: outcome.code,
        };
      },
    });

    // Out-of-app alerts for pending approvals (ADR 0063). The subscriber only
    // queues; the worker loop below makes the provider call. Without a
    // `notifications.delivery` adapter nothing is queued.
    registerNotificationDeliveryActions(actions, bus, ports);
    bus.subscribe<{ approvalId: string; vetoExpiresAt?: string | null }>(
      "workspace.approval.requested",
      async (event) => {
        const kind = event.payload.vetoExpiresAt
          ? "approval-veto-window"
          : "approval-requested";
        if (!ports.get(NotificationDeliveryPort) && kind !== "approval-veto-window") {
          return;
        }
        await execute(
          "workspace.notificationDelivery.enqueue",
          { kind, subjectId: event.payload.approvalId },
          notificationDeliveryPrincipal(event.organizationId),
          // One key per event: a redelivered event replays its recorded result.
          `notification-delivery:${event.id}`,
        );
      },
    );

    // Durable live-workspace suppression mirroring (ADR 0087): when a
    // `suppressions.mirror` adapter is installed, the subscriber only enqueues
    // the suppression ID (zero PII, zero HTTP in the outbox tx) and isolates
    // any enqueue error so co-subscribers like broadcasts sync are never
    // blocked. The dedicated `suppression-mirror` worker performs the signed
    // HTTP call out-of-band outside any DB transaction.
    registerSuppressionMirrorActions(actions);
    const MirrorableSuppressionAddedPayload = z.object({
      id: z.uuid(),
      matchKind: z.enum(["address", "domain"]),
      scope: z.enum(["marketing_all", "outbound", "broadcast"]),
      reason: z.string(),
    });
    bus.subscribe("workspace.suppression.added", async (event) => {
      if (
        event.actor.kind === "service" &&
        event.actor.id === SUPPRESSION_RECONCILE
      ) {
        return;
      }
      if (!ports.get(SuppressionMirrorPort)) return;

      const parsed = MirrorableSuppressionAddedPayload.safeParse(event.payload);
      if (!parsed.success) return;
      if (
        parsed.data.reason !== "unsubscribe" &&
        parsed.data.reason !== "hard_bounce" &&
        parsed.data.reason !== "complaint"
      ) {
        return;
      }

      try {
        await execute(
          "workspace.suppressionMirror.enqueue",
          { suppressionId: parsed.data.id },
          suppressionMirrorPrincipal(event.organizationId),
          `suppression-mirror:${event.id}`,
        );
      } catch (error) {
        console.warn(
          `[workspace] failed to enqueue suppression mirror for ${parsed.data.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
    workers?.register(workspaceManifest.name, {
      id: "suppression-mirror",
      description:
        "Mirror queued live compliance suppressions to the Control Plane buffer outside DB transactions.",
      idleIntervalMs: 5000,
      busyIntervalMs: 250,
      wakeActions: [
        "workspace.suppression.add",
        "workspace.suppressionMirror.enqueue",
      ],
      readiness({ ports }) {
        return ports.get(SuppressionMirrorPort)
          ? { ready: true }
          : {
              ready: false,
              reason: "No suppressions.mirror adapter is installed",
            };
      },
      async nextWakeAt({ db, organizationId, ports }) {
        if (!ports.get(SuppressionMirrorPort)) return null;
        const [queued] = await db
          .select({
            nextAt: sql<Date | string | null>`min(${workspaceSuppressionMirrors.nextAttemptAt})`,
          })
          .from(workspaceSuppressionMirrors)
          .where(
            and(
              eq(workspaceSuppressionMirrors.organizationId, organizationId),
              eq(workspaceSuppressionMirrors.status, "queued"),
            ),
          );
        const [sending] = await db
          .select({
            nextLease: sql<Date | string | null>`min(${workspaceSuppressionMirrors.leaseExpiresAt})`,
          })
          .from(workspaceSuppressionMirrors)
          .where(
            and(
              eq(workspaceSuppressionMirrors.organizationId, organizationId),
              eq(workspaceSuppressionMirrors.status, "sending"),
              isNotNull(workspaceSuppressionMirrors.leaseExpiresAt),
            ),
          );
        const candidates = [queued?.nextAt, sending?.nextLease]
          .map((value) => {
            if (!value) return null;
            const date = value instanceof Date ? value : new Date(value);
            return Number.isNaN(date.getTime()) ? null : date;
          })
          .filter((date): date is Date => date !== null);
        if (candidates.length === 0) return null;
        return new Date(Math.min(...candidates.map((date) => date.getTime())));
      },
      runOnce({ db, ports, organizationId, signal }) {
        return runSuppressionMirrorOnce({ db, ports }, organizationId, {
          signal,
        });
      },
    });
    workers?.register(workspaceManifest.name, {
      id: "notification-delivery",
      description:
        "Deliver queued out-of-app alerts, such as approval cards, through the notifications.delivery adapter.",
      // A card a few seconds late is fine; an idle workspace is polled gently.
      idleIntervalMs: 5000,
      busyIntervalMs: 250,
      readiness({ ports }) {
        return ports.get(NotificationDeliveryPort)
          ? { ready: true }
          : {
              ready: false,
              reason: "No notifications.delivery adapter is installed",
            };
      },
      async nextWakeAt({ db, organizationId, ports }) {
        if (!ports.get(NotificationDeliveryPort)) return null;
        const [queued] = await db
          .select({
            nextAt: sql<Date | string | null>`min(${workspaceNotificationDeliveries.nextAttemptAt})`,
          })
          .from(workspaceNotificationDeliveries)
          .where(
            and(
              eq(workspaceNotificationDeliveries.organizationId, organizationId),
              eq(workspaceNotificationDeliveries.status, "queued"),
            ),
          );
        const [sending] = await db
          .select({
            nextLease: sql<Date | string | null>`min(${workspaceNotificationDeliveries.leaseExpiresAt})`,
          })
          .from(workspaceNotificationDeliveries)
          .where(
            and(
              eq(workspaceNotificationDeliveries.organizationId, organizationId),
              eq(workspaceNotificationDeliveries.status, "sending"),
              isNotNull(workspaceNotificationDeliveries.leaseExpiresAt),
            ),
          );
        const candidates = [queued?.nextAt, sending?.nextLease]
          .map((value) => {
            if (!value) return null;
            const date = value instanceof Date ? value : new Date(value);
            return Number.isNaN(date.getTime()) ? null : date;
          })
          .filter((date): date is Date => date !== null);
        if (candidates.length === 0) return null;
        return new Date(Math.min(...candidates.map((date) => date.getTime())));
      },
      runOnce({ db, runtime, ports, organizationId, signal }) {
        return runNotificationDeliveryOnce(
          { db, runtime, ports },
          organizationId,
          { signal },
        );
      },
    });
    workers?.register(workspaceManifest.name, {
      id: "email-reconcile",
      description:
        "Reconcile expired claimed outbound email dispatch leases to uncertain.",
      idleIntervalMs: 5000,
      busyIntervalMs: 250,
      wakeActions: [
        "workspace.email.dispatch.reconcile",
        "support.reply.send",
        "inbox.reply.approve",
      ],
      async nextWakeAt({ db, organizationId }) {
        const [earliest] = await db
          .select({
            nextAt: sql<Date | string | null>`min(${emailDispatches.leaseExpiresAt})`,
          })
          .from(emailDispatches)
          .where(
            and(
              eq(emailDispatches.organizationId, organizationId),
              eq(emailDispatches.status, "claimed"),
              isNotNull(emailDispatches.leaseExpiresAt),
            ),
          );
        const candidates: number[] = [];
        const value = earliest?.nextAt;
        if (value) {
          const date = value instanceof Date ? value : new Date(value);
          if (!Number.isNaN(date.getTime())) {
            candidates.push(date.getTime() + 5);
          }
        }
        const inFlight = earliestPendingInFlightClaim(organizationId);
        if (inFlight) {
          candidates.push(inFlight.getTime() + 5);
        }
        if (candidates.length === 0) return null;
        return new Date(Math.min(...candidates));
      },
      async runOnce({ db, organizationId }) {
        const reconciled = await reconcileExpiredEmailDispatches(
          db,
          bus,
          organizationId,
        );
        return reconciled > 0;
      },
    });
    workers?.register(workspaceManifest.name, {
      id: "approval-lifecycle",
      description:
        "Expire overdue pending approval requests and execute or escalate due veto-window approvals with zero idle polling.",
      idleIntervalMs: 5000,
      busyIntervalMs: 250,
      wakeActions: [
        "workspace.approval.expireSweep",
        "workspace.approval.requested",
      ],
      async nextWakeAt({ db, organizationId }) {
        const [earliestPending] = await db
          .select({
            nextAt: sql<Date | string | null>`min(${workspaceApprovals.expiresAt})`,
          })
          .from(workspaceApprovals)
          .where(
            and(
              eq(workspaceApprovals.organizationId, organizationId),
              eq(workspaceApprovals.status, "pending"),
              isNotNull(workspaceApprovals.expiresAt),
            ),
          );
        const [earliestVeto] = await db
          .select({
            nextAt: sql<Date | string | null>`min(${workspaceApprovals.vetoExpiresAt})`,
          })
          .from(workspaceApprovals)
          .where(
            and(
              eq(workspaceApprovals.organizationId, organizationId),
              eq(workspaceApprovals.status, "pending_veto"),
              isNotNull(workspaceApprovals.vetoExpiresAt),
            ),
          );
        const [earliestCheckIn] = await db
          .select({
            nextAt: sql<Date | string | null>`min(${workspaceGrantState.nextCheckInDueAt})`,
          })
          .from(workspaceGrantState)
          .where(
            and(
              eq(workspaceGrantState.organizationId, organizationId),
              isNotNull(workspaceGrantState.nextCheckInDueAt),
              isNull(workspaceGrantState.pausedAt),
              isNull(workspaceGrantState.degradedToVetoAt),
            ),
          );
        const [earliestDormancyAnchor] = await db
          .select({
            anchorAt: sql<Date | string | null>`min(coalesce(greatest(${workspaceGrantState.lastExecutedAt}, ${workspaceGrantState.lastCheckedInAt}), ${workspaceGrantState.lastExecutedAt}, ${workspaceGrantState.lastCheckedInAt}))`,
          })
          .from(workspaceGrantState)
          .where(
            and(
              eq(workspaceGrantState.organizationId, organizationId),
              isNotNull(workspaceGrantState.nextCheckInDueAt),
              isNull(workspaceGrantState.pausedAt),
              isNull(workspaceGrantState.dormantExpiredAt),
            ),
          );
        const dormancyDueMs = earliestDormancyAnchor?.anchorAt
          ? (() => {
              const d =
                earliestDormancyAnchor.anchorAt instanceof Date
                  ? earliestDormancyAnchor.anchorAt
                  : new Date(earliestDormancyAnchor.anchorAt);
              return Number.isNaN(d.getTime())
                ? null
                : d.getTime() + ONGOING_DORMANCY_MS + 5;
            })()
          : null;
        const candidates = [
          ...[earliestPending?.nextAt, earliestVeto?.nextAt, earliestCheckIn?.nextAt]
            .map((value) => {
              if (!value) return null;
              const date = value instanceof Date ? value : new Date(value);
              return Number.isNaN(date.getTime()) ? null : date.getTime() + 5;
            }),
          dormancyDueMs,
        ].filter((ms): ms is number => ms !== null);
        if (candidates.length === 0) return null;
        return new Date(Math.min(...candidates));
      },
      async runOnce({ db, runtime, organizationId }) {
        const [due] = await db
          .select({ id: workspaceApprovals.id })
          .from(workspaceApprovals)
          .where(
            and(
              eq(workspaceApprovals.organizationId, organizationId),
              or(
                and(
                  eq(workspaceApprovals.status, "pending"),
                  isNotNull(workspaceApprovals.expiresAt),
                  sql`${workspaceApprovals.expiresAt} <= clock_timestamp()`,
                ),
                and(
                  eq(workspaceApprovals.status, "pending_veto"),
                  isNotNull(workspaceApprovals.vetoExpiresAt),
                  sql`${workspaceApprovals.vetoExpiresAt} <= clock_timestamp()`,
                ),
              ),
            ),
          )
          .limit(1);
        const [dueGrant] = due
          ? [undefined]
          : await db
              .select({ grantId: workspaceGrantState.grantId })
              .from(workspaceGrantState)
              .where(
                and(
                  eq(workspaceGrantState.organizationId, organizationId),
                  isNull(workspaceGrantState.pausedAt),
                  isNotNull(workspaceGrantState.nextCheckInDueAt),
                  or(
                    and(
                      isNull(workspaceGrantState.degradedToVetoAt),
                      sql`${workspaceGrantState.nextCheckInDueAt} <= clock_timestamp()`,
                    ),
                    and(
                      isNull(workspaceGrantState.dormantExpiredAt),
                      sql`coalesce(greatest(${workspaceGrantState.lastExecutedAt}, ${workspaceGrantState.lastCheckedInAt}), ${workspaceGrantState.lastExecutedAt}, ${workspaceGrantState.lastCheckedInAt}) <= clock_timestamp() - interval '30 days'`,
                    ),
                  ),
                ),
              )
              .limit(1);
        let dueStandingSuspension = false;
        if (!due && !dueGrant) {
          const { content: livePolicy } = await loadApprovalPolicyStrict(
            db,
            organizationId,
          );
          const enabledGrantCreators = [
            ...new Set(
              livePolicy.trustGrants
                .filter((g) => g.enabled && g.createdByUserId)
                .map((g) => g.createdByUserId),
            ),
          ];
          if (enabledGrantCreators.length > 0) {
            const [ownerRows, stateRows] = await Promise.all([
              db
                .select({ userId: memberships.userId, role: memberships.role })
                .from(memberships)
                .where(
                  and(
                    eq(memberships.organizationId, organizationId),
                    inArray(memberships.userId, enabledGrantCreators),
                  ),
                ),
              db
                .select({
                  grantId: workspaceGrantState.grantId,
                  pausedAt: workspaceGrantState.pausedAt,
                })
                .from(workspaceGrantState)
                .where(eq(workspaceGrantState.organizationId, organizationId)),
            ]);
            const roleByUser = new Map(ownerRows.map((m) => [m.userId, m.role]));
            const stateByGrant = new Map(
              stateRows.map((s) => [s.grantId, s.pausedAt]),
            );
            dueStandingSuspension = livePolicy.trustGrants.some(
              (g) =>
                g.enabled &&
                roleByUser.get(g.createdByUserId) !== "owner" &&
                (stateByGrant.get(g.id) ?? null) === null,
            );
          }
        }
        if (!due && !dueGrant && !dueStandingSuspension) return false;
        const result = (await runtime.execute(
          "workspace.approval.expireSweep",
          { limit: 100 },
          {
            organizationId,
            actor: { kind: "service", id: "workspace:approval-lifecycle" },
            permissions: [APPROVAL_MANAGE],
          },
          `approval-expire-sweep:${organizationId}:${randomUUID()}`,
        )) as {
          expiredCount: number;
          vetoExecutedCount?: number;
          vetoEscalatedCount?: number;
          grantLifecycleUpdatedCount?: number;
        };
        return (
          result.expiredCount +
            (result.vetoExecutedCount ?? 0) +
            (result.vetoEscalatedCount ?? 0) +
            (result.grantLifecycleUpdatedCount ?? 0) >
          0
        );
      },
    });
  },
  };
}

export const workspacePlugin: ServerPlugin = createWorkspacePlugin();
