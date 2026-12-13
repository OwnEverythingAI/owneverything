import { randomUUID } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import {
  CaptureFormRecord,
  CreateCaptureForm,
  GetCaptureForm,
  ListCaptureForms,
  PublicCaptureFormInput,
  PublicCaptureFormView,
  UpdateCaptureForm,
  type CaptureFormField,
} from "@owneverything/contracts";
import { ActionError, type ActionContext, type ServerPlugin } from "@owneverything/core";
import { CAPTURE_PUBLIC_FORM_SERVICE } from "./index.ts";
import { validateCaptureRedirectUrl } from "./redirect.ts";
import { captureForms } from "./schema.ts";
import {
  readCaptureAppConfig,
  requireCaptureReader,
  requireCaptureUserOrService,
  toCaptureFormRecord,
} from "./shared.ts";

function validateUniqueFieldKeys(fields: readonly CaptureFormField[]): void {
  const seen = new Set<string>();
  for (const field of fields) {
    if (seen.has(field.key)) {
      throw new ActionError(
        "INVALID_INPUT",
        `Duplicate form field key: ${field.key}`,
      );
    }
    seen.add(field.key);
    if (field.type === "select" && (!field.options || field.options.length === 0)) {
      throw new ActionError(
        "INVALID_INPUT",
        `Select field "${field.key}" must specify at least one option`,
      );
    }
  }
}

async function validateRedirectIfSet(
  ctx: ActionContext,
  redirectUrl: string | null | undefined,
): Promise<string | null> {
  const trimmed = redirectUrl?.trim();
  if (!trimmed) return null;
  const appConfig = await readCaptureAppConfig(ctx.tx, ctx.organizationId);
  const validated = validateCaptureRedirectUrl(
    trimmed,
    appConfig.allowedRedirectHosts,
  );
  if (!validated) {
    throw new ActionError(
      "INVALID_INPUT",
      "Redirect URL must use HTTPS and match an allowlisted host in Capture app settings",
    );
  }
  return validated;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "23505"
  );
}

