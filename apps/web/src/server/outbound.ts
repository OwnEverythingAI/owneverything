import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  IngestOutboundWebhookFeedbackInput,
  IngestOutboundWebhookFeedbackResult,
} from "@owneverything/contracts";
import {
  ActionError,
  isAppEnabled,
  readAppSecrets,
  verifyStandardWebhook,
  type ActionRuntime,
  type Db,
} from "@owneverything/core";
import { getWorkspace } from "@owneverything/host/server";
import { OUTBOUND_WEBHOOK_SERVICE } from "@owneverything/mod-outbound";
import {
  defaultEmailWebhookLogger,
  emitEmailWebhookLog,
  type EmailWebhookLogger,
} from "./webhook-log.ts";

export const MAX_OUTBOUND_WEBHOOK_BYTES = 1024 * 1024;

const reply = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export type NormalizedOutboundWebhookEvent =
  | { kind: "ignored" }
  | { kind: "invalid" }
  | {
      kind: "feedback";
      payload: IngestOutboundWebhookFeedbackInput;
      /** The provider inbox the event names, when it names one. */
      providerInboxId: string | null;
    };

/**
 * A verified bounce or complaint event as Outbound's feedback intake reads it.
 * Shared by `POST /webhooks/email/outbound` and the workspace email connection
 * webhook (ADR 0089), so both record the same event under the same ID.
 */
