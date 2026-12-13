import { and, eq } from "drizzle-orm";
import {
  CaptureFormRecord,
  CaptureSubmissionRecord,
  type AppId,
} from "@owneverything/contracts";
import {
  ActionError,
  requireWorkspaceMember,
  workspaceApps,
  type ActionContext,
  type DbExecutor,
} from "@owneverything/core";
import { captureForms, captureSubmissions } from "./schema.ts";

export interface CaptureAppConfig {
  defaultConfirmationFrom: string | null;
  allowedRedirectHosts: string | null;
  turnstileSiteKey: string | null;
}

export async function readCaptureAppConfig(
  db: DbExecutor,
  organizationId: string,
): Promise<CaptureAppConfig> {
  const [row] = await db
    .select({ configJson: workspaceApps.configJson })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.appId, "capture" satisfies AppId),
      ),
    )
    .limit(1);

  const cfg = (row?.configJson ?? {}) as Record<string, unknown>;
  return {
    defaultConfirmationFrom:
      typeof cfg["defaultConfirmationFrom"] === "string" &&
      cfg["defaultConfirmationFrom"].trim()
        ? cfg["defaultConfirmationFrom"].trim()
        : null,
    allowedRedirectHosts:
      typeof cfg["allowedRedirectHosts"] === "string" &&
      cfg["allowedRedirectHosts"].trim()
        ? cfg["allowedRedirectHosts"].trim()
        : null,
    turnstileSiteKey:
      typeof cfg["turnstileSiteKey"] === "string" &&
      cfg["turnstileSiteKey"].trim()
        ? cfg["turnstileSiteKey"].trim()
        : null,
  };
}

export function sanitizeControlChars(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

export function sanitizeOptionalString(
  value: string | null | undefined,
  maxLen: number,
): string | null {
  if (!value) return null;
  const cleaned = sanitizeControlChars(value).trim();
  return cleaned ? cleaned.slice(0, maxLen) : null;
}

export function toCaptureFormRecord(
  row: typeof captureForms.$inferSelect,
): CaptureFormRecord {
  return CaptureFormRecord.parse({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    status: row.status,
    fields: row.fieldsJson ?? [],
    doubleOptInRequired: row.doubleOptInRequired,
    confirmationFrom: row.confirmationFrom,
    confirmationSubject: row.confirmationSubject,
    confirmationBodyText: row.confirmationBodyText,
    targetCrmListId: row.targetCrmListId,
    createDeal: row.createDeal,
    defaultDealStageKey: row.defaultDealStageKey,
    defaultDealValueMinor: row.defaultDealValueMinor,
    defaultDealCurrency: row.defaultDealCurrency,
    createProjectTask: row.createProjectTask,
    targetProjectId: row.targetProjectId,
    redirectUrl: row.redirectUrl,
    successMessage: row.successMessage,
    turnstileEnabled: row.turnstileEnabled,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function toCaptureSubmissionRecord(
  row: typeof captureSubmissions.$inferSelect,
): CaptureSubmissionRecord {
  return CaptureSubmissionRecord.parse({
    id: row.id,
    formId: row.formId,
    formSlug: row.formSlug,
    emailNormalized: row.emailNormalized,
    displayName: row.displayName,
    companyName: row.companyName,
    companyDomain: row.companyDomain,
    rawPayload: row.rawPayload ?? {},
    untrustedText: true,
    status: row.status,
    crmSyncStatus: row.crmSyncStatus,
    crmContactId: row.crmContactId,
    crmCompanyId: row.crmCompanyId,
    crmDealId: row.crmDealId,
    crmListEntryId: row.crmListEntryId,
    projectTaskId: row.projectTaskId,
    crmError: row.crmError,
    receivedAt: row.receivedAt.toISOString(),
    confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
    ingestedAt: row.ingestedAt ? row.ingestedAt.toISOString() : null,
    version: row.version,
  });
}

export async function requireCaptureUserOrService(
  _input: unknown,
  ctx: ActionContext,
): Promise<void> {
  if (ctx.actor.kind === "agent") {
    throw new ActionError(
      "FORBIDDEN",
      "Managed agents cannot invoke this capture action",
    );
  }
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
    return;
  }
  if (ctx.actor.kind !== "service") {
    throw new ActionError("FORBIDDEN", "Unsupported actor kind");
  }
}

export async function requireCaptureReader(
  _input: unknown,
  ctx: ActionContext,
): Promise<void> {
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
  }
}