export function registerFormActions({
  actions,
  bus,
}: Pick<Parameters<ServerPlugin["install"]>[0], "actions" | "bus">) {
  async function publishFormChanged(
    ctx: ActionContext,
    form: CaptureFormRecord,
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "capture.form.changed",
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        aggregateId: form.id,
        occurredAt: new Date().toISOString(),
        payload: {
          id: form.id,
          slug: form.slug,
          status: form.status,
          version: form.version,
        },
      },
      { tx: ctx.tx },
    );
  }

  actions.register("capture", {
    name: "capture.form.create",
    description: "Create a lead capture form with optional double opt-in and CRM/Project routing.",
    permission: "capture:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: CreateCaptureForm,
    output: CaptureFormRecord,
    touches: (_input, output) => [
      { module: "capture", type: "form", id: output.id },
    ],
    authorize: requireCaptureUserOrService,
    validate: (input) => {
      validateUniqueFieldKeys(input.fields);
    },
    handler: async (input, ctx) => {
      const validatedRedirect = await validateRedirectIfSet(
        ctx,
        input.redirectUrl,
      );
      const [existingSlug] = await ctx.tx
        .select({ id: captureForms.id })
        .from(captureForms)
        .where(
          and(
            eq(captureForms.organizationId, ctx.organizationId),
            eq(captureForms.slug, input.slug),
          ),
        )
        .limit(1);
      if (existingSlug) {
        throw new ActionError(
          "CONFLICT",
          `A capture form with slug "${input.slug}" already exists`,
        );
      }

      const id = randomUUID();
      const now = new Date();
      let inserted: typeof captureForms.$inferSelect;
      try {
        const [row] = await ctx.tx
          .insert(captureForms)
          .values({
            organizationId: ctx.organizationId,
            id,
            slug: input.slug,
            name: input.name,
            description: input.description ?? null,
            status: input.status,
            fieldsJson: input.fields,
            doubleOptInRequired: input.doubleOptInRequired,
            confirmationFrom: input.confirmationFrom ?? null,
            confirmationSubject: input.confirmationSubject ?? null,
            confirmationBodyText: input.confirmationBodyText ?? null,
            targetCrmListId: input.targetCrmListId ?? null,
            createDeal: input.createDeal,
            defaultDealStageKey: input.defaultDealStageKey ?? null,
            defaultDealValueMinor: input.defaultDealValueMinor ?? null,
            defaultDealCurrency: input.defaultDealCurrency ?? null,
            createProjectTask: input.createProjectTask,
            targetProjectId: input.targetProjectId ?? null,
            redirectUrl: validatedRedirect,
            successMessage: input.successMessage ?? null,
            turnstileEnabled: input.turnstileEnabled,
            version: 1,
            createdBy: ctx.actor.id,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        inserted = row!;
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          throw new ActionError(
            "CONFLICT",
            `A capture form with slug "${input.slug}" already exists`,
          );
        }
        throw err;
      }

      const record = toCaptureFormRecord(inserted);
      await publishFormChanged(ctx, record);
      return record;
    },
  });

  actions.register("capture", {
    name: "capture.form.update",
    description: "Update a capture form using optimistic concurrency.",
    permission: "capture:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: UpdateCaptureForm,
    output: CaptureFormRecord,
    touches: (_input, output) => [
      { module: "capture", type: "form", id: output.id },
    ],
    authorize: requireCaptureUserOrService,
    validate: (input) => {
      if (input.fields !== undefined) {
        validateUniqueFieldKeys(input.fields);
      }
    },
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(captureForms)
        .where(
          and(
            eq(captureForms.organizationId, ctx.organizationId),
            eq(captureForms.id, input.id),
          ),
        )
        .for("update");
      if (!current || current.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Capture form missing or changed; reload before saving",
        );
      }

      const nextRedirect =
        input.redirectUrl !== undefined
          ? await validateRedirectIfSet(ctx, input.redirectUrl)
          : current.redirectUrl;

      if (input.slug !== undefined && input.slug !== current.slug) {
        const [dup] = await ctx.tx
          .select({ id: captureForms.id })
          .from(captureForms)
          .where(
            and(
              eq(captureForms.organizationId, ctx.organizationId),
              eq(captureForms.slug, input.slug),
            ),
          )
          .limit(1);
        if (dup) {
          throw new ActionError(
            "CONFLICT",
            `A capture form with slug "${input.slug}" already exists`,
          );
        }
      }

      const now = new Date();
      let updated: typeof captureForms.$inferSelect;
      try {
        const [row] = await ctx.tx
          .update(captureForms)
          .set({
            ...(input.slug !== undefined ? { slug: input.slug } : {}),
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined
              ? { description: input.description }
              : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.fields !== undefined ? { fieldsJson: input.fields } : {}),
            ...(input.doubleOptInRequired !== undefined
              ? { doubleOptInRequired: input.doubleOptInRequired }
              : {}),
            ...(input.confirmationFrom !== undefined
              ? { confirmationFrom: input.confirmationFrom }
              : {}),
            ...(input.confirmationSubject !== undefined
              ? { confirmationSubject: input.confirmationSubject }
              : {}),
            ...(input.confirmationBodyText !== undefined
              ? { confirmationBodyText: input.confirmationBodyText }
              : {}),
            ...(input.targetCrmListId !== undefined
              ? { targetCrmListId: input.targetCrmListId }
              : {}),
            ...(input.createDeal !== undefined
              ? { createDeal: input.createDeal }
              : {}),
            ...(input.defaultDealStageKey !== undefined
              ? { defaultDealStageKey: input.defaultDealStageKey }
              : {}),
            ...(input.defaultDealValueMinor !== undefined
              ? { defaultDealValueMinor: input.defaultDealValueMinor }
              : {}),
            ...(input.defaultDealCurrency !== undefined
              ? { defaultDealCurrency: input.defaultDealCurrency }
              : {}),
            ...(input.createProjectTask !== undefined
              ? { createProjectTask: input.createProjectTask }
              : {}),
            ...(input.targetProjectId !== undefined
              ? { targetProjectId: input.targetProjectId }
              : {}),
            redirectUrl: nextRedirect,
            ...(input.successMessage !== undefined
              ? { successMessage: input.successMessage }
              : {}),
            ...(input.turnstileEnabled !== undefined
              ? { turnstileEnabled: input.turnstileEnabled }
              : {}),
            version: current.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(captureForms.organizationId, ctx.organizationId),
              eq(captureForms.id, current.id),
              eq(captureForms.version, input.expectedVersion),
            ),
          )
          .returning();
        if (!row) {
          throw new ActionError(
            "CONFLICT",
            "Capture form missing or changed; reload before saving",
          );
        }
        updated = row;
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          throw new ActionError(
            "CONFLICT",
            `A capture form with slug "${input.slug ?? current.slug}" already exists`,
          );
        }
        throw err;
      }

      const record = toCaptureFormRecord(updated);
      await publishFormChanged(ctx, record);
      return record;
    },
  });

  actions.register("capture", {
    name: "capture.form.get",
    description: "Get a capture form by ID or slug.",
    permission: "capture:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: GetCaptureForm,
    output: CaptureFormRecord,
    authorize: requireCaptureReader,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(captureForms)
        .where(
          and(
            eq(captureForms.organizationId, ctx.organizationId),
            input.id
              ? eq(captureForms.id, input.id)
              : eq(captureForms.slug, input.slug!),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError("NOT_FOUND", "Capture form is unavailable");
      }
      return toCaptureFormRecord(row);
    },
  });

  actions.register("capture", {
    name: "capture.form.list",
    description: "List capture forms ordered by ID.",
    permission: "capture:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListCaptureForms,
    output: z.array(CaptureFormRecord),
    authorize: requireCaptureReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(captureForms)
        .where(
          and(
            eq(captureForms.organizationId, ctx.organizationId),
            input.status ? eq(captureForms.status, input.status) : undefined,
            input.after ? gt(captureForms.id, input.after) : undefined,
          ),
        )
        .orderBy(captureForms.id)
        .limit(input.limit);
      return rows.map(toCaptureFormRecord);
    },
  });

  actions.register("capture", {
    name: "capture.public.form.get",
    description:
      "Service-only read of public-safe render metadata for an active capture form.",
    permission: "capture:ingest",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: PublicCaptureFormInput,
    output: PublicCaptureFormView,
    authorize: async (_input, ctx) => {
      if (
        ctx.actor.kind !== "service" ||
        ctx.actor.id !== CAPTURE_PUBLIC_FORM_SERVICE
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "Only the public capture form service may invoke capture.public.form.get",
        );
      }
    },
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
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
      if (!row) {
        throw new ActionError("NOT_FOUND", "Capture form is unavailable");
      }
      const appConfig = await readCaptureAppConfig(ctx.tx, ctx.organizationId);
      return PublicCaptureFormView.parse({
        slug: row.slug,
        name: row.name,
        description: row.description,
        fields: row.fieldsJson ?? [],
        doubleOptInRequired: row.doubleOptInRequired,
        turnstileEnabled: row.turnstileEnabled,
        turnstileSiteKey: row.turnstileEnabled
          ? appConfig.turnstileSiteKey
          : null,
        successMessage: row.successMessage,
      });
    },
  });
}
