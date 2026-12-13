import { and, eq } from "drizzle-orm";
import { ActionError } from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import { sendBarrierResolutions } from "../workspace/suppression-schema.ts";
import { emailBarrierClears } from "../workspace/email-dispatch-schema.ts";

export type ParsedSendBarrier =
  | { readonly state: "clear"; readonly active: false }
  | {
      readonly state: "active";
      readonly active: true;
      readonly barrierId: string | null;
    }
  | { readonly state: "malformed"; readonly active: true; readonly barrierId: null };

const PENDING_PREFIX = "pending_reconciliation";
const MAX_CACHED_BARRIERS_PER_ORG = 100;

const clearedBarriersByOrg = new Map<string, Set<string>>();
const unconditionalClearedOrgs = new Set<string>();

/**
 * Parses `OWNEVERYTHING_SEND_BARRIER`:
 * - unset / `""` / `"clear"` -> `{ state: "clear", active: false }`
 * - `"pending_reconciliation"` -> `{ state: "active", active: true, barrierId: null }`
 * - `"pending_reconciliation:<barrierId>"` -> `{ state: "active", active: true, barrierId }`
 * - any other non-empty string fails closed -> `{ state: "malformed", active: true, barrierId: null }`
 */
export function parseSendBarrierEnv(
  env: NodeJS.ProcessEnv = process.env,
): ParsedSendBarrier {
  const raw = env["OWNEVERYTHING_SEND_BARRIER"]?.trim();
  if (!raw || raw === "clear") {
    return { state: "clear", active: false };
  }
  if (raw === PENDING_PREFIX) {
    return { state: "active", active: true, barrierId: null };
  }
  if (raw.startsWith(`${PENDING_PREFIX}:`)) {
    const barrierId = raw.slice(PENDING_PREFIX.length + 1).trim();
    if (barrierId.length > 0 && barrierId.length <= 200) {
      return { state: "active", active: true, barrierId };
    }
    return { state: "malformed", active: true, barrierId: null };
  }
  return { state: "malformed", active: true, barrierId: null };
}

export function markSendBarrierClearedInMemory(
  organizationId: string,
  barrierId?: string | null,
): void {
  if (barrierId) {
    let set = clearedBarriersByOrg.get(organizationId);
    if (!set) {
      set = new Set();
      clearedBarriersByOrg.set(organizationId, set);
    }
    if (!set.has(barrierId) && set.size >= MAX_CACHED_BARRIERS_PER_ORG) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(barrierId);
    return;
  }
  unconditionalClearedOrgs.add(organizationId);
}

export function resetSendBarrierCacheForTests(): void {
  clearedBarriersByOrg.clear();
  unconditionalClearedOrgs.clear();
}

export async function isSendBarrierBlocked(
  db: DbExecutor,
  organizationId: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly updateMemoryCache?: boolean } = {},
): Promise<boolean> {
  const parsed = parseSendBarrierEnv(env);
  if (parsed.state === "clear") {
    return false;
  }
  if (parsed.state === "malformed") {
    return true;
  }
  if (parsed.barrierId === null) {
    const legacyToken = env["OWNEVERYTHING_SEND_BARRIER_TOKEN"]?.trim();
    if (legacyToken) {
      const [cleared] = await db
        .select({ barrierToken: emailBarrierClears.barrierToken })
        .from(emailBarrierClears)
        .where(
          and(
            eq(emailBarrierClears.organizationId, organizationId),
            eq(emailBarrierClears.barrierToken, legacyToken),
          ),
        )
        .limit(1);
      return !cleared;
    }
    return !unconditionalClearedOrgs.has(organizationId);
  }
  if (clearedBarriersByOrg.get(organizationId)?.has(parsed.barrierId)) {
    return false;
  }
  const [resolution] = await db
    .select({ barrierId: sendBarrierResolutions.barrierId })
    .from(sendBarrierResolutions)
    .where(
      and(
        eq(sendBarrierResolutions.organizationId, organizationId),
        eq(sendBarrierResolutions.barrierId, parsed.barrierId),
      ),
    )
    .limit(1);
  if (resolution) {
    if (options.updateMemoryCache !== false) {
      markSendBarrierClearedInMemory(organizationId, parsed.barrierId);
    }
    return false;
  }
  return true;
}

export async function assertSendBarrierCleared(
  db: DbExecutor,
  organizationId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (await isSendBarrierBlocked(db, organizationId, env)) {
    throw new ActionError(
      "CONFLICT",
      "External sends paused pending suppression reconciliation",
    );
  }
}
