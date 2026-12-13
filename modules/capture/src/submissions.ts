import { randomUUID } from "node:crypto";
import { and, desc, eq, lt, or } from "drizzle-orm";
import { z } from "zod";
import {
  CaptureAttributionPage,
  CaptureIngestSnapshot,
  CaptureSubmissionPage,
  CaptureSubmissionRecord,
  CrmLeadIngestResult,
  EmailDispatchPort,
  GetCaptureSubmission,
  GetCaptureSubmissionForSyncInput,
  GetCaptureSubmissionForSyncResult,
  ListCaptureAttributions,
  ListCaptureSubmissions,
  PublicConfirmCaptureInput,
  PublicConfirmCaptureResult,
  PublicSubmitCaptureInput,
  PublicSubmitCaptureResult,
  RecordCaptureSyncInput,
  RetryCaptureCrmSync,
  type CaptureFormField,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type PortRegistry,
  type ServerPlugin,
} from "@owneverything/core";
import {
  loadFirstAndLastTouch,
  recordCaptureAttribution,
  toCaptureAttributionRecord,
} from "./attribution.ts";
import {
  CAPTURE_CRM_INGEST_SERVICE,
  CAPTURE_PUBLIC_CONFIRM_SERVICE,
  CAPTURE_PUBLIC_FORM_SERVICE,
} from "./index.ts";
import { validateCaptureRedirectUrl } from "./redirect.ts";
import {
  captureAttributions,
  captureForms,
  captureSubmissions,
  captureVerificationTokens,
} from "./schema.ts";
import {
  readCaptureAppConfig,
  requireCaptureReader,
  requireCaptureUserOrService,
  sanitizeControlChars,
  sanitizeOptionalString,
  toCaptureSubmissionRecord,
} from "./shared.ts";
import {
  DEFAULT_DOI_TTL_SECONDS,
  hashDoiToken,
  parseAndVerifyDoiToken,
  signDoiToken,
  truncateToWholeSecond,
} from "./tokens.ts";

function validateDynamicFields(
  formFields: readonly CaptureFormField[],
  submitted: Record<string, string> | undefined,
): Record<string, string> {
  const inputMap = submitted ?? {};
  const result: Record<string, string> = {};
  for (const field of formFields) {
    const raw = inputMap[field.key];
    const value =
      typeof raw === "string" ? sanitizeControlChars(raw).trim() : "";
    if (field.required && !value) {
      throw new ActionError(
        "INVALID_INPUT",
        `Required field "${field.label}" is missing`,
      );
    }
    if (!value) continue;
    const maxLen = field.maxLength ?? 4000;
    if (value.length > maxLen) {
      throw new ActionError(
        "INVALID_INPUT",
        `Field "${field.label}" exceeds maximum length`,
      );
    }
    if (field.type === "select" && field.options?.length) {
      if (!field.options.includes(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          `Invalid selection for "${field.label}"`,
        );
      }
    } else if (field.type === "url") {
      try {
        const u = new URL(value);
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          throw new Error("bad protocol");
        }
      } catch {
        throw new ActionError(
          "INVALID_INPUT",
          `Field "${field.label}" must be a valid URL`,
        );
      }
    } else if (field.type === "email") {
      if (!z.email().safeParse(value).success) {
        throw new ActionError(
          "INVALID_INPUT",
          `Field "${field.label}" must be a valid email address`,
        );
      }
    }
    result[field.key] = value;
  }
  return result;
}

function buildNoteText(
  formFields: readonly CaptureFormField[],
  fieldValues: Record<string, string>,
): string | null {
  const lines: string[] = [];
  for (const field of formFields) {
    const val = fieldValues[field.key];
    if (val) {
      lines.push(`${field.label}: ${val}`);
    }
  }
  if (lines.length === 0) return null;
  return lines.join("\n").slice(0, 8000);
}

