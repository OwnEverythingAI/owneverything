import { createHash } from "node:crypto";
import {
  ReconcileSuppressionsResult,
  SuppressionReconcileHttpBody,
} from "@owneverything/contracts";
import {
  ActionError,
  SUPPRESSION_RECONCILE,
  isSendBarrierBlocked,
  markSendBarrierClearedInMemory,
  parseSendBarrierEnv,
  verifyContextTimestampedHmac,
  verifyTimestampedHmac,
} from "@owneverything/core";
import { PayloadTooLargeError, readBoundedBytes } from "./hooks.ts";
import type { Workspace } from "./workspace.ts";

export const MAX_SUPPRESSION_RECONCILE_BYTES = 1024 * 1024;
export const SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT = "suppression-reconcile";

const noStore = { "Cache-Control": "no-store" };

function reply(status: number, body: object, headers: HeadersInit = {}) {
  return Response.json(body, { status, headers: { ...noStore, ...headers } });
}

export interface SuppressionReconcileHandlerOptions {
  /**
   * Shared secret for HMAC verification. Defaults to
   * `OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET` when set, otherwise
   * `OWNEVERYTHING_TICK_SECRET`.
   */
  secret?: string | undefined;
  now?: () => number;
}

/**
 * `POST /api/internal/suppressions/reconcile`:
 * Verifies the Control Plane HMAC signature (domain-separated `v2` when
 * `OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET` or
 * `X-OwnEverything-Signature-Context` is present, with `v1` compatibility for
 * existing `OWNEVERYTHING_TICK_SECRET` callers), checks `organizationId`, and
 * invokes `workspace.suppression.reconcile` so externally buffered suppressions
 * replay atomically and the send barrier clears.
 */
export async function handleSuppressionReconcile(
  request: Request,
  workspace: Workspace,
  options: SuppressionReconcileHandlerOptions = {},
): Promise<Response> {
  if (request.method !== "POST") {
    return reply(405, { error: "Method not allowed" }, { Allow: "POST" });
  }
  const dedicatedSecret =
    process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"]?.trim();
  const usingDedicatedSecret = Boolean(
    options.secret === undefined && dedicatedSecret,
  );
  const secret = (
    options.secret ??
    (usingDedicatedSecret
      ? dedicatedSecret
      : process.env["OWNEVERYTHING_TICK_SECRET"])
  )?.trim();
  if (!secret || secret.length < 16) {
    return reply(503, { error: "Suppression reconciliation is not configured" });
  }

  let rawBody: Buffer;
  try {
    rawBody = await readBoundedBytes(request, MAX_SUPPRESSION_RECONCILE_BYTES);
  } catch (error) {
    return error instanceof PayloadTooLargeError
      ? reply(413, { error: "Payload too large" })
      : reply(400, { error: "Unable to read request" });
  }

  const now = options.now ?? Date.now;
  const nowMs = now();
  const timestamp = request.headers.get("x-owneverything-timestamp");
  const signature = request.headers.get("x-owneverything-signature");
  const signatureContext = request.headers
    .get("x-owneverything-signature-context")
    ?.trim();

  if (
    signatureContext !== undefined &&
    signatureContext !== SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT
  ) {
    return reply(401, { error: "Invalid suppression reconciliation signature" });
  }

  const requireV2 =
    usingDedicatedSecret || signatureContext !== undefined || signature?.startsWith("v2=");
  const verified = requireV2
    ? verifyContextTimestampedHmac({
        context: SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        secret,
        timestamp,
        signature,
        rawBody,
        nowMs,
      })
    : verifyTimestampedHmac({
        scheme: "v1",
        secret,
        timestamp,
        signature,
        rawBody,
        nowMs,
      });

  if (!verified) {
    return reply(401, { error: "Invalid suppression reconciliation signature" });
  }

  if (!workspace) {
    return reply(503, { error: "Workspace is not configured" });
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return reply(400, { error: "Invalid JSON" });
  }

  const parsed = SuppressionReconcileHttpBody.safeParse(json);
  if (!parsed.success) {
    return reply(400, { error: "Invalid suppression reconciliation payload" });
  }

  const organizationId = workspace.config.organizationId;
  if (parsed.data.organizationId !== organizationId) {
    return reply(403, {
      error: "Suppression reconciliation is addressed to a different workspace",
    });
  }

  const canonicalPayload = {
    organizationId: parsed.data.organizationId,
    barrierId: parsed.data.barrierId ?? null,
    finalize: parsed.data.finalize,
    suppressions: parsed.data.suppressions.map((item) => ({
      channel: item.channel,
      matchKind: item.matchKind,
      targetNormalized: item.targetNormalized,
      scope: item.scope,
      reason: item.reason,
      sourceEventId: item.sourceEventId,
      createdAt: item.createdAt,
    })),
  };
  const bodyHash = createHash("sha256")
    .update(JSON.stringify(canonicalPayload))
    .digest("hex")
    .slice(0, 32);
  const idempotencyKey = parsed.data.barrierId
    ? `reconcile:${parsed.data.barrierId.slice(0, 120)}:${bodyHash}`
    : `reconcile:${bodyHash}`;

  try {
    const result = ReconcileSuppressionsResult.parse(
      await workspace.platform.runtime.execute(
        "workspace.suppression.reconcile",
        {
          ...(parsed.data.barrierId
            ? { barrierId: parsed.data.barrierId }
            : {}),
          finalize: parsed.data.finalize,
          suppressions: parsed.data.suppressions,
        },
        {
          organizationId,
          actor: { kind: "service", id: "control-plane:suppression-reconcile" },
          permissions: [SUPPRESSION_RECONCILE],
        },
        idempotencyKey,
      ),
    );
    const currentBarrier = parseSendBarrierEnv();
    if (
      parsed.data.finalize === true &&
      currentBarrier.state === "active" &&
      currentBarrier.barrierId === null &&
      result.barrierCleared
    ) {
      markSendBarrierClearedInMemory(organizationId, null);
      workspace.platform.workers?.wakeRequiresSendBarrierClear?.(organizationId);
    }
    const currentlyCleared = workspace.platform.db
      ? !(await isSendBarrierBlocked(workspace.platform.db, organizationId))
      : result.barrierCleared;
    return reply(200, { ...result, barrierCleared: currentlyCleared });
  } catch (error) {
    if (error instanceof ActionError) {
      const status =
        error.code === "INVALID_INPUT"
          ? 400
          : error.code === "FORBIDDEN"
            ? 403
            : error.code === "CONFLICT"
              ? 409
              : 500;
      return reply(status, { error: error.message });
    }
    console.error("Suppression reconciliation failed");
    return reply(503, { error: "Suppression reconciliation could not complete" });
  }
}
