import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, lt, lte, sql } from "drizzle-orm";
import {
  ClaimCaptureDoiInput,
  ClaimCaptureDoiResult,
  EmailAddress,
  EmailDispatchPort,
  FinishCaptureDoiInput,
  FinishCaptureDoiResult,
} from "@owneverything/contracts";
import {
  ActionError,
  type PortRegistry,
  type ServerPlugin,
  type WorkerLoopContext,
} from "@owneverything/core";
import { CAPTURE_DOI_WORKER_SERVICE } from "./index.ts";
import { consumeRateLimit } from "./rate-limit.ts";
import {
  captureForms,
  captureSubmissions,
  captureVerificationTokens,
} from "./schema.ts";
import { readCaptureAppConfig } from "./shared.ts";
import { signDoiToken } from "./tokens.ts";

const DOI_LEASE_MS = 60_000;
const DOI_MAX_DEFER_RETRIES = 5;
const DOI_ADDR_CAP_PER_24H = 3;
const DOI_FORM_ADDR_CAP_PER_24H = 2;
const DOI_FORM_CAP_PER_1H = 50;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hashEmail(emailNormalized: string): string {
  return createHash("sha256").update(emailNormalized).digest("hex");
}

function isValidHttpUrl(raw: string | undefined): raw is string {
  if (!raw?.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function registerDoiActionsAndWorker(params: {
  actions: Parameters<ServerPlugin["install"]>[0]["actions"];
  ports: PortRegistry;
  workers: Parameters<ServerPlugin["install"]>[0]["workers"];
  tokenSecret: string | undefined;
  publicBaseUrl: string | undefined;
}) {
  const { actions, ports, workers, tokenSecret, publicBaseUrl } = params;

  actions.register("capture", {
    name: "capture.doi.claim",
    description:
      "Service-only action to reclaim expired sending leases into uncertain and claim one pending DOI verification token.",
    permission: "capture:ingest",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: ClaimCaptureDoiInput,
    output: ClaimCaptureDoiResult,
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind !== "service") {
        throw new ActionError(
          "FORBIDDEN",
          "Only service principals may invoke capture.doi.claim",
        );
      }
    },
    handler: async (_input, ctx) => {
      const now = new Date();

      // Step 1a: Reclaim stale "sending" leases into "uncertain" (NEVER blind-retry).
      const staleRows = await ctx.tx
        .select({ id: captureVerificationTokens.id })
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, ctx.organizationId),
            eq(captureVerificationTokens.dispatchStatus, "sending"),
            lt(captureVerificationTokens.leaseExpiresAt, now),
          ),
        )
        .for("update");

      let reclaimedCount = 0;
      if (staleRows.length > 0) {
        await ctx.tx
          .update(captureVerificationTokens)
          .set({
            dispatchStatus: "uncertain",
            dispatchError: "Lease expired before delivery result recorded",
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(captureVerificationTokens.organizationId, ctx.organizationId),
              eq(captureVerificationTokens.dispatchStatus, "sending"),
              lt(captureVerificationTokens.leaseExpiresAt, now),
            ),
          );
        reclaimedCount = staleRows.length;
      }

      // Step 1b: Expire un-dispatched pending tokens whose expiresAt has passed.
      await ctx.tx
        .update(captureVerificationTokens)
        .set({
          status: "expired",
          dispatchStatus: "rejected",
          dispatchError: "expired",
          updatedAt: now,
        })
        .where(
          and(
            eq(captureVerificationTokens.organizationId, ctx.organizationId),
            eq(captureVerificationTokens.dispatchStatus, "pending"),
            eq(captureVerificationTokens.status, "pending"),
            lte(captureVerificationTokens.expiresAt, now),
          ),
        );

      // Step 1c: Claim one pending token (FOR UPDATE SKIP LOCKED).
      const [candidate] = await ctx.tx
        .select()
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, ctx.organizationId),
            eq(captureVerificationTokens.dispatchStatus, "pending"),
            eq(captureVerificationTokens.status, "pending"),
            gt(captureVerificationTokens.expiresAt, now),
          ),
        )
        .orderBy(asc(captureVerificationTokens.createdAt))
        .limit(1)
        .for("update", { skipLocked: true });

      if (!candidate) {
        return ClaimCaptureDoiResult.parse({ claimed: null, reclaimedCount });
      }

      const [form] = await ctx.tx
        .select()
        .from(captureForms)
        .where(
          and(
            eq(captureForms.organizationId, ctx.organizationId),
            eq(captureForms.id, candidate.formId),
          ),
        )
        .limit(1);

      if (!form || form.status !== "active") {
        await ctx.tx
          .update(captureVerificationTokens)
          .set({
            status: "revoked",
            dispatchStatus: "rejected",
            dispatchError: form ? "form_inactive" : "form_unavailable",
            updatedAt: now,
          })
          .where(
            and(
              eq(captureVerificationTokens.organizationId, ctx.organizationId),
              eq(captureVerificationTokens.id, candidate.id),
            ),
          );
        return ClaimCaptureDoiResult.parse({ claimed: null, reclaimedCount });
      }

      // Anti-bombing send caps: charge quota once per logical token (deferred retries do not re-burn caps)
      const quotaAlreadyCharged =
        candidate.claimedAt !== null ||
        candidate.dispatchError === "send_barrier" ||
        (candidate.dispatchError?.startsWith("deferred:") ?? false);
      const emailHash = hashEmail(candidate.emailNormalized);
      const formAddrCap = quotaAlreadyCharged
        ? { allowed: true }
        : await consumeRateLimit(ctx.tx, {
            organizationId: ctx.organizationId,
            scopeKey: `doi:form_addr:${form.id}:${emailHash}`,
            limit: DOI_FORM_ADDR_CAP_PER_24H,
            windowSeconds: 86_400,
            now,
          });
      const formCap =
        !quotaAlreadyCharged && formAddrCap.allowed
          ? await consumeRateLimit(ctx.tx, {
              organizationId: ctx.organizationId,
              scopeKey: `doi:form:${form.id}`,
              limit: DOI_FORM_CAP_PER_1H,
              windowSeconds: 3_600,
              now,
            })
          : { allowed: true };
      const addrCap =
        !quotaAlreadyCharged && formAddrCap.allowed && formCap.allowed
          ? await consumeRateLimit(ctx.tx, {
              organizationId: ctx.organizationId,
              scopeKey: `doi:addr:${emailHash}`,
              limit: DOI_ADDR_CAP_PER_24H,
              windowSeconds: 86_400,
              now,
            })
          : { allowed: true };

      if (!addrCap.allowed || !formAddrCap.allowed || !formCap.allowed) {
        await ctx.tx
          .update(captureVerificationTokens)
          .set({
            status: "revoked",
            dispatchStatus: "rejected",
            dispatchError: "rate_limited",
            updatedAt: now,
          })
          .where(
            and(
              eq(captureVerificationTokens.organizationId, ctx.organizationId),
              eq(captureVerificationTokens.id, candidate.id),
            ),
          );
        return ClaimCaptureDoiResult.parse({ claimed: null, reclaimedCount });
      }

      const emailDispatch = ports.get(EmailDispatchPort);
      if (!emailDispatch) {
        await ctx.tx
          .update(captureVerificationTokens)
          .set({
            dispatchStatus: "rejected",
            dispatchError: "email_dispatch_unbound",
            updatedAt: now,
          })
          .where(
            and(
              eq(captureVerificationTokens.organizationId, ctx.organizationId),
              eq(captureVerificationTokens.id, candidate.id),
            ),
          );
        return ClaimCaptureDoiResult.parse({ claimed: null, reclaimedCount });
      }

      const suppression = await emailDispatch.checkSuppression(ctx.tx, {
        organizationId: ctx.organizationId,
        email: candidate.emailNormalized,
        scopes: ["marketing_all"],
      });
      if (suppression.suppressed) {
        await ctx.tx
          .update(captureVerificationTokens)
          .set({
            status: "revoked",
            dispatchStatus: "suppressed",
            dispatchError: suppression.reason?.slice(0, 500) ?? "suppressed",
            updatedAt: now,
          })
          .where(
            and(
              eq(captureVerificationTokens.organizationId, ctx.organizationId),
              eq(captureVerificationTokens.id, candidate.id),
            ),
          );
        await ctx.tx
          .update(captureSubmissions)
          .set({
            status: "suppressed",
            version: sql`${captureSubmissions.version} + 1`,
          })
          .where(
            and(
              eq(captureSubmissions.organizationId, ctx.organizationId),
              eq(captureSubmissions.id, candidate.submissionId),
            ),
          );
        return ClaimCaptureDoiResult.parse({ claimed: null, reclaimedCount });
      }

      const appConfig = await readCaptureAppConfig(ctx.tx, ctx.organizationId);
      const rawSender =
        form.confirmationFrom ?? appConfig.defaultConfirmationFrom ?? "";
      const parsedSender = EmailAddress.safeParse(rawSender);
      if (!parsedSender.success) {
        await ctx.tx
          .update(captureVerificationTokens)
          .set({
            dispatchStatus: "rejected",
            dispatchError: "sender_unconfigured",
            updatedAt: now,
          })
          .where(
            and(
              eq(captureVerificationTokens.organizationId, ctx.organizationId),
              eq(captureVerificationTokens.id, candidate.id),
            ),
          );
        return ClaimCaptureDoiResult.parse({ claimed: null, reclaimedCount });
      }

      const leaseExpiresAt = new Date(now.getTime() + DOI_LEASE_MS);
      await ctx.tx
        .update(captureVerificationTokens)
        .set({
          dispatchStatus: "sending",
          claimedAt: now,
          leaseExpiresAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(captureVerificationTokens.organizationId, ctx.organizationId),
            eq(captureVerificationTokens.id, candidate.id),
          ),
        );

      const subject = (
        form.confirmationSubject?.trim() || `Confirm your submission to ${form.name}`
      )
        .replace(/[\r\n]+/g, " ")
        .slice(0, 300);
      const bodyText =
        form.confirmationBodyText?.trim() ||
        `Please confirm your submission to ${form.name} by opening the link below:`;

      return ClaimCaptureDoiResult.parse({
        claimed: {
          tokenId: candidate.id,
          submissionId: candidate.submissionId,
          formId: candidate.formId,
          formSlug: form.slug,
          emailNormalized: candidate.emailNormalized,
          senderAddress: parsedSender.data,
          fromName: appConfig.defaultConfirmationFromName,
          subject,
          bodyText,
          expiresUnix: Math.floor(candidate.expiresAt.getTime() / 1000),
        },
        reclaimedCount,
      });
    },
  });

  actions.register("capture", {
    name: "capture.doi.finish",
    description:
      "Service-only action to record the transactional email dispatch result for a claimed DOI token.",
    permission: "capture:ingest",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: FinishCaptureDoiInput,
    output: FinishCaptureDoiResult,
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind !== "service") {
        throw new ActionError(
          "FORBIDDEN",
          "Only service principals may invoke capture.doi.finish",
        );
      }
    },
    handler: async (input, ctx) => {
      const [tokenRow] = await ctx.tx
        .select()
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, ctx.organizationId),
            eq(captureVerificationTokens.id, input.tokenId),
          ),
        )
        .for("update");
      if (!tokenRow) {
        throw new ActionError("NOT_FOUND", "Verification token is unavailable");
      }

      const now = new Date();
      if (input.dispatchStatus === "deferred") {
        const prevMatch = /^deferred:(\d+):/.exec(tokenRow.dispatchError ?? "");
        const prevAttempts = prevMatch ? Number(prevMatch[1]) : 0;
        const isSendBarrier = input.dispatchError === "send_barrier";
        if (!isSendBarrier && prevAttempts + 1 > DOI_MAX_DEFER_RETRIES) {
          await ctx.tx
            .update(captureVerificationTokens)
            .set({
              dispatchStatus: "rejected",
              dispatchError: "max_defer_retries_exceeded",
              leaseExpiresAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(captureVerificationTokens.organizationId, ctx.organizationId),
                eq(captureVerificationTokens.id, tokenRow.id),
              ),
            );
          return FinishCaptureDoiResult.parse({
            tokenId: tokenRow.id,
            dispatchStatus: "rejected",
          });
        }
        const nextError = isSendBarrier
          ? "send_barrier"
          : `deferred:${prevAttempts + 1}:${(input.dispatchError ?? "deferred").slice(0, 450)}`;
        await ctx.tx
          .update(captureVerificationTokens)
          .set({
            dispatchStatus: "pending",
            dispatchError: nextError,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(captureVerificationTokens.organizationId, ctx.organizationId),
              eq(captureVerificationTokens.id, tokenRow.id),
            ),
          );
        return FinishCaptureDoiResult.parse({
          tokenId: tokenRow.id,
          dispatchStatus: "pending",
        });
      }

      await ctx.tx
        .update(captureVerificationTokens)
        .set({
          dispatchStatus: input.dispatchStatus,
          ...(input.dispatchStatus === "suppressed" ? { status: "revoked" } : {}),
          providerMessageId: input.providerMessageId ?? null,
          dispatchError: input.dispatchError ?? null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(captureVerificationTokens.organizationId, ctx.organizationId),
            eq(captureVerificationTokens.id, tokenRow.id),
          ),
        );

      if (input.dispatchStatus === "suppressed") {
        await ctx.tx
          .update(captureSubmissions)
          .set({
            status: "suppressed",
            version: sql`${captureSubmissions.version} + 1`,
          })
          .where(
            and(
              eq(captureSubmissions.organizationId, ctx.organizationId),
              eq(captureSubmissions.id, tokenRow.submissionId),
            ),
          );
      }

      return FinishCaptureDoiResult.parse({
        tokenId: tokenRow.id,
        dispatchStatus: input.dispatchStatus,
      });
    },
  });

  workers?.register("capture", {
    id: "doi-dispatch",
    description:
      "Claims pending capture double opt-in verification tokens, dispatches confirmation emails via EmailDispatchPort, and records delivery outcomes.",
    idleIntervalMs: 1000,
    busyIntervalMs: 50,
    requiresSendBarrierClear: true,
    wakeActions: [
      "capture.public.submit",
      "workspace.suppression.reconcile",
      "workspace.email.barrier.clear",
    ],
    readiness: ({ ports: portRegistry }) => {
      if (!tokenSecret) {
        return {
          ready: false,
          reason: "Capture tokenSecret is not configured",
        };
      }
      if (!isValidHttpUrl(publicBaseUrl)) {
        return {
          ready: false,
          reason: "OWNEVERYTHING_PUBLIC_URL is not configured",
        };
      }
      if (!portRegistry.get(EmailDispatchPort)) {
        return {
          ready: false,
          reason: "EmailDispatchPort is not bound",
        };
      }
      return { ready: true };
    },
    nextWakeAt: async ({ db, organizationId }) => {
      const now = new Date();
      const [pendingRow] = await db
        .select({
          nextAt: sql<Date | string | null>`min(${captureVerificationTokens.createdAt})`,
        })
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, organizationId),
            eq(captureVerificationTokens.dispatchStatus, "pending"),
            eq(captureVerificationTokens.status, "pending"),
            gt(captureVerificationTokens.expiresAt, now),
          ),
        );

      const [sendingRow] = await db
        .select({
          nextAt: sql<Date | string | null>`min(${captureVerificationTokens.leaseExpiresAt})`,
        })
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, organizationId),
            eq(captureVerificationTokens.dispatchStatus, "sending"),
          ),
        );

      const candidates = [pendingRow?.nextAt, sendingRow?.nextAt]
        .filter((v): v is Date | string => v !== null && v !== undefined)
        .map((v) => (v instanceof Date ? v : new Date(v)))
        .filter((d) => !Number.isNaN(d.getTime()));

      if (candidates.length === 0) return null;
      candidates.sort((a, b) => a.getTime() - b.getTime());
      return candidates[0]!;
    },
    runOnce: async (workerCtx: WorkerLoopContext) => {
      if (!tokenSecret || !isValidHttpUrl(publicBaseUrl)) {
        return false;
      }
      const emailDispatch = workerCtx.ports.get(EmailDispatchPort);
      if (!emailDispatch) {
        return false;
      }

      const servicePrincipal = {
        organizationId: workerCtx.organizationId,
        actor: { kind: "service" as const, id: CAPTURE_DOI_WORKER_SERVICE },
        permissions: ["capture:ingest"],
      };

      const claimResult = ClaimCaptureDoiResult.parse(
        await workerCtx.runtime.execute(
          "capture.doi.claim",
          {},
          {
            ...servicePrincipal,
            allowedActions: ["capture.doi.claim"],
          },
          `capture.doi.claim:${workerCtx.organizationId}:${Date.now()}:${Math.random()}`,
        ),
      );

      if (!claimResult.claimed) {
        return claimResult.reclaimedCount > 0;
      }

      const item = claimResult.claimed;
      const token = signDoiToken({
        tokenSecret,
        organizationId: workerCtx.organizationId,
        formSlug: item.formSlug,
        tokenId: item.tokenId,
        expiresUnix: item.expiresUnix,
      });
      const base = publicBaseUrl.trim().replace(/\/+$/, "");
      const confirmUrl = `${base}/p/f/${encodeURIComponent(item.formSlug)}/confirm?token=${encodeURIComponent(token)}`;
      const text = `${item.bodyText}\n\n${confirmUrl}`;
      const html = [
        `<p>${escapeHtml(item.bodyText)}</p>`,
        `<p><a href="${escapeHtml(confirmUrl)}">Confirm submission</a></p>`,
      ].join("\n");

      let dispatchStatus:
        | "queued"
        | "deferred"
        | "sent"
        | "suppressed"
        | "rejected"
        | "uncertain" = "uncertain";
      let providerMessageId: string | null = null;
      let dispatchError: string | null = null;

      try {
        const dispatched = await emailDispatch.dispatchTransactional(
          workerCtx.db,
          {
            organizationId: workerCtx.organizationId,
            senderAddress: item.senderAddress,
            ...(item.fromName ? { fromName: item.fromName } : {}),
            to: item.emailNormalized,
            subject: item.subject,
            text,
            html,
            idempotencyKey: `capture:doi:${item.tokenId}`,
            checkSuppressionScopes: ["marketing_all"],
          },
        );
        dispatchStatus = dispatched.status;
        providerMessageId = dispatched.providerMessageId ?? null;
        dispatchError = dispatched.code ?? null;
      } catch (err) {
        dispatchStatus = "uncertain";
        dispatchError =
          err instanceof Error
            ? err.message.slice(0, 500)
            : "Transactional dispatch failed";
      }

      const finishIdempotencyKey =
        dispatchStatus === "deferred"
          ? `capture.doi.finish:${item.tokenId}:defer:${randomUUID()}`
          : `capture.doi.finish:${item.tokenId}`;

      await workerCtx.runtime.execute(
        "capture.doi.finish",
        {
          tokenId: item.tokenId,
          dispatchStatus,
          providerMessageId,
          dispatchError,
        },
        {
          ...servicePrincipal,
          allowedActions: ["capture.doi.finish"],
        },
        finishIdempotencyKey,
      );

      return dispatchStatus !== "deferred";
    },
  });
}