export function normalizeOutboundWebhookPayload(
  rawPayload: unknown,
  headerEventId: string,
): NormalizedOutboundWebhookEvent {
  const obj = asRecord(rawPayload);
  if (!obj) return { kind: "invalid" };

  const rawEventType =
    nonEmptyString(obj["event_type"]) ??
    nonEmptyString(obj["type"]) ??
    nonEmptyString(obj["event"]);
  const rawKind = nonEmptyString(obj["kind"]);

  let feedbackKind: "hard_bounce" | "complaint" | null = null;
  if (rawKind === "hard_bounce" || rawKind === "complaint") {
    feedbackKind = rawKind;
  } else if (rawEventType) {
    const lowerType = rawEventType.toLowerCase();
    if (
      lowerType === "message.bounced" ||
      lowerType === "email.bounced" ||
      lowerType === "hard_bounce" ||
      lowerType === "bounce"
    ) {
      const dataObj = asRecord(obj["data"]);
      const bounceObj =
        asRecord(obj["bounce"]) ?? asRecord(dataObj?.["bounce"]);
      const bounceType = nonEmptyString(bounceObj?.["type"])?.toLowerCase();
      if (bounceType === "transient" || bounceType === "soft") {
        return { kind: "ignored" };
      }
      feedbackKind = "hard_bounce";
    } else if (
      lowerType === "message.complained" ||
      lowerType === "email.complained" ||
      lowerType === "complaint"
    ) {
      feedbackKind = "complaint";
    } else {
      return { kind: "ignored" };
    }
  } else {
    return { kind: "invalid" };
  }

  const dataObj = asRecord(obj["data"]);
  const messageObj =
    asRecord(obj["message"]) ?? asRecord(dataObj?.["message"]);
  const bounceObj = asRecord(obj["bounce"]) ?? asRecord(dataObj?.["bounce"]);
  const complaintObj =
    asRecord(obj["complaint"]) ?? asRecord(dataObj?.["complaint"]);

  const providerMessageId =
    nonEmptyString(obj["providerMessageId"]) ??
    nonEmptyString(obj["provider_message_id"]) ??
    nonEmptyString(obj["message_id"]) ??
    nonEmptyString(dataObj?.["providerMessageId"]) ??
    nonEmptyString(dataObj?.["provider_message_id"]) ??
    nonEmptyString(dataObj?.["email_id"]) ??
    nonEmptyString(dataObj?.["message_id"]) ??
    nonEmptyString(messageObj?.["message_id"]) ??
    nonEmptyString(bounceObj?.["message_id"]) ??
    nonEmptyString(complaintObj?.["message_id"]);

  const dispatchId =
    nonEmptyString(obj["dispatchId"]) ??
    nonEmptyString(obj["dispatch_id"]) ??
    nonEmptyString(dataObj?.["dispatchId"]) ??
    nonEmptyString(dataObj?.["dispatch_id"]);

  const internetMessageId =
    nonEmptyString(obj["internetMessageId"]) ??
    nonEmptyString(obj["internet_message_id"]) ??
    nonEmptyString(dataObj?.["internetMessageId"]) ??
    nonEmptyString(dataObj?.["internet_message_id"]) ??
    nonEmptyString(messageObj?.["internet_message_id"]);

  const sourceEventId =
    nonEmptyString(obj["sourceEventId"]) ??
    nonEmptyString(obj["source_event_id"]) ??
    nonEmptyString(obj["event_id"]) ??
    nonEmptyString(obj["id"]) ??
    headerEventId;

  const parsed = IngestOutboundWebhookFeedbackInput.safeParse({
    ...(providerMessageId ? { providerMessageId } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    ...(internetMessageId ? { internetMessageId } : {}),
    kind: feedbackKind,
    sourceEventId,
  });
  if (!parsed.success) {
    return { kind: "invalid" };
  }
  const providerInboxId =
    nonEmptyString(bounceObj?.["inbox_id"]) ??
    nonEmptyString(complaintObj?.["inbox_id"]) ??
    nonEmptyString(messageObj?.["inbox_id"]) ??
    null;
  return {
    kind: "feedback",
    payload: parsed.data,
    providerInboxId:
      providerInboxId && providerInboxId.length <= 320 ? providerInboxId : null,
  };
}

export function createOutboundEmailWebhookHandler(
  platform: { runtime: Pick<ActionRuntime, "execute">; db: Db },
  config: {
    organizationId: string;
    envSecret?: () => string | undefined;
    now?: () => number;
    log?: EmailWebhookLogger;
  },
) {
  const nowFn = config.now ?? (() => Date.now());
  const log = config.log ?? defaultEmailWebhookLogger;
  const emit = (status: number, outcome: string, eventType?: string) =>
    emitEmailWebhookLog(log, {
      time: new Date(nowFn()).toISOString(),
      event: "webhook.email",
      route: "outbound",
      organizationId: config.organizationId,
      status,
      outcome,
      ...(eventType ? { eventType } : {}),
    });
  const readEnvSecret =
    config.envSecret ??
    (() => process.env["OWNEVERYTHING_EMAIL_WEBHOOK_SIGNING_SECRET"]);
  const unauthorized = () => reply(401, { error: "Unauthorized" });

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return reply(405, { error: "POST required" });
    }

    const id =
      request.headers.get("svix-id") ?? request.headers.get("webhook-id");
    const timestamp =
      request.headers.get("svix-timestamp") ??
      request.headers.get("webhook-timestamp");
    const signature =
      request.headers.get("svix-signature") ??
      request.headers.get("webhook-signature");
    if (!id || !timestamp || !signature) {
      emit(401, "missing_headers");
      return unauthorized();
    }

    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_OUTBOUND_WEBHOOK_BYTES
    ) {
      emit(413, "payload_too_large");
      return reply(413, { error: "Payload too large" });
    }

    const reader = request.body?.getReader();
    if (!reader) {
      emit(400, "missing_body");
      return reply(400, { error: "Body required" });
    }
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        totalBytes += part.value.length;
        if (totalBytes > MAX_OUTBOUND_WEBHOOK_BYTES) {
          await reader.cancel();
          emit(413, "payload_too_large");
          return reply(413, { error: "Payload too large" });
        }
        chunks.push(part.value);
      }
    } catch {
      emit(400, "read_failed");
      return reply(400, { error: "Unable to read request" });
    } finally {
      reader.releaseLock();
    }
    const rawBody = Buffer.concat(chunks);

    let secret: string | null = null;
    try {
      if (await isAppEnabled(platform.db, config.organizationId, "outbound")) {
        const appSecrets = await readAppSecrets(
          platform.db,
          config.organizationId,
          "outbound",
        );
        const workspaceSecret = appSecrets["emailWebhookSigningSecret"]?.trim();
        secret = workspaceSecret || readEnvSecret()?.trim() || null;
      }
    } catch {
      emit(503, "secret_unavailable");
      return reply(503, { error: "Outbound webhook is not available; retry" });
    }

    if (
      !secret ||
      !verifyStandardWebhook({
        secret,
        id,
        timestamp,
        signature,
        rawBody,
        nowMs: nowFn(),
      })
    ) {
      emit(401, secret ? "invalid_signature" : "unconfigured");
      return unauthorized();
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString("utf8"));
    } catch {
      emit(400, "invalid_json");
      return reply(400, { error: "Invalid JSON" });
    }

    const parsedObj = asRecord(parsedJson);
    const rawEventType =
      nonEmptyString(parsedObj?.["event_type"]) ??
      nonEmptyString(parsedObj?.["type"]) ??
      nonEmptyString(parsedObj?.["event"]);

    const normalized = normalizeOutboundWebhookPayload(parsedJson, id);
    if (normalized.kind === "ignored") {
      emit(200, "ignored", rawEventType);
      return reply(200, { ok: true, outcome: "ignored" });
    }
    if (normalized.kind === "invalid") {
      emit(400, "invalid_payload", rawEventType);
      return reply(400, { error: "Invalid outbound webhook payload" });
    }

    try {
      const result = IngestOutboundWebhookFeedbackResult.parse(
        await platform.runtime.execute(
          "outbound.webhook.ingest",
          normalized.payload,
          {
            organizationId: config.organizationId,
            actor: { kind: "service", id: OUTBOUND_WEBHOOK_SERVICE },
            permissions: ["outbound:run"],
          },
          randomUUID(),
        ),
      );
      emit(
        200,
        result.duplicate
          ? "duplicate"
          : result.recorded
            ? "recorded"
            : "unmatched",
        rawEventType,
      );
      return reply(200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      if (error instanceof ActionError) {
        const status = {
          NOT_FOUND: 404,
          FORBIDDEN: 403,
          CONFLICT: 409,
          INVALID_INPUT: 400,
        }[error.code];
        emit(status, `action_${error.code.toLowerCase()}`, rawEventType);
        return reply(status, { error: "Outbound webhook could not be recorded" });
      }
      emit(503, "action_unavailable", rawEventType);
      return reply(503, { error: "Outbound webhook is not available; retry" });
    }
  };
}

export async function handleOutboundEmailWebhook(
  request: Request,
  workspace = getWorkspace(),
) {
  if (!workspace) {
    return new Response("Workspace is not configured", { status: 503 });
  }
  return createOutboundEmailWebhookHandler(
    { runtime: workspace.platform.runtime, db: workspace.platform.db },
    { organizationId: workspace.config.organizationId },
  )(request);
}
