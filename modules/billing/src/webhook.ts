import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { BillingCurrency, BillingPaymentMethod } from "@owneverything/contracts";
import {
  ActionError,
  isAppEnabled,
  readAppSecrets,
  type ActionRuntime,
  type Db,
} from "@owneverything/core";
import { BILLING_WEBHOOK_SERVICE } from "./index.ts";

/** Maximum accepted webhook body size (1 MiB). */
export const MAX_BILLING_WEBHOOK_BYTES = 1024 * 1024;
/** Accepted replay window in seconds (5 minutes). */
export const BILLING_WEBHOOK_SIGNATURE_WINDOW_SECONDS = 300;

export const BillingWebhookPayload = z.strictObject({
  externalRef: z.string().trim().min(1).max(200),
  invoiceId: z.uuid(),
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  currency: BillingCurrency,
  method: BillingPaymentMethod.optional(),
  receivedAt: z.iso.datetime({ offset: true }).optional(),
});
export type BillingWebhookPayload = z.infer<typeof BillingWebhookPayload>;

const RecordPaymentOutcome = z.object({
  duplicate: z.boolean(),
  invoice: z.object({
    id: z.uuid(),
    status: z.string(),
  }),
});

const reply = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function issues(error: z.ZodError) {
  return error.issues.slice(0, 10).map((issue) => ({
    path: issue.path.map(String).join(".") || "(body)",
    code: issue.code,
  }));
}

export function signBillingWebhook(
  secret: string,
  timestampSeconds: string | number,
  rawBody: Uint8Array | string,
): string {
  const ts = String(timestampSeconds);
  const digest = createHmac("sha256", secret)
    .update(`${ts}.`)
    .update(rawBody)
    .digest("hex");
  return `t=${ts},v1=${digest}`;
}

interface ParsedSignatureHeader {
  timestamp: string;
  v1Signatures: string[];
}

function parseSignatureHeaders(headers: Headers): ParsedSignatureHeader | null {
  const stripeSig = headers.get("stripe-signature");
  const billingSig = headers.get("x-billing-signature");
  const billingTs = headers.get("x-billing-timestamp");

  const combined = stripeSig ?? billingSig;
  if (!combined) return null;

  if (combined.includes("t=") || combined.includes(",")) {
    let timestamp: string | null = null;
    const v1Signatures: string[] = [];
    for (const part of combined.split(",")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (key === "t" && /^\d{10}$/.test(val)) {
        timestamp = val;
      } else if (key === "v1" && /^[a-f0-9]{64}$/i.test(val)) {
        v1Signatures.push(val.toLowerCase());
      }
    }
    if (!timestamp && billingTs && /^\d{10}$/.test(billingTs.trim())) {
      timestamp = billingTs.trim();
    }
    if (!timestamp || v1Signatures.length === 0) return null;
    return { timestamp, v1Signatures };
  }

  if (billingTs && /^\d{10}$/.test(billingTs.trim())) {
    const match = /^v1=([a-f0-9]{64})$/i.exec(combined.trim());
    if (!match) return null;
    return {
      timestamp: billingTs.trim(),
      v1Signatures: [match[1]!.toLowerCase()],
    };
  }

  return null;
}

