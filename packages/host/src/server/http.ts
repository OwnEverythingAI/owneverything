import { z } from "zod";
import { UI_PLUGIN_HTTP_ACTION_MAX_BODY_BYTES } from "@owneverything/contracts";
import { ActionError, type Principal } from "@owneverything/core";
import {
  AccessError,
  requirePrincipalOrPersonalToken,
} from "@owneverything/core/auth";
import type { Workspace } from "./workspace.ts";

const DEFAULT_ACTION_MAX_BYTES = 64 * 1024;
const LARGE_DOCUMENT_ACTION_BYTES = 2 * 1024 * 1024;
const FILE_ACTION_MAX_BYTES = 7 * 1024 * 1024;
const LARGE_DOCUMENT_ACTIONS = new Set([
  "documents.document.create",
  "documents.document.update",
]);
const LARGE_UI_PLUGIN_ACTIONS = new Set([
  "workspace.uiPlugin.create",
  "workspace.uiPlugin.revision.create",
]);

const invocation = z
  .object({
    action: z.string().min(1).max(100),
    input: z.unknown(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();

async function readJsonTextWithSize(
  request: Request,
  maxBytes: number,
): Promise<{ text: string; size: number }> {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    throw new AccessError(415, "JSON is required");
  const reader = request.body?.getReader();
  if (!reader) throw new AccessError(400, "A request body is required");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new AccessError(413, "Request is too large");
      }
      chunks.push(value);
    }
    return {
      text: Buffer.concat(chunks).toString("utf8"),
      size,
    };
  } finally {
    reader.releaseLock();
  }
}

/** Bound the stream, not just the untrusted Content-Length header. */
export async function readJson(
  request: Request,
  maxBytes = DEFAULT_ACTION_MAX_BYTES,
): Promise<unknown> {
  const { text } = await readJsonTextWithSize(request, maxBytes);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new AccessError(400, "Invalid JSON");
    throw error;
  }
}

function hasPersonalBearerToken(headers: Headers): boolean {
  const raw = headers.get("authorization");
  if (!raw) return false;
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  return Boolean(match?.[1]?.startsWith("oe_user_"));
}

export interface RequestAuthHeaderOptions {
  allowSameOriginGetCookie?: boolean;
}

/**
 * Enforces Origin checks for browser requests and allows origin-less
 * requests when authenticated via a Personal AI Bearer (`oe_user_...`)
 * token (cookies are stripped so origin-less bearer requests can never use cookies).
 * When `allowSameOriginGetCookie` is enabled (for `EventSource` on `GET /api/events`,
 * where browsers omit `Origin` on same-origin GETs), origin-less GET requests with
 * cookies are allowed only when `Sec-Fetch-Site` is absent, `"same-origin"`, or `"none"`.
 */
export function resolveRequestAuthHeaders(
  request: Request,
  baseURL: string,
  options: RequestAuthHeaderOptions = {},
): Headers {
  const origin = request.headers.get("origin");
  if (origin !== null) {
    if (origin !== new URL(baseURL).origin) {
      throw new AccessError(403, "Untrusted request origin");
    }
    return request.headers;
  }
  if (hasPersonalBearerToken(request.headers)) {
    const sanitized = new Headers(request.headers);
    sanitized.delete("cookie");
    return sanitized;
  }
  if (request.headers.get("cookie")) {
    if (
      options.allowSameOriginGetCookie &&
      request.method.toUpperCase() === "GET"
    ) {
      const secFetchSite = request.headers
        .get("sec-fetch-site")
        ?.trim()
        .toLowerCase();
      if (
        !secFetchSite ||
        secFetchSite === "same-origin" ||
        secFetchSite === "none"
      ) {
        return request.headers;
      }
    }
    throw new AccessError(403, "Untrusted request origin");
  }
  throw new AccessError(401, "Sign in to continue");
}

export async function resolveWorkspacePrincipal(
  workspace: NonNullable<Workspace>,
  headers: Headers,
): Promise<Principal> {
  if (
    hasPersonalBearerToken(headers) &&
    workspace.rolePermissions &&
    workspace.auth &&
    workspace.platform?.db
  ) {
    return requirePrincipalOrPersonalToken(
      workspace.platform.db,
      workspace.auth,
      workspace.config.organizationId,
      headers,
      workspace.rolePermissions,
    );
  }
  return workspace.principal(headers);
}

export async function handleAction(
  request: Request,
  workspace: Workspace,
  files = false,
) {
  try {
    if (!workspace)
      throw new AccessError(404, "Persistence is disabled in demo mode");
    const authHeaders = resolveRequestAuthHeaders(
      request,
      workspace.config.baseURL,
    );
    const principal = await resolveWorkspacePrincipal(workspace, authHeaders);
    const { text, size } = await readJsonTextWithSize(
      request,
      files ? FILE_ACTION_MAX_BYTES : LARGE_DOCUMENT_ACTION_BYTES,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError) {
        if (!files && size > DEFAULT_ACTION_MAX_BYTES)
          throw new AccessError(413, "Request is too large");
        throw new AccessError(400, "Invalid JSON");
      }
      throw error;
    }
    const rawAction =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { action?: unknown }).action
        : undefined;
    const maxAllowedBytes = files
      ? FILE_ACTION_MAX_BYTES
      : typeof rawAction === "string" && LARGE_DOCUMENT_ACTIONS.has(rawAction)
        ? LARGE_DOCUMENT_ACTION_BYTES
        : typeof rawAction === "string" && LARGE_UI_PLUGIN_ACTIONS.has(rawAction)
          ? UI_PLUGIN_HTTP_ACTION_MAX_BODY_BYTES
          : DEFAULT_ACTION_MAX_BYTES;
    if (!files && size > maxAllowedBytes)
      throw new AccessError(413, "Request is too large");
    const body = invocation.parse(parsed);
    if (
      files &&
      ![
        "documents.file.create",
        "documents.file.update",
        "documents.file.download",
      ].includes(body.action)
    )
      throw new AccessError(400, "This endpoint accepts only file actions");
    const scheduleRunId =
      request.headers.get("x-owneverything-schedule-run-id")?.trim() ?? "";
    const scheduleLeaseToken =
      request.headers.get("x-owneverything-schedule-lease")?.trim() ?? "";
    const result =
      scheduleRunId && scheduleLeaseToken
        ? await workspace.platform.runtime.execute(
            body.action,
            body.input,
            principal,
            body.idempotencyKey,
            {
              pairedScheduleLease: {
                scheduleRunId,
                leaseToken: scheduleLeaseToken,
              },
            },
          )
        : await workspace.platform.runtime.execute(
            body.action,
            body.input,
            principal,
            body.idempotencyKey,
          );
    return Response.json(
      { result },
      { headers: { "Cache-Control": "no-store", Vary: "Origin" } },
    );
  } catch (error) {
    return actionErrorResponse(error);
  }
}

export function actionErrorResponse(error: unknown) {
  const status =
    error instanceof AccessError
      ? error.status
      : error instanceof z.ZodError
        ? 400
        : error instanceof ActionError
          ? {
              NOT_FOUND: 404,
              FORBIDDEN: 403,
              CONFLICT: 409,
              INVALID_INPUT: 400,
            }[error.code]
          : 500;
  const message =
    error instanceof AccessError || error instanceof ActionError
      ? error.message
      : error instanceof z.ZodError
        ? "Check the submitted fields"
        : "Unable to complete the action";
  return Response.json(
    { error: message },
    { status, headers: { "Cache-Control": "no-store", Vary: "Origin" } },
  );
}
