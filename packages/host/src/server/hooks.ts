import { ExternalInboundWebhookPort } from "@owneverything/contracts";
import type { Workspace } from "./workspace.ts";

/** Maximum inbound webhook request body size (256 KiB). */
export const MAX_INBOUND_HOOK_BYTES = 256 * 1024;

export class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large");
    this.name = "PayloadTooLargeError";
  }
}

/** Reads raw bytes from a Request body stream without exceeding `maxBytes`. */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<Buffer> {
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    const parsedLength = Number(rawLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new PayloadTooLargeError();
    }
  }

  const reader = request.body?.getReader();
  if (!reader) {
    return Buffer.alloc(0);
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}

/**
 * Handles generic inbound webhooks at `POST /api/hooks/$hookToken` (ADR 0070 + ADR 0072).
 * Enforces POST, reads bounded raw bytes up to 256 KiB, and forwards headers + raw
 * Buffer to the `ExternalInboundWebhookPort` capability port.
 */
export async function handleInboundHook(
  request: Request,
  hookToken: string,
  workspace: Workspace,
): Promise<Response> {
  const noStoreHeaders = { "Cache-Control": "no-store" };

  if (request.method !== "POST") {
    return Response.json(
      { status: "error", error: "Method not allowed" },
      { status: 405, headers: { ...noStoreHeaders, Allow: "POST" } },
    );
  }

  if (!workspace) {
    return Response.json(
      { status: "error", error: "Workspace is not configured" },
      { status: 503, headers: noStoreHeaders },
    );
  }

  const trimmedToken = hookToken.trim();
  if (!trimmedToken || trimmedToken.length > 256) {
    return Response.json(
      { status: "error", error: "Webhook endpoint not found" },
      { status: 404, headers: noStoreHeaders },
    );
  }

  const service = workspace.platform.ports.get(ExternalInboundWebhookPort);
  if (!service) {
    return Response.json(
      {
        status: "error",
        error: "Inbound webhooks are not supported in this workspace",
      },
      { status: 404, headers: noStoreHeaders },
    );
  }

  let rawBody: Buffer;
  try {
    rawBody = await readBoundedBytes(request, MAX_INBOUND_HOOK_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return Response.json(
        { status: "error", error: "Payload too large" },
        { status: 413, headers: noStoreHeaders },
      );
    }
    return Response.json(
      { status: "error", error: "Unable to read webhook request body" },
      { status: 400, headers: noStoreHeaders },
    );
  }

  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  const forwardedFor = headers["x-forwarded-for"]?.split(",")[0]?.trim();
  const sourceIp = forwardedFor || headers["x-real-ip"]?.trim() || undefined;

  try {
    const result = await service.receiveWebhook(workspace.platform.db, {
      hookToken: trimmedToken,
      headers,
      rawBody,
      ...(sourceIp ? { sourceIp } : {}),
    });
    return Response.json(result.body, {
      status: result.status,
      headers: noStoreHeaders,
    });
  } catch {
    return Response.json(
      { status: "error", error: "Unable to process inbound webhook" },
      { status: 500, headers: noStoreHeaders },
    );
  }
}