export function createBillingWebhookHandler(
  platform: { runtime: Pick<ActionRuntime, "execute">; db: Db },
  config: { organizationId: string; log?: (message: string) => void },
  now = () => Date.now(),
) {
  const decoySecret = randomBytes(32).toString("hex");
  const log = config.log ?? console.error;
  const unauthorized = () => reply(401, { error: "Unauthorized" });

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return reply(405, { error: "POST required" });
    }

    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_BILLING_WEBHOOK_BYTES
    ) {
      return reply(413, { error: "Payload too large" });
    }

    const chunks: Uint8Array[] = [];
    const reader = request.body?.getReader();
    if (reader) {
      let totalBytes = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          totalBytes += part.value.length;
          if (totalBytes > MAX_BILLING_WEBHOOK_BYTES) {
            await reader.cancel();
            return reply(413, { error: "Payload too large" });
          }
          chunks.push(part.value);
        }
      } catch {
        return reply(400, { error: "Unable to read request body" });
      } finally {
        reader.releaseLock();
      }
    }

    const raw = Buffer.concat(chunks);
    const parsedHeader = parseSignatureHeaders(request.headers);

    let secret: string | null = null;
    let enabled = false;
    try {
      enabled = await isAppEnabled(
        platform.db,
        config.organizationId,
        "billing",
      );
      if (enabled) {
        const secrets = await readAppSecrets(
          platform.db,
          config.organizationId,
          "billing",
        );
        const candidate = secrets["providerWebhookSecret"];
        if (typeof candidate === "string" && candidate.length > 0) {
          secret = candidate;
        }
      }
    } catch {
      log(
        `Billing webhook for organization "${config.organizationId}" could not open stored webhook secret.`,
      );
      secret = null;
    }

    const timestamp = parsedHeader?.timestamp ?? "0000000000";
    const expectedHex = createHmac("sha256", secret ?? decoySecret)
      .update(`${timestamp}.`)
      .update(raw)
      .digest("hex");
    const expectedBuf = Buffer.from(expectedHex, "utf8");

    const withinWindow =
      parsedHeader !== null &&
      Math.abs(now() / 1000 - Number(parsedHeader.timestamp)) <=
        BILLING_WEBHOOK_SIGNATURE_WINDOW_SECONDS;

    let signatureMatches = false;
    if (parsedHeader) {
      for (const candidateHex of parsedHeader.v1Signatures) {
        const candidateBuf = Buffer.from(candidateHex, "utf8");
        if (
          candidateBuf.length === expectedBuf.length &&
          timingSafeEqual(candidateBuf, expectedBuf)
        ) {
          signatureMatches = true;
        }
      }
    }

    if (!enabled || !secret || !withinWindow || !signatureMatches) {
      return unauthorized();
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw.toString("utf8"));
    } catch {
      return reply(400, { error: "Invalid JSON" });
    }

    const payload = BillingWebhookPayload.safeParse(parsedJson);
    if (!payload.success) {
      return reply(400, {
        error: "Invalid webhook payload",
        issues: issues(payload.error),
      });
    }

    const principal = {
      organizationId: config.organizationId,
      actor: { kind: "service" as const, id: BILLING_WEBHOOK_SERVICE },
      permissions: ["billing:manage"],
    };
    const idempotencyKey = `billing.webhook:${config.organizationId}:${createHash("sha256").update(raw).digest("hex")}`;

    try {
      const outcome = RecordPaymentOutcome.parse(
        await platform.runtime.execute(
          "billing.invoice.recordPayment",
          {
            invoiceId: payload.data.invoiceId,
            amountMinor: payload.data.amountMinor,
            currency: payload.data.currency,
            method: payload.data.method ?? "card",
            externalRef: payload.data.externalRef,
            ...(payload.data.receivedAt
              ? { receivedAt: payload.data.receivedAt }
              : {}),
          },
          principal,
          idempotencyKey,
        ),
      );
      return reply(200, {
        ok: true,
        duplicate: outcome.duplicate,
        invoiceId: outcome.invoice.id,
        status: outcome.invoice.status,
      });
    } catch (error) {
      if (error instanceof ActionError) {
        const status = {
          NOT_FOUND: 404,
          FORBIDDEN: 403,
          CONFLICT: 409,
          INVALID_INPUT: 400,
        }[error.code];
        const message = {
          NOT_FOUND: "Invoice not found",
          FORBIDDEN: "Billing payment recording is not permitted",
          CONFLICT: error.message,
          INVALID_INPUT: error.message,
        }[error.code];
        return reply(status, { error: message });
      }
      if (error instanceof z.ZodError) {
        return reply(400, { error: "Invalid webhook result" });
      }
      return reply(503, { error: "Payment could not be recorded; retry" });
    }
  };
}