export async function syncSubmissionToCrmAndProjects(params: {
  organizationId: string;
  submissionId: string;
  execute: Parameters<ServerPlugin["install"]>[0]["execute"];
}): Promise<void> {
  const syncRead = GetCaptureSubmissionForSyncResult.parse(
    await params.execute(
      "capture.submission.getForSync",
      { submissionId: params.submissionId },
      {
        organizationId: params.organizationId,
        actor: { kind: "service", id: CAPTURE_CRM_INGEST_SERVICE },
        permissions: ["capture:ingest"],
        allowedActions: ["capture.submission.getForSync"],
      },
    ),
  );

  const { submission, ingestSnapshot } = syncRead;
  if (
    submission.status !== "received" &&
    submission.status !== "confirmed"
  ) {
    return;
  }
  if (submission.crmSyncStatus === "synced" && submission.crmContactId) {
    return;
  }

  let crmContactId: string | null = submission.crmContactId;
  let crmCompanyId: string | null = submission.crmCompanyId;
  let crmDealId: string | null = submission.crmDealId;
  let crmListEntryId: string | null = submission.crmListEntryId;
  let projectTaskId: string | null = submission.projectTaskId;

  try {
    const ingestResult = CrmLeadIngestResult.parse(
      await params.execute(
        "crm.lead.ingest",
        {
          sourceModule: "capture",
          externalSubmissionId: submission.id,
          formSlug: ingestSnapshot.formSlug,
          email: ingestSnapshot.email,
          displayName: ingestSnapshot.displayName,
          companyName: ingestSnapshot.companyName,
          companyDomain: ingestSnapshot.companyDomain,
          phone: ingestSnapshot.phone,
          title: ingestSnapshot.title,
          noteText: ingestSnapshot.noteText,
          untrustedText: true,
          targetListId: ingestSnapshot.targetListId,
          createDeal: ingestSnapshot.createDeal,
          dealStageKey: ingestSnapshot.dealStageKey,
          dealValueMinor: ingestSnapshot.dealValueMinor,
          dealCurrency: ingestSnapshot.dealCurrency,
          firstTouch: ingestSnapshot.firstTouch,
          lastTouch: ingestSnapshot.lastTouch,
        },
        {
          organizationId: params.organizationId,
          actor: { kind: "service", id: CAPTURE_CRM_INGEST_SERVICE },
          permissions: [
            "customer:write",
            "person:write",
            "deal:write",
            "activity:write",
          ],
          allowedActions: ["crm.lead.ingest"],
        },
        `capture.crm.ingest:${submission.id}`,
      ),
    );
    crmContactId = ingestResult.contactId;
    crmCompanyId = ingestResult.companyId;
    crmDealId = ingestResult.dealId;
    crmListEntryId = ingestResult.listEntryId;
  } catch (err) {
    if (
      err instanceof ActionError &&
      ((err.code === "FORBIDDEN" && /is disabled/.test(err.message)) ||
        (err.code === "NOT_FOUND" && /Unknown action/.test(err.message)))
    ) {
      await params.execute(
        "capture.submission.recordSync",
        {
          submissionId: submission.id,
          crmSyncStatus: "skipped_crm_disabled",
          crmError: null,
        },
        {
          organizationId: params.organizationId,
          actor: { kind: "service", id: CAPTURE_CRM_INGEST_SERVICE },
          permissions: ["capture:ingest"],
          allowedActions: ["capture.submission.recordSync"],
        },
        `capture.recordSync.disabled:${submission.id}:${Date.now()}`,
      );
      return;
    }

    const message =
      err instanceof Error ? err.message.slice(0, 500) : "CRM ingestion failed";
    await params.execute(
      "capture.submission.recordSync",
      {
        submissionId: submission.id,
        crmSyncStatus: "failed",
        crmError: message,
      },
      {
        organizationId: params.organizationId,
        actor: { kind: "service", id: CAPTURE_CRM_INGEST_SERVICE },
        permissions: ["capture:ingest"],
        allowedActions: ["capture.submission.recordSync"],
      },
      `capture.recordSync.failed:${submission.id}:${randomUUID()}`,
    );
    throw err;
  }

  if (
    ingestSnapshot.createProjectTask &&
    ingestSnapshot.targetProjectId &&
    !projectTaskId
  ) {
    try {
      const taskResult = (await params.execute(
        "projects.task.create",
        {
          projectId: ingestSnapshot.targetProjectId,
          title: `[Capture: ${ingestSnapshot.formSlug}] ${ingestSnapshot.displayName ?? ingestSnapshot.email}`.slice(
            0,
            200,
          ),
          description: (
            ingestSnapshot.noteText ??
            `Lead captured from ${ingestSnapshot.formSlug}: ${ingestSnapshot.email}`
          ).slice(0, 4000),
        },
        {
          organizationId: params.organizationId,
          actor: { kind: "service", id: CAPTURE_CRM_INGEST_SERVICE },
          permissions: ["project:write"],
          allowedActions: ["projects.task.create"],
        },
        `capture.project-task:${submission.id}`,
      )) as { id?: unknown };
      if (typeof taskResult?.id === "string") {
        projectTaskId = taskResult.id;
      }
    } catch (err) {
      // Optional project task creation must not block CRM sync when Projects is disabled or unavailable.
      if (
        !(
          err instanceof ActionError &&
          (err.code === "FORBIDDEN" || err.code === "NOT_FOUND")
        )
      ) {
        throw err;
      }
    }
  }

  await params.execute(
    "capture.submission.recordSync",
    {
      submissionId: submission.id,
      crmSyncStatus: "synced",
      crmContactId,
      crmCompanyId,
      crmDealId,
      crmListEntryId,
      projectTaskId,
      crmError: null,
      ingestedAt: new Date().toISOString(),
    },
    {
      organizationId: params.organizationId,
      actor: { kind: "service", id: CAPTURE_CRM_INGEST_SERVICE },
      permissions: ["capture:ingest"],
      allowedActions: ["capture.submission.recordSync"],
    },
    `capture.recordSync.synced:${submission.id}:${randomUUID()}`,
  );
}

