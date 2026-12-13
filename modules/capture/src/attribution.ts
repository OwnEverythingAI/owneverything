import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  CaptureAttributionRecord,
  type CaptureUtmTouch,
} from "@owneverything/contracts";
import type { DbExecutor } from "@owneverything/core";
import { captureAttributions } from "./schema.ts";

export function toCaptureAttributionRecord(
  row: typeof captureAttributions.$inferSelect,
): CaptureAttributionRecord {
  return CaptureAttributionRecord.parse({
    id: row.id,
    submissionId: row.submissionId,
    emailNormalized: row.emailNormalized,
    crmContactId: row.crmContactId,
    utmSource: row.utmSource,
    utmMedium: row.utmMedium,
    utmCampaign: row.utmCampaign,
    utmTerm: row.utmTerm,
    utmContent: row.utmContent,
    referrer: row.referrer,
    landingPath: row.landingPath,
    isFirstTouch: row.isFirstTouch,
    isLastTouch: row.isLastTouch,
    occurredAt: row.occurredAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  });
}

export function toCaptureUtmTouch(
  row: typeof captureAttributions.$inferSelect | undefined,
): CaptureUtmTouch | null {
  if (!row) return null;
  return {
    utmSource: row.utmSource,
    utmMedium: row.utmMedium,
    utmCampaign: row.utmCampaign,
    utmTerm: row.utmTerm,
    utmContent: row.utmContent,
    referrer: row.referrer,
    landingPath: row.landingPath,
    occurredAt: row.occurredAt.toISOString(),
  };
}

export async function recordCaptureAttribution(
  tx: DbExecutor,
  params: {
    organizationId: string;
    submissionId: string;
    emailNormalized: string;
    crmContactId?: string | null;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    utmTerm: string | null;
    utmContent: string | null;
    referrer: string | null;
    landingPath: string | null;
    occurredAt: Date;
    now?: Date;
  },
): Promise<CaptureAttributionRecord> {
  const lockKey = JSON.stringify([
    params.organizationId,
    "capture_attr",
    params.emailNormalized,
  ]);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
  );

  // Idempotent if attribution row already exists for this submission
  const [existingForSubmission] = await tx
    .select()
    .from(captureAttributions)
    .where(
      and(
        eq(captureAttributions.organizationId, params.organizationId),
        eq(captureAttributions.submissionId, params.submissionId),
      ),
    )
    .limit(1);
  if (existingForSubmission) {
    return toCaptureAttributionRecord(existingForSubmission);
  }

  const [existingFirst] = await tx
    .select({ id: captureAttributions.id })
    .from(captureAttributions)
    .where(
      and(
        eq(captureAttributions.organizationId, params.organizationId),
        eq(captureAttributions.emailNormalized, params.emailNormalized),
        eq(captureAttributions.isFirstTouch, true),
      ),
    )
    .limit(1);

  const isFirstTouch = !existingFirst;
  if (!isFirstTouch) {
    await tx
      .update(captureAttributions)
      .set({ isLastTouch: false })
      .where(
        and(
          eq(captureAttributions.organizationId, params.organizationId),
          eq(captureAttributions.emailNormalized, params.emailNormalized),
          eq(captureAttributions.isLastTouch, true),
        ),
      );
  }

  const now = params.now ?? new Date();
  const [inserted] = await tx
    .insert(captureAttributions)
    .values({
      organizationId: params.organizationId,
      id: randomUUID(),
      submissionId: params.submissionId,
      emailNormalized: params.emailNormalized,
      crmContactId: params.crmContactId ?? null,
      utmSource: params.utmSource,
      utmMedium: params.utmMedium,
      utmCampaign: params.utmCampaign,
      utmTerm: params.utmTerm,
      utmContent: params.utmContent,
      referrer: params.referrer,
      landingPath: params.landingPath,
      isFirstTouch,
      isLastTouch: true,
      occurredAt: params.occurredAt,
      createdAt: now,
    })
    .returning();

  return toCaptureAttributionRecord(inserted!);
}

export async function loadFirstAndLastTouch(
  tx: DbExecutor,
  organizationId: string,
  emailNormalized: string,
): Promise<{
  firstTouch: CaptureUtmTouch | null;
  lastTouch: CaptureUtmTouch | null;
}> {
  const [firstRow] = await tx
    .select()
    .from(captureAttributions)
    .where(
      and(
        eq(captureAttributions.organizationId, organizationId),
        eq(captureAttributions.emailNormalized, emailNormalized),
        eq(captureAttributions.isFirstTouch, true),
      ),
    )
    .limit(1);

  const [lastRow] = await tx
    .select()
    .from(captureAttributions)
    .where(
      and(
        eq(captureAttributions.organizationId, organizationId),
        eq(captureAttributions.emailNormalized, emailNormalized),
        eq(captureAttributions.isLastTouch, true),
      ),
    )
    .orderBy(desc(captureAttributions.occurredAt))
    .limit(1);

  return {
    firstTouch: toCaptureUtmTouch(firstRow),
    lastTouch: toCaptureUtmTouch(lastRow),
  };
}
