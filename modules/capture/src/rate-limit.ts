import { sql } from "drizzle-orm";
import type { DbExecutor } from "@owneverything/core";
import { captureRateLimits } from "./schema.ts";

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  retryAfterSeconds: number;
}

export async function consumeRateLimit(
  db: DbExecutor,
  params: {
    organizationId: string;
    scopeKey: string;
    limit: number;
    windowSeconds: number;
    now?: Date;
  },
): Promise<RateLimitResult> {
  const nowMs = (params.now ?? new Date()).getTime();
  const windowMs = params.windowSeconds * 1000;
  const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const windowStart = new Date(windowStartMs);
  const expiresAt = new Date(windowStartMs + windowMs);

  const [row] = await db
    .insert(captureRateLimits)
    .values({
      organizationId: params.organizationId,
      scopeKey: params.scopeKey,
      windowStart,
      count: 1,
      expiresAt,
    })
    .onConflictDoUpdate({
      target: [
        captureRateLimits.organizationId,
        captureRateLimits.scopeKey,
        captureRateLimits.windowStart,
      ],
      set: {
        count: sql`${captureRateLimits.count} + 1`,
      },
    })
    .returning({ count: captureRateLimits.count });

  const count = row?.count ?? 1;
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((expiresAt.getTime() - nowMs) / 1000),
  );
  return {
    allowed: count <= params.limit,
    count,
    limit: params.limit,
    retryAfterSeconds,
  };
}

export async function pruneExpiredRateLimits(
  db: DbExecutor,
  now: Date = new Date(),
): Promise<void> {
  try {
    await db.execute(sql`
      delete from ${captureRateLimits}
      where ctid in (
        select ctid from ${captureRateLimits}
        where expires_at < ${now}
        limit 200
      )
    `);
  } catch {
    // Best-effort bounded cleanup; never fail requests.
  }
}