export function registerSubmissionActions(params: {
  actions: Parameters<ServerPlugin["install"]>[0]["actions"];
  bus: Parameters<ServerPlugin["install"]>[0]["bus"];
  execute: Parameters<ServerPlugin["install"]>[0]["execute"];
  ports: PortRegistry;
  tokenSecret: string | undefined;
}) {
  const { actions, bus, execute, ports, tokenSecret } = params;

  actions.register("capture", {
    name: "capture.public.submit",
    description:
      "Service-only public form submission action with durable storage, attribution, and optional DOI token issuance.",
    permission: "capture:ingest",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: PublicSubmitCaptureInput,
    output: PublicSubmitCaptureResult,
    touches: (_input, output) => [
      { module: "capture", type: "submission", id: output.submissionId },
    ],
    authorize: async (_input, ctx) => {
      if (
        ctx.actor.kind !== "service" ||
        ctx.actor.id !== CAPTURE_PUBLIC_FORM_SERVICE
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "Only the public capture form service may invoke capture.public.submit",
        );
      }
    },
    handler: async (input, ctx) => {
      const [form] = await ctx.tx
        .select()
        .from(captureForms)
        .where(
          and(
            eq(captureForms.organizationId, ctx.organizationId),
            eq(captureForms.slug, input.slug),
            eq(captureForms.status, "active"),
          ),
        )
        .limit(1);
      if (!form) {
        throw new ActionError("NOT_FOUND", "Capture form is unavailable");
      }

      const appConfig = await readCaptureAppConfig(ctx.tx, ctx.organizationId);
      const validRedirect = validateCaptureRedirectUrl(
        form.redirectUrl,
        appConfig.allowedRedirectHosts,
      );

      if (input.idempotencyHash) {
        const [existingSub] = await ctx.tx
          .select()
          .from(captureSubmissions)
          .where(
            and(
              eq(captureSubmissions.organizationId, ctx.organizationId),
              eq(captureSubmissions.formId, form.id),
              eq(captureSubmissions.idempotencyHash, input.idempotencyHash),
            ),
          )
          .limit(1);
        if (existingSub) {
          return PublicSubmitCaptureResult.parse({
            submissionId: existingSub.id,
            status: existingSub.status,
            doubleOptInRequired: form.doubleOptInRequired,
            redirectUrl: form.doubleOptInRequired ? null : validRedirect,
            successMessage: form.successMessage,
          });
        }
      }

      const emailNormalized = input.email.trim().toLowerCase();
      const fieldValues = validateDynamicFields(
        form.fieldsJson ?? [],
        input.fields,
      );

      const displayName = sanitizeOptionalString(input.displayName, 200);
      const companyName = sanitizeOptionalString(input.companyName, 200);
      const companyDomain = input.companyDomain
        ? input.companyDomain.trim().toLowerCase()
        : null;
      const phone = sanitizeOptionalString(input.phone, 40);
      const title = sanitizeOptionalString(input.title, 120);
      const noteText = buildNoteText(form.fieldsJson ?? [], fieldValues);

      const utmSource = sanitizeOptionalString(input.utmSource, 200);
      const utmMedium = sanitizeOptionalString(input.utmMedium, 200);
      const utmCampaign = sanitizeOptionalString(input.utmCampaign, 200);
      const utmTerm = sanitizeOptionalString(input.utmTerm, 200);
      const utmContent = sanitizeOptionalString(input.utmContent, 200);
      const referrer = sanitizeOptionalString(input.referrer, 1000);
      const landingPath = sanitizeOptionalString(input.landingPath, 500);

      const rawPayload: Record<string, unknown> = {
        email: emailNormalized,
        ...(displayName ? { displayName } : {}),
        ...(companyName ? { companyName } : {}),
        ...(companyDomain ? { companyDomain } : {}),
        ...(phone ? { phone } : {}),
        ...(title ? { title } : {}),
        ...(Object.keys(fieldValues).length ? { fields: fieldValues } : {}),
        ...(utmSource ? { utmSource } : {}),
        ...(utmMedium ? { utmMedium } : {}),
        ...(utmCampaign ? { utmCampaign } : {}),
        ...(utmTerm ? { utmTerm } : {}),
        ...(utmContent ? { utmContent } : {}),
        ...(referrer ? { referrer } : {}),
        ...(landingPath ? { landingPath } : {}),
      };

      const now = new Date();
      const submissionId = randomUUID();

      let baseSnapshot = CaptureIngestSnapshot.parse({
        formSlug: form.slug,
        email: emailNormalized,
        displayName,
        companyName,
        companyDomain,
        phone,
        title,
        noteText,
        targetListId: form.targetCrmListId,
        createDeal: form.createDeal,
        dealStageKey: form.defaultDealStageKey,
        dealValueMinor: form.defaultDealValueMinor,
        dealCurrency: form.defaultDealCurrency,
        createProjectTask: form.createProjectTask,
        targetProjectId: form.targetProjectId,
        firstTouch: null,
        lastTouch: null,
      });

      if (!form.doubleOptInRequired) {
        await ctx.tx.insert(captureSubmissions).values({
          organizationId: ctx.organizationId,
          id: submissionId,
          formId: form.id,
          formSlug: form.slug,
          emailNormalized,
          displayName,
          companyName,
          companyDomain,
          rawPayload,
          ingestSnapshot: baseSnapshot,
          untrustedText: true,
          status: "received",
          crmSyncStatus: "pending",
          ipHash: input.ipHash ?? null,
          userAgent: sanitizeOptionalString(input.userAgent, 512),
          idempotencyHash: input.idempotencyHash ?? null,
          receivedAt: now,
          confirmedAt: null,
          ingestedAt: null,
          version: 1,
        });

        await recordCaptureAttribution(ctx.tx, {
          organizationId: ctx.organizationId,
          submissionId,
          emailNormalized,
          utmSource,
          utmMedium,
          utmCampaign,
          utmTerm,
          utmContent,
          referrer,
          landingPath,
          occurredAt: now,
          now,
        });

        const touches = await loadFirstAndLastTouch(
          ctx.tx,
          ctx.organizationId,
          emailNormalized,
        );
        baseSnapshot = { ...baseSnapshot, ...touches };
        await ctx.tx
          .update(captureSubmissions)
          .set({ ingestSnapshot: baseSnapshot })
          .where(
            and(
              eq(captureSubmissions.organizationId, ctx.organizationId),
              eq(captureSubmissions.id, submissionId),
            ),
          );

        await bus.publish(
          {
            id: randomUUID(),
            type: "capture.submission.received",
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            aggregateId: submissionId,
            occurredAt: now.toISOString(),
            payload: {
              submissionId,
              formId: form.id,
              formSlug: form.slug,
              emailNormalized,
              doubleOptInRequired: false,
            },
          },
          { tx: ctx.tx },
        );

        return PublicSubmitCaptureResult.parse({
          submissionId,
          status: "received",
          doubleOptInRequired: false,
          redirectUrl: validRedirect,
          successMessage: form.successMessage,
        });
      }

      // Double opt-in path
      if (!tokenSecret) {
        throw new ActionError(
          "INVALID_INPUT",
          "Capture token secret is not configured",
        );
      }

      const emailDispatch = ports.get(EmailDispatchPort);
      const suppression = emailDispatch
        ? await emailDispatch.checkSuppression(ctx.tx, {
            organizationId: ctx.organizationId,
            email: emailNormalized,
            scopes: ["marketing_all"],
          })
        : { suppressed: false };

      const tokenId = randomUUID();
      const { expiresUnix, expiresAt } = truncateToWholeSecond(
        now.getTime() + DEFAULT_DOI_TTL_SECONDS * 1000,
      );
      const signedToken = signDoiToken({
        tokenSecret,
        organizationId: ctx.organizationId,
        formSlug: form.slug,
        tokenId,
        expiresUnix,
      });
      const tokenHash = hashDoiToken(signedToken);

      if (suppression.suppressed) {
        await ctx.tx.insert(captureSubmissions).values({
          organizationId: ctx.organizationId,
          id: submissionId,
          formId: form.id,
          formSlug: form.slug,
          emailNormalized,
          displayName,
          companyName,
          companyDomain,
          rawPayload,
          ingestSnapshot: baseSnapshot,
          untrustedText: true,
          status: "suppressed",
          crmSyncStatus: "not_ready",
          ipHash: input.ipHash ?? null,
          userAgent: sanitizeOptionalString(input.userAgent, 512),
          idempotencyHash: input.idempotencyHash ?? null,
          receivedAt: now,
          confirmedAt: null,
          ingestedAt: null,
          version: 1,
        });

        await ctx.tx.insert(captureVerificationTokens).values({
          organizationId: ctx.organizationId,
          id: tokenId,
          submissionId,
          formId: form.id,
          emailNormalized,
          tokenHash,
          status: "revoked",
          dispatchStatus: "suppressed",
          dispatchError: suppression.reason?.slice(0, 500) ?? "suppressed",
          providerMessageId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          expiresAt,
          consumedAt: null,
          createdAt: now,
          updatedAt: now,
        });

        return PublicSubmitCaptureResult.parse({
          submissionId,
          status: "suppressed",
          doubleOptInRequired: true,
          redirectUrl: null,
          successMessage: form.successMessage,
        });
      }

      await ctx.tx.insert(captureSubmissions).values({
        organizationId: ctx.organizationId,
        id: submissionId,
        formId: form.id,
        formSlug: form.slug,
        emailNormalized,
        displayName,
        companyName,
        companyDomain,
        rawPayload,
        ingestSnapshot: baseSnapshot,
        untrustedText: true,
        status: "pending_confirmation",
        crmSyncStatus: "not_ready",
        ipHash: input.ipHash ?? null,
        userAgent: sanitizeOptionalString(input.userAgent, 512),
        idempotencyHash: input.idempotencyHash ?? null,
        receivedAt: now,
        confirmedAt: null,
        ingestedAt: null,
        version: 1,
      });

      await ctx.tx.insert(captureVerificationTokens).values({
        organizationId: ctx.organizationId,
        id: tokenId,
        submissionId,
        formId: form.id,
        emailNormalized,
        tokenHash,
        status: "pending",
        dispatchStatus: "pending",
        dispatchError: null,
        providerMessageId: null,
        claimedAt: null,
        leaseExpiresAt: null,
        expiresAt,
        consumedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      await bus.publish(
        {
          id: randomUUID(),
          type: "capture.submission.pending_confirmation",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: submissionId,
          occurredAt: now.toISOString(),
          payload: {
            submissionId,
            formId: form.id,
            formSlug: form.slug,
            tokenId,
            emailNormalized,
          },
        },
        { tx: ctx.tx },
      );

      return PublicSubmitCaptureResult.parse({
        submissionId,
        status: "pending_confirmation",
        doubleOptInRequired: true,
        redirectUrl: null,
        successMessage: form.successMessage,
      });
    },
  });

  actions.register("capture", {
    name: "capture.public.confirm",
    description:
      "Service-only single-use double opt-in confirmation endpoint. Replays idempotently once consumed.",
    permission: "capture:confirm",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: PublicConfirmCaptureInput,
    output: PublicConfirmCaptureResult,
    touches: (_input, output) => [
      { module: "capture", type: "submission", id: output.submissionId },
    ],
    authorize: async (_input, ctx) => {
      if (
        ctx.actor.kind !== "service" ||
        ctx.actor.id !== CAPTURE_PUBLIC_CONFIRM_SERVICE
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "Only the public confirmation service may invoke capture.public.confirm",
        );
      }
    },
    handler: async (input, ctx) => {
      if (!tokenSecret) {
        throw new ActionError(
          "INVALID_INPUT",
          "Capture token secret is not configured",
        );
      }

      const [form] = await ctx.tx
        .select()
        .from(captureForms)
        .where(
          and(
            eq(captureForms.organizationId, ctx.organizationId),
            eq(captureForms.slug, input.slug),
            eq(captureForms.status, "active"),
          ),
        )
        .limit(1);
      if (!form) {
        throw new ActionError("NOT_FOUND", "Capture form is unavailable");
      }

      const verified = parseAndVerifyDoiToken({
        tokenSecret,
        organizationId: ctx.organizationId,
        formSlug: form.slug,
        token: input.token,
      });
      if (!verified) {
        throw new ActionError("INVALID_INPUT", "Invalid confirmation token");
      }

      const [tokenRow] = await ctx.tx
        .select()
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, ctx.organizationId),
            eq(captureVerificationTokens.formId, form.id),
            eq(captureVerificationTokens.tokenHash, verified.tokenHash),
          ),
        )
        .for("update");
      if (!tokenRow) {
        throw new ActionError("NOT_FOUND", "Confirmation token is unavailable");
      }

      const appConfig = await readCaptureAppConfig(ctx.tx, ctx.organizationId);
      const validRedirect = validateCaptureRedirectUrl(
        form.redirectUrl,
        appConfig.allowedRedirectHosts,
      );

      // Already consumed: replay idempotently even if expiresAt <= now.
      if (tokenRow.status === "consumed") {
        return PublicConfirmCaptureResult.parse({
          submissionId: tokenRow.submissionId,
          formSlug: form.slug,
          alreadyConfirmed: true,
          redirectUrl: validRedirect,
          successMessage: form.successMessage,
        });
      }

      const now = new Date();
      if (tokenRow.status !== "pending") {
        throw new ActionError(
          "INVALID_INPUT",
          "Confirmation token is no longer valid",
        );
      }
      if (tokenRow.expiresAt.getTime() <= now.getTime()) {
        throw new ActionError("INVALID_INPUT", "Confirmation token has expired");
      }

      const [submission] = await ctx.tx
        .select()
        .from(captureSubmissions)
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            eq(captureSubmissions.id, tokenRow.submissionId),
          ),
        )
        .for("update");
      if (!submission) {
        throw new ActionError("NOT_FOUND", "Submission is unavailable");
      }
      if (submission.status === "suppressed") {
        throw new ActionError(
          "INVALID_INPUT",
          "Confirmation token is no longer valid",
        );
      }

      await ctx.tx
        .update(captureVerificationTokens)
        .set({
          status: "consumed",
          consumedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(captureVerificationTokens.organizationId, ctx.organizationId),
            eq(captureVerificationTokens.id, tokenRow.id),
          ),
        );

      const raw = (submission.rawPayload ?? {}) as Record<string, unknown>;
      const optStr = (k: string) =>
        typeof raw[k] === "string" ? (raw[k] as string) : null;

      await recordCaptureAttribution(ctx.tx, {
        organizationId: ctx.organizationId,
        submissionId: submission.id,
        emailNormalized: submission.emailNormalized,
        utmSource: optStr("utmSource"),
        utmMedium: optStr("utmMedium"),
        utmCampaign: optStr("utmCampaign"),
        utmTerm: optStr("utmTerm"),
        utmContent: optStr("utmContent"),
        referrer: optStr("referrer"),
        landingPath: optStr("landingPath"),
        occurredAt: now,
        now,
      });

      const touches = await loadFirstAndLastTouch(
        ctx.tx,
        ctx.organizationId,
        submission.emailNormalized,
      );
      const nextSnapshot = {
        ...submission.ingestSnapshot,
        firstTouch: touches.firstTouch,
        lastTouch: touches.lastTouch,
      };

      await ctx.tx
        .update(captureSubmissions)
        .set({
          status: "confirmed",
          confirmedAt: now,
          crmSyncStatus: "pending",
          ingestSnapshot: nextSnapshot,
          version: submission.version + 1,
        })
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            eq(captureSubmissions.id, submission.id),
          ),
        );

      await bus.publish(
        {
          id: randomUUID(),
          type: "capture.submission.confirmed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: submission.id,
          occurredAt: now.toISOString(),
          payload: {
            submissionId: submission.id,
            formId: form.id,
            formSlug: form.slug,
            emailNormalized: submission.emailNormalized,
          },
        },
        { tx: ctx.tx },
      );

      return PublicConfirmCaptureResult.parse({
        submissionId: submission.id,
        formSlug: form.slug,
        alreadyConfirmed: false,
        redirectUrl: validRedirect,
        successMessage: form.successMessage,
      });
    },
  });

  actions.register("capture", {
    name: "capture.submission.list",
    description: "List capture submissions ordered newest-first.",
    permission: "capture:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListCaptureSubmissions,
    output: CaptureSubmissionPage,
    authorize: requireCaptureReader,
    handler: async (input, ctx) => {
      const cursorAt = input.cursor ? new Date(input.cursor.receivedAt) : null;
      const rows = await ctx.tx
        .select()
        .from(captureSubmissions)
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            input.formId
              ? eq(captureSubmissions.formId, input.formId)
              : undefined,
            input.status
              ? eq(captureSubmissions.status, input.status)
              : undefined,
            input.crmSyncStatus
              ? eq(captureSubmissions.crmSyncStatus, input.crmSyncStatus)
              : undefined,
            input.cursor && cursorAt
              ? or(
                  lt(captureSubmissions.receivedAt, cursorAt),
                  and(
                    eq(captureSubmissions.receivedAt, cursorAt),
                    lt(captureSubmissions.id, input.cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(
          desc(captureSubmissions.receivedAt),
          desc(captureSubmissions.id),
        )
        .limit(input.limit + 1);

      const hasMore = rows.length > input.limit;
      const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
      const last = pageRows[pageRows.length - 1];
      return CaptureSubmissionPage.parse({
        rows: pageRows.map(toCaptureSubmissionRecord),
        nextCursor:
          hasMore && last
            ? {
                receivedAt: last.receivedAt.toISOString(),
                id: last.id,
              }
            : null,
      });
    },
  });

  actions.register("capture", {
    name: "capture.submission.get",
    description: "Get a single capture submission by ID.",
    permission: "capture:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: GetCaptureSubmission,
    output: CaptureSubmissionRecord,
    authorize: requireCaptureReader,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(captureSubmissions)
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            eq(captureSubmissions.id, input.id),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError("NOT_FOUND", "Capture submission is unavailable");
      }
      return toCaptureSubmissionRecord(row);
    },
  });

  actions.register("capture", {
    name: "capture.submission.getForSync",
    description:
      "Service-only read of a capture submission and its immutable ingest snapshot.",
    permission: "capture:ingest",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: GetCaptureSubmissionForSyncInput,
    output: GetCaptureSubmissionForSyncResult,
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind !== "service") {
        throw new ActionError(
          "FORBIDDEN",
          "Only service principals may invoke capture.submission.getForSync",
        );
      }
    },
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(captureSubmissions)
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            eq(captureSubmissions.id, input.submissionId),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError("NOT_FOUND", "Capture submission is unavailable");
      }
      return GetCaptureSubmissionForSyncResult.parse({
        submission: toCaptureSubmissionRecord(row),
        ingestSnapshot: row.ingestSnapshot,
      });
    },
  });

  actions.register("capture", {
    name: "capture.submission.recordSync",
    description:
      "Service-only write-back updating CRM sync status, linked IDs, and attribution contact backfill.",
    permission: "capture:ingest",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: RecordCaptureSyncInput,
    output: CaptureSubmissionRecord,
    touches: (_input, output) => [
      { module: "capture", type: "submission", id: output.id },
    ],
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind !== "service") {
        throw new ActionError(
          "FORBIDDEN",
          "Only service principals may invoke capture.submission.recordSync",
        );
      }
    },
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(captureSubmissions)
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            eq(captureSubmissions.id, input.submissionId),
          ),
        )
        .for("update");
      if (!current) {
        throw new ActionError("NOT_FOUND", "Capture submission is unavailable");
      }

      const [updated] = await ctx.tx
        .update(captureSubmissions)
        .set({
          crmSyncStatus: input.crmSyncStatus,
          ...(input.crmContactId !== undefined
            ? { crmContactId: input.crmContactId }
            : {}),
          ...(input.crmCompanyId !== undefined
            ? { crmCompanyId: input.crmCompanyId }
            : {}),
          ...(input.crmDealId !== undefined
            ? { crmDealId: input.crmDealId }
            : {}),
          ...(input.crmListEntryId !== undefined
            ? { crmListEntryId: input.crmListEntryId }
            : {}),
          ...(input.projectTaskId !== undefined
            ? { projectTaskId: input.projectTaskId }
            : {}),
          ...(input.crmError !== undefined ? { crmError: input.crmError } : {}),
          ...(input.ingestedAt !== undefined
            ? {
                ingestedAt: input.ingestedAt
                  ? new Date(input.ingestedAt)
                  : null,
              }
            : {}),
          version: current.version + 1,
        })
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            eq(captureSubmissions.id, current.id),
          ),
        )
        .returning();

      if (input.crmContactId) {
        await ctx.tx
          .update(captureAttributions)
          .set({ crmContactId: input.crmContactId })
          .where(
            and(
              eq(captureAttributions.organizationId, ctx.organizationId),
              eq(captureAttributions.submissionId, current.id),
            ),
          );
      }

      const record = toCaptureSubmissionRecord(updated!);
      await bus.publish(
        {
          id: randomUUID(),
          type: "capture.submission.crm_synced",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: new Date().toISOString(),
          payload: {
            submissionId: record.id,
            crmSyncStatus: record.crmSyncStatus,
            crmContactId: record.crmContactId,
            crmCompanyId: record.crmCompanyId,
            crmDealId: record.crmDealId,
          },
        },
        { tx: ctx.tx },
      );

      return record;
    },
  });

  actions.register("capture", {
    name: "capture.submission.retryCrmSync",
    description:
      "Retry CRM lead ingestion for an eligible submission using its immutable ingest snapshot.",
    permission: "capture:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: RetryCaptureCrmSync,
    output: CaptureSubmissionRecord,
    touches: (_input, output) => [
      { module: "capture", type: "submission", id: output.id },
    ],
    authorize: requireCaptureUserOrService,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(captureSubmissions)
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            eq(captureSubmissions.id, input.id),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError("NOT_FOUND", "Capture submission is unavailable");
      }
      if (row.status !== "received" && row.status !== "confirmed") {
        throw new ActionError(
          "CONFLICT",
          `Submission with status "${row.status}" is not eligible for CRM sync`,
        );
      }

      const snapshot = row.ingestSnapshot;
      const retryAttemptId = randomUUID();
      const ingestResult = CrmLeadIngestResult.parse(
        await execute(
          "crm.lead.ingest",
          {
            sourceModule: "capture",
            externalSubmissionId: row.id,
            formSlug: snapshot.formSlug,
            email: snapshot.email,
            displayName: snapshot.displayName,
            companyName: snapshot.companyName,
            companyDomain: snapshot.companyDomain,
            phone: snapshot.phone,
            title: snapshot.title,
            noteText: snapshot.noteText,
            untrustedText: true,
            targetListId: snapshot.targetListId,
            createDeal: snapshot.createDeal,
            dealStageKey: snapshot.dealStageKey,
            dealValueMinor: snapshot.dealValueMinor,
            dealCurrency: snapshot.dealCurrency,
            firstTouch: snapshot.firstTouch,
            lastTouch: snapshot.lastTouch,
          },
          {
            organizationId: ctx.organizationId,
            actor: { kind: "service", id: CAPTURE_CRM_INGEST_SERVICE },
            permissions: [
              "customer:write",
              "person:write",
              "deal:write",
              "activity:write",
            ],
            allowedActions: ["crm.lead.ingest"],
          },
          `capture.crm.retry:${row.id}:${retryAttemptId}`,
        ),
      );

      let projectTaskId = row.projectTaskId;
      if (snapshot.createProjectTask && snapshot.targetProjectId && !projectTaskId) {
        try {
          const taskResult = (await execute(
            "projects.task.create",
            {
              projectId: snapshot.targetProjectId,
              title: `[Capture: ${snapshot.formSlug}] ${snapshot.displayName ?? snapshot.email}`.slice(
                0,
                200,
              ),
              description: (
                snapshot.noteText ??
                `Lead captured from ${snapshot.formSlug}: ${snapshot.email}`
              ).slice(0, 4000),
            },
            {
              organizationId: ctx.organizationId,
              actor: { kind: "service", id: CAPTURE_CRM_INGEST_SERVICE },
              permissions: ["project:write"],
              allowedActions: ["projects.task.create"],
            },
            `capture.project-task:${row.id}`,
          )) as { id?: unknown };
          if (typeof taskResult?.id === "string") {
            projectTaskId = taskResult.id;
          }
        } catch (err) {
          if (
            !(
              err instanceof ActionError &&
              (err.code === "FORBIDDEN" || err.code === "NOT_FOUND")
            )
          ) {
            throw err;
          }
        }
      }

      const now = new Date();
      const [updated] = await ctx.tx
        .update(captureSubmissions)
        .set({
          crmSyncStatus: "synced",
          crmContactId: ingestResult.contactId,
          crmCompanyId: ingestResult.companyId,
          crmDealId: ingestResult.dealId,
          crmListEntryId: ingestResult.listEntryId,
          projectTaskId,
          crmError: null,
          ingestedAt: now,
          version: row.version + 1,
        })
        .where(
          and(
            eq(captureSubmissions.organizationId, ctx.organizationId),
            eq(captureSubmissions.id, row.id),
          ),
        )
        .returning();

      await ctx.tx
        .update(captureAttributions)
        .set({ crmContactId: ingestResult.contactId })
        .where(
          and(
            eq(captureAttributions.organizationId, ctx.organizationId),
            eq(captureAttributions.submissionId, row.id),
          ),
        );

      const record = toCaptureSubmissionRecord(updated!);
      await bus.publish(
        {
          id: randomUUID(),
          type: "capture.submission.crm_synced",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            submissionId: record.id,
            crmSyncStatus: record.crmSyncStatus,
            crmContactId: record.crmContactId,
            crmCompanyId: record.crmCompanyId,
            crmDealId: record.crmDealId,
          },
        },
        { tx: ctx.tx },
      );

      return record;
    },
  });

  actions.register("capture", {
    name: "capture.attribution.list",
    description:
      "List first/last-touch UTM attribution records ordered newest-first.",
    permission: "capture:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListCaptureAttributions,
    output: CaptureAttributionPage,
    authorize: requireCaptureReader,
    handler: async (input, ctx) => {
      const normalizedEmail = input.email?.trim().toLowerCase();
      const cursorAt = input.cursor ? new Date(input.cursor.occurredAt) : null;
      const rows = await ctx.tx
        .select()
        .from(captureAttributions)
        .where(
          and(
            eq(captureAttributions.organizationId, ctx.organizationId),
            normalizedEmail
              ? eq(captureAttributions.emailNormalized, normalizedEmail)
              : undefined,
            input.crmContactId
              ? eq(captureAttributions.crmContactId, input.crmContactId)
              : undefined,
            input.cursor && cursorAt
              ? or(
                  lt(captureAttributions.occurredAt, cursorAt),
                  and(
                    eq(captureAttributions.occurredAt, cursorAt),
                    lt(captureAttributions.id, input.cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(
          desc(captureAttributions.occurredAt),
          desc(captureAttributions.id),
        )
        .limit(input.limit + 1);

      const hasMore = rows.length > input.limit;
      const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
      const last = pageRows[pageRows.length - 1];
      return CaptureAttributionPage.parse({
        rows: pageRows.map(toCaptureAttributionRecord),
        nextCursor:
          hasMore && last
            ? {
                occurredAt: last.occurredAt.toISOString(),
                id: last.id,
              }
            : null,
      });
    },
  });
}
