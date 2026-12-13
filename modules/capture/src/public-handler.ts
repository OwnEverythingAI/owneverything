import { createHash, createHmac, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { and, eq } from "drizzle-orm";
import {
  CaptureFormSlug,
  CaptureTokenString,
  EmailAddress,
  EmailDispatchPort,
  PublicCaptureFormView,
  PublicConfirmCaptureResult,
  PublicSubmitCaptureInput,
  PublicSubmitCaptureResult,
} from "@owneverything/contracts";
import {
  ActionError,
  isAppEnabled,
  readAppSecrets,
  type ActionRuntime,
  type Db,
  type PortRegistry,
} from "@owneverything/core";
import {
  CAPTURE_PUBLIC_CONFIRM_SERVICE,
  CAPTURE_PUBLIC_FORM_SERVICE,
} from "./index.ts";
import { consumeRateLimit, pruneExpiredRateLimits } from "./rate-limit.ts";
import { validateCaptureRedirectUrl } from "./redirect.ts";
import { captureForms, captureVerificationTokens } from "./schema.ts";
import { readCaptureAppConfig } from "./shared.ts";
import { parseAndVerifyDoiToken } from "./tokens.ts";
import { verifyTurnstileToken, type TurnstileFetcher } from "./turnstile.ts";

export const MAX_CAPTURE_BODY_BYTES = 32 * 1024;

export interface CapturePublicHandlerOptions {
  organizationId: string;
  tokenSecret?: string | undefined;
  publicBaseUrl?: string | undefined;
  ports?: PortRegistry | undefined;
  trustFlyIp?: boolean | undefined;
  trustRealIp?: boolean | undefined;
  trustForwardedFor?: boolean | undefined;
  turnstileFetcher?: TurnstileFetcher | undefined;
  now?: (() => Date) | undefined;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildSecurityHeaders(options?: {
  turnstile?: boolean;
  formActionOrigin?: string | null;
}): Record<string, string> {
  const formAction = options?.formActionOrigin
    ? `form-action 'self' ${options.formActionOrigin}`
    : "form-action 'self'";
  const csp = options?.turnstile
    ? `default-src 'none'; style-src 'unsafe-inline'; ${formAction}; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com`
    : `default-src 'none'; style-src 'unsafe-inline'; ${formAction}; script-src 'none'`;
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": csp,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
}

function jsonResponse(
  status: number,
  body: object,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function htmlResponse(
  status: number,
  title: string,
  bodyHtml: string,
  options?: {
    turnstile?: boolean;
    formActionOrigin?: string | null;
    extraHeaders?: Record<string, string>;
  },
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 2rem auto; max-width: 34rem; padding: 0 1rem; color: #111827; background: #f9fafb; }
  main { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 0.75rem; padding: 1.5rem; }
  h1 { margin-top: 0; font-size: 1.25rem; }
  label { display: block; font-size: 0.875rem; font-weight: 600; margin-bottom: 0.25rem; }
  input, textarea, select { width: 100%; box-sizing: border-box; padding: 0.5rem 0.625rem; border: 1px solid #d1d5db; border-radius: 0.375rem; font: inherit; margin-bottom: 0.875rem; }
  button { background: #111827; color: #ffffff; border: 0; border-radius: 0.375rem; padding: 0.625rem 1rem; font: inherit; font-weight: 600; cursor: pointer; }
  .hp { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
  .muted { color: #4b5563; font-size: 0.875rem; }
</style>
</head>
<body>
<main>${bodyHtml}</main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...buildSecurityHeaders({
        turnstile: Boolean(options?.turnstile),
        formActionOrigin: options?.formActionOrigin ?? null,
      }),
      ...options?.extraHeaders,
    },
  });
}

function wantsJson(request: Request): boolean {
  const ct = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (ct.includes("application/json")) return true;
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("application/json") && !accept.includes("text/html");
}

function isValidHttpUrl(raw: string | undefined): raw is string {
  if (!raw?.trim()) return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveTrustedClientIp(
  request: Request,
  options: Pick<
    CapturePublicHandlerOptions,
    "trustFlyIp" | "trustRealIp" | "trustForwardedFor"
  >,
): string {
  const trustFly =
    options.trustFlyIp ?? process.env["OWNEVERYTHING_TRUST_FLY_IP"] === "1";
  if (trustFly) {
    const fly = request.headers.get("fly-client-ip")?.trim();
    if (fly) return fly.slice(0, 128);
  }
  const trustReal =
    options.trustRealIp ?? process.env["OWNEVERYTHING_TRUST_REAL_IP"] === "1";
  if (trustReal) {
    const real = request.headers.get("x-real-ip")?.trim();
    if (real) return real.slice(0, 128);
  }
  const trustXff =
    options.trustForwardedFor ??
    process.env["OWNEVERYTHING_TRUST_FORWARDED_FOR"] === "1";
  if (trustXff) {
    const xff = request.headers.get("x-forwarded-for");
    if (xff) {
      const hops = xff
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      for (let i = hops.length - 1; i >= 0; i--) {
        const candidate = hops[i]!;
        if (isIP(candidate) !== 0) {
          return candidate.slice(0, 128);
        }
      }
    }
  }
  return "untrusted-direct";
}

function computeIpHash(ip: string, tokenSecret: string | undefined): string {
  if (tokenSecret) {
    return createHmac("sha256", tokenSecret).update(ip).digest("hex");
  }
  return createHash("sha256").update(ip).digest("hex");
}

async function readBoundedBody(
  request: Request,
): Promise<
  { ok: true; raw: Buffer } | { ok: false; status: 400 | 413; error: string }
> {
  const declaredRaw = request.headers.get("content-length");
  if (declaredRaw !== null) {
    const declared = Number(declaredRaw);
    if (!Number.isFinite(declared) || declared < 0) {
      return { ok: false, status: 400, error: "Invalid content-length" };
    }
    if (declared > MAX_CAPTURE_BODY_BYTES) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }
  const reader = request.body?.getReader();
  if (!reader) return { ok: true, raw: Buffer.alloc(0) };

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.length;
      if (total > MAX_CAPTURE_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: "Request body too large" };
      }
      chunks.push(part.value);
    }
  } catch {
    return { ok: false, status: 400, error: "Unable to read request body" };
  } finally {
    reader.releaseLock();
  }
  return { ok: true, raw: Buffer.concat(chunks) };
}

function parseSubmittedRecord(
  request: Request,
  raw: Buffer,
):
  | { ok: true; data: Record<string, unknown>; isJson: boolean }
  | { ok: false; status: 400 | 415; error: string } {
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  if (ct.startsWith("application/json")) {
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        return { ok: false, status: 400, error: "JSON object required" };
      }
      return {
        ok: true,
        data: parsed as Record<string, unknown>,
        isJson: true,
      };
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON body" };
    }
  }
  if (ct.startsWith("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(raw.toString("utf8"));
    const data: Record<string, unknown> = {};
    const fields: Record<string, string> = {};
    for (const [k, v] of params.entries()) {
      if (k.startsWith("field:")) {
        fields[k.slice("field:".length)] = v;
      } else {
        data[k] = v;
      }
    }
    if (Object.keys(fields).length > 0) {
      data["fields"] = fields;
    }
    return { ok: true, data, isJson: false };
  }
  return {
    ok: false,
    status: 415,
    error: "Unsupported content-type; expected application/json or application/x-www-form-urlencoded",
  };
}

function stringOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function createCapturePublicHandler(
  db: Db,
  runtime: Pick<ActionRuntime, "execute">,
  options: CapturePublicHandlerOptions,
) {
  const { organizationId, tokenSecret, publicBaseUrl, ports } = options;
  const nowFn = options.now ?? (() => new Date());

  async function handleForm(request: Request, rawSlug: string): Promise<Response> {
    const slugParsed = CaptureFormSlug.safeParse(rawSlug);
    if (!slugParsed.success) {
      return wantsJson(request)
        ? jsonResponse(404, { error: "Form not found" })
        : htmlResponse(404, "Form not found", "<h1>Form not found</h1>");
    }
    const slug = slugParsed.data;

    if (!(await isAppEnabled(db, organizationId, "capture"))) {
      return wantsJson(request)
        ? jsonResponse(404, { error: "Form not found" })
        : htmlResponse(404, "Form not found", "<h1>Form not found</h1>");
    }

    if (request.method === "GET") {
      try {
        const view = PublicCaptureFormView.parse(
          await runtime.execute(
            "capture.public.form.get",
            { slug },
            {
              organizationId,
              actor: { kind: "service", id: CAPTURE_PUBLIC_FORM_SERVICE },
              permissions: ["capture:ingest"],
              allowedActions: ["capture.public.form.get"],
            },
          ),
        );

        if (wantsJson(request)) {
          return jsonResponse(200, view);
        }

        const url = new URL(request.url);
        const utmParams = [
          ["utmSource", url.searchParams.get("utm_source")],
          ["utmMedium", url.searchParams.get("utm_medium")],
          ["utmCampaign", url.searchParams.get("utm_campaign")],
          ["utmTerm", url.searchParams.get("utm_term")],
          ["utmContent", url.searchParams.get("utm_content")],
          ["landingPath", url.searchParams.get("landing_path") ?? url.pathname],
        ] as const;

        const hiddenInputs = utmParams
          .filter(([, val]) => Boolean(val))
          .map(
            ([name, val]) =>
              `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(val!)}" />`,
          )
          .join("\n");

        const dynamicFieldsHtml = view.fields
          .map((field) => {
            const label = escapeHtml(field.label);
            const key = `field:${escapeHtml(field.key)}`;
            const reqAttr = field.required ? " required" : "";
            const placeholder = field.placeholder
              ? ` placeholder="${escapeHtml(field.placeholder)}"`
              : "";
            if (field.type === "textarea") {
              return `<label for="${key}">${label}</label><textarea id="${key}" name="${key}" rows="3"${reqAttr}${placeholder}></textarea>`;
            }
            if (field.type === "select" && field.options?.length) {
              const opts = field.options
                .map(
                  (opt) =>
                    `<option value="${escapeHtml(opt)}">${escapeHtml(opt)}</option>`,
                )
                .join("");
              return `<label for="${key}">${label}</label><select id="${key}" name="${key}"${reqAttr}>${opts}</select>`;
            }
            const inputType =
              field.type === "email"
                ? "email"
                : field.type === "url"
                  ? "url"
                  : field.type === "phone"
                    ? "tel"
                    : field.type === "checkbox"
                      ? "checkbox"
                      : "text";
            if (inputType === "checkbox") {
              return `<label><input type="checkbox" name="${key}" value="true"${reqAttr} /> ${label}</label>`;
            }
            return `<label for="${key}">${label}</label><input id="${key}" name="${key}" type="${inputType}"${reqAttr}${placeholder} />`;
          })
          .join("\n");

        const turnstileHtml =
          view.turnstileEnabled && view.turnstileSiteKey
            ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(view.turnstileSiteKey)}"></div>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
            : "";

        const bodyHtml = `
<h1>${escapeHtml(view.name)}</h1>
${view.description ? `<p class="muted">${escapeHtml(view.description)}</p>` : ""}
<form method="POST" action="/p/f/${escapeHtml(encodeURIComponent(view.slug))}">
  <label for="capture-email">Email</label>
  <input id="capture-email" name="email" type="email" required />
  <label for="capture-name">Name</label>
  <input id="capture-name" name="displayName" type="text" />
  <label for="capture-company">Company</label>
  <input id="capture-company" name="companyName" type="text" />
  ${dynamicFieldsHtml}
  <div class="hp" aria-hidden="true">
    <label for="capture-hp">Website</label>
    <input id="capture-hp" name="_hp_website" type="text" tabindex="-1" autocomplete="off" />
  </div>
  ${hiddenInputs}
  ${turnstileHtml}
  <button type="submit">Submit</button>
</form>`;
        const [formMeta] = await db
          .select({ redirectUrl: captureForms.redirectUrl })
          .from(captureForms)
          .where(
            and(
              eq(captureForms.organizationId, organizationId),
              eq(captureForms.slug, slug),
              eq(captureForms.status, "active"),
            ),
          )
          .limit(1);
        const appConfig = await readCaptureAppConfig(db, organizationId);
        const validRedirect = validateCaptureRedirectUrl(
          formMeta?.redirectUrl,
          appConfig.allowedRedirectHosts,
        );
        const formActionOrigin = validRedirect
          ? new URL(validRedirect).origin
          : null;

        return htmlResponse(200, view.name, bodyHtml, {
          turnstile: Boolean(view.turnstileEnabled && view.turnstileSiteKey),
          formActionOrigin,
        });
      } catch (err) {
        if (err instanceof ActionError && err.code === "NOT_FOUND") {
          return wantsJson(request)
            ? jsonResponse(404, { error: "Form not found" })
            : htmlResponse(404, "Form not found", "<h1>Form not found</h1>");
        }
        return wantsJson(request)
          ? jsonResponse(503, { error: "Unable to load form" })
          : htmlResponse(503, "Unavailable", "<h1>Temporarily unavailable</h1>");
      }
    }

    if (request.method !== "POST") {
      return jsonResponse(405, { error: "Method not allowed" });
    }

    const bodyRead = await readBoundedBody(request);
    if (!bodyRead.ok) {
      return jsonResponse(bodyRead.status, { error: bodyRead.error });
    }

    const parsedBody = parseSubmittedRecord(request, bodyRead.raw);
    if (!parsedBody.ok) {
      return jsonResponse(parsedBody.status, { error: parsedBody.error });
    }

    const [form] = await db
      .select()
      .from(captureForms)
      .where(
        and(
          eq(captureForms.organizationId, organizationId),
          eq(captureForms.slug, slug),
          eq(captureForms.status, "active"),
        ),
      )
      .limit(1);

    if (!form) {
      return parsedBody.isJson
        ? jsonResponse(404, { error: "Form not found" })
        : htmlResponse(404, "Form not found", "<h1>Form not found</h1>");
    }

    const now = nowFn();
    const resolvedIp = resolveTrustedClientIp(request, options);
    const hasTrustedIp = resolvedIp !== "untrusted-direct";
    const ipHash = hasTrustedIp ? computeIpHash(resolvedIp, tokenSecret) : null;

    // Standalone rate-limit checks BEFORE Turnstile and ActionRuntime.execute
    // so failed Turnstile / validation errors still consume quota.
    // Skip per-IP buckets when no trusted proxy header is enabled so all
    // untrusted visitors do not collapse into one shared bucket and DoS the form.
    if (ipHash) {
      const ipLimit = await consumeRateLimit(db, {
        organizationId,
        scopeKey: `submit:ip:${ipHash}`,
        limit: 20,
        windowSeconds: 900,
        now,
      });
      if (!ipLimit.allowed) {
        return jsonResponse(
          429,
          { error: "Too many submissions; try again later" },
          { "Retry-After": String(ipLimit.retryAfterSeconds) },
        );
      }
      const formIpLimit = await consumeRateLimit(db, {
        organizationId,
        scopeKey: `submit:form:${form.id}:ip:${ipHash}`,
        limit: 5,
        windowSeconds: 900,
        now,
      });
      if (!formIpLimit.allowed) {
        return jsonResponse(
          429,
          { error: "Too many submissions for this form; try again later" },
          { "Retry-After": String(formIpLimit.retryAfterSeconds) },
        );
      }
    }
    const formBurstLimit = await consumeRateLimit(db, {
      organizationId,
      scopeKey: `submit:form:${form.id}`,
      limit: 200,
      windowSeconds: 3600,
      now,
    });
    if (!formBurstLimit.allowed) {
      return jsonResponse(
        429,
        { error: "Form submission limit exceeded; try again later" },
        { "Retry-After": String(formBurstLimit.retryAfterSeconds) },
      );
    }

    void pruneExpiredRateLimits(db, now);

    // Honeypot check: silent drop matching the form's opt-in status/shape
    // with zero DB write, zero email, and zero CRM sync.
    const honeypot = stringOrNull(parsedBody.data["_hp_website"]);
    if (honeypot !== null) {
      const hpStatusCode = form.doubleOptInRequired ? 202 : 200;
      const hpStatus = form.doubleOptInRequired
        ? "pending_confirmation"
        : "received";
      const hpMsg =
        form.successMessage ??
        (form.doubleOptInRequired
          ? "Please check your email to confirm your submission."
          : "Thank you for your submission.");
      return parsedBody.isJson
        ? jsonResponse(hpStatusCode, {
            ok: true,
            status: hpStatus,
            message: hpMsg,
          })
        : htmlResponse(
            hpStatusCode,
            "Submission received",
            `<h1>Thank you</h1><p>${escapeHtml(hpMsg)}</p>`,
          );
    }

    // Fail-closed DOI prerequisites check before accepting submission.
    const appConfig = await readCaptureAppConfig(db, organizationId);
    if (form.doubleOptInRequired) {
      const senderCandidate =
        form.confirmationFrom ?? appConfig.defaultConfirmationFrom ?? "";
      const hasValidSender = EmailAddress.safeParse(senderCandidate).success;
      const hasDispatchPort = Boolean(ports?.get(EmailDispatchPort));
      if (
        !tokenSecret?.trim() ||
        !isValidHttpUrl(publicBaseUrl) ||
        !hasDispatchPort ||
        !hasValidSender
      ) {
        return parsedBody.isJson
          ? jsonResponse(503, {
              error:
                "Double opt-in confirmation prerequisites are not configured",
            })
          : htmlResponse(
              503,
              "Unavailable",
              "<h1>Submission unavailable</h1><p>Email confirmation is not configured for this form.</p>",
            );
      }
    }

    // Optional Turnstile verification outside any DB transaction.
    if (form.turnstileEnabled) {
      let secretKey: string | undefined;
      try {
        const secrets = await readAppSecrets(db, organizationId, "capture");
        secretKey = secrets["turnstileSecretKey"]?.trim();
      } catch {
        secretKey = undefined;
      }
      if (!secretKey) {
        return parsedBody.isJson
          ? jsonResponse(503, { error: "Turnstile verification is not configured" })
          : htmlResponse(
              503,
              "Unavailable",
              "<h1>Verification unavailable</h1>",
            );
      }
      const turnstileToken =
        stringOrNull(parsedBody.data["cf-turnstile-response"]) ??
        stringOrNull(parsedBody.data["turnstileToken"]);
      if (!turnstileToken) {
        return parsedBody.isJson
          ? jsonResponse(403, { error: "Verification token is required" })
          : htmlResponse(
              403,
              "Verification required",
              "<h1>Verification required</h1>",
            );
      }
      const verified = await verifyTurnstileToken({
        secretKey,
        token: turnstileToken,
        remoteIp: resolvedIp,
        ...(options.turnstileFetcher
          ? { fetcher: options.turnstileFetcher }
          : {}),
      });
      if (!verified.ok) {
        return parsedBody.isJson
          ? jsonResponse(403, { error: "Verification failed" })
          : htmlResponse(
              403,
              "Verification failed",
              "<h1>Verification failed</h1>",
            );
      }
    }

    // Strictly extract allowed public submission fields; ignore any spoofed
    // organizationId, targetCrmListId, redirectUrl, status, etc.
    const requestUrl = new URL(request.url);
    const submitInputParsed = PublicSubmitCaptureInput.safeParse({
      slug,
      email: parsedBody.data["email"],
      displayName: stringOrNull(parsedBody.data["displayName"]),
      companyName: stringOrNull(parsedBody.data["companyName"]),
      companyDomain: stringOrNull(parsedBody.data["companyDomain"]),
      phone: stringOrNull(parsedBody.data["phone"]),
      title: stringOrNull(parsedBody.data["title"]),
      fields:
        parsedBody.data["fields"] &&
        typeof parsedBody.data["fields"] === "object" &&
        !Array.isArray(parsedBody.data["fields"])
          ? parsedBody.data["fields"]
          : undefined,
      utmSource:
        stringOrNull(parsedBody.data["utmSource"]) ??
        stringOrNull(requestUrl.searchParams.get("utm_source")),
      utmMedium:
        stringOrNull(parsedBody.data["utmMedium"]) ??
        stringOrNull(requestUrl.searchParams.get("utm_medium")),
      utmCampaign:
        stringOrNull(parsedBody.data["utmCampaign"]) ??
        stringOrNull(requestUrl.searchParams.get("utm_campaign")),
      utmTerm:
        stringOrNull(parsedBody.data["utmTerm"]) ??
        stringOrNull(requestUrl.searchParams.get("utm_term")),
      utmContent:
        stringOrNull(parsedBody.data["utmContent"]) ??
        stringOrNull(requestUrl.searchParams.get("utm_content")),
      referrer:
        stringOrNull(parsedBody.data["referrer"]) ??
        stringOrNull(request.headers.get("referer")),
      landingPath:
        stringOrNull(parsedBody.data["landingPath"]) ??
        stringOrNull(requestUrl.searchParams.get("landing_path")),
      ipHash,
      userAgent: stringOrNull(request.headers.get("user-agent")),
      idempotencyHash:
        stringOrNull(request.headers.get("idempotency-key")) ??
        stringOrNull(parsedBody.data["idempotencyHash"]),
    });

    if (!submitInputParsed.success) {
      return parsedBody.isJson
        ? jsonResponse(400, { error: "Invalid form submission" })
        : htmlResponse(
            400,
            "Invalid submission",
            "<h1>Invalid form submission</h1>",
          );
    }

    try {
      const result = PublicSubmitCaptureResult.parse(
        await runtime.execute(
          "capture.public.submit",
          submitInputParsed.data,
          {
            organizationId,
            actor: { kind: "service", id: CAPTURE_PUBLIC_FORM_SERVICE },
            permissions: ["capture:ingest"],
            allowedActions: ["capture.public.submit"],
          },
          submitInputParsed.data.idempotencyHash
            ? `capture.submit:${form.id}:${submitInputParsed.data.idempotencyHash}`
            : `capture.submit:${randomUUID()}`,
        ),
      );

      // Never expose internal "suppressed" status to public callers (anti-enumeration).
      const publicStatus =
        result.doubleOptInRequired ? "pending_confirmation" : "received";
      const responseStatus = result.doubleOptInRequired ? 202 : 200;

      if (!parsedBody.isJson && !result.doubleOptInRequired && result.redirectUrl) {
        return new Response(null, {
          status: 303,
          headers: {
            Location: result.redirectUrl,
            ...buildSecurityHeaders({
              formActionOrigin: new URL(result.redirectUrl).origin,
            }),
          },
        });
      }

      if (parsedBody.isJson) {
        return jsonResponse(responseStatus, {
          ok: true,
          submissionId: result.submissionId,
          status: publicStatus,
          doubleOptInRequired: result.doubleOptInRequired,
          redirectUrl: result.redirectUrl,
          successMessage:
            result.successMessage ??
            (result.doubleOptInRequired
              ? "Please check your email to confirm your submission."
              : "Thank you for your submission."),
        });
      }

      const msg =
        result.successMessage ??
        (result.doubleOptInRequired
          ? "Please check your email to confirm your submission."
          : "Thank you for your submission.");
      return htmlResponse(
        responseStatus,
        "Submission received",
        `<h1>Thank you</h1><p>${escapeHtml(msg)}</p>`,
      );
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.code === "NOT_FOUND") {
          return parsedBody.isJson
            ? jsonResponse(404, { error: "Form not found" })
            : htmlResponse(404, "Form not found", "<h1>Form not found</h1>");
        }
        if (err.code === "INVALID_INPUT") {
          return parsedBody.isJson
            ? jsonResponse(400, { error: err.message })
            : htmlResponse(
                400,
                "Invalid submission",
                `<h1>Invalid submission</h1><p>${escapeHtml(err.message)}</p>`,
              );
        }
      }
      return parsedBody.isJson
        ? jsonResponse(503, { error: "Unable to record submission" })
        : htmlResponse(
            503,
            "Unavailable",
            "<h1>Submission temporarily unavailable</h1>",
          );
    }
  }

  async function handleConfirm(
    request: Request,
    rawSlug: string,
  ): Promise<Response> {
    const slugParsed = CaptureFormSlug.safeParse(rawSlug);
    if (!slugParsed.success) {
      return htmlResponse(404, "Form not found", "<h1>Form not found</h1>");
    }
    const slug = slugParsed.data;

    if (request.method === "GET") {
      // Reject unexpected request bodies on GET /confirm
      const cl = request.headers.get("content-length");
      if (cl && Number(cl) > 0) {
        return htmlResponse(
          400,
          "Invalid request",
          "<h1>GET requests must not include a body</h1>",
        );
      }
      if (request.body) {
        const bodyCheck = await readBoundedBody(request);
        if (!bodyCheck.ok) {
          return htmlResponse(
            bodyCheck.status,
            "Invalid request",
            "<h1>Invalid request</h1>",
          );
        }
        if (bodyCheck.raw.length > 0) {
          return htmlResponse(
            400,
            "Invalid request",
            "<h1>GET requests must not include a body</h1>",
          );
        }
      }
    }

    if (!(await isAppEnabled(db, organizationId, "capture"))) {
      return wantsJson(request)
        ? jsonResponse(404, { error: "Form not found" })
        : htmlResponse(404, "Form not found", "<h1>Form not found</h1>");
    }

    const now = nowFn();
    const resolvedIp = resolveTrustedClientIp(request, options);
    if (resolvedIp !== "untrusted-direct") {
      const ipHash = computeIpHash(resolvedIp, tokenSecret);
      const confirmLimit = await consumeRateLimit(db, {
        organizationId,
        scopeKey: `confirm:ip:${ipHash}`,
        limit: 30,
        windowSeconds: 900,
        now,
      });
      if (!confirmLimit.allowed) {
        return jsonResponse(
          429,
          { error: "Too many confirmation attempts; try again later" },
          { "Retry-After": String(confirmLimit.retryAfterSeconds) },
        );
      }
    }

    if (request.method === "GET") {
      if (!tokenSecret) {
        return htmlResponse(
          503,
          "Unavailable",
          "<h1>Confirmation is not configured</h1>",
        );
      }
      const url = new URL(request.url);
      const rawToken = url.searchParams.get("token") ?? "";
      const tokenShape = CaptureTokenString.safeParse(rawToken);
      if (!tokenShape.success) {
        return htmlResponse(
          400,
          "Invalid confirmation link",
          "<h1>Invalid confirmation link</h1>",
        );
      }
      const verified = parseAndVerifyDoiToken({
        tokenSecret,
        organizationId,
        formSlug: slug,
        token: tokenShape.data,
      });
      if (!verified) {
        return htmlResponse(
          400,
          "Invalid confirmation link",
          "<h1>Invalid confirmation link</h1>",
        );
      }

      const [form] = await db
        .select()
        .from(captureForms)
        .where(
          and(
            eq(captureForms.organizationId, organizationId),
            eq(captureForms.slug, slug),
            eq(captureForms.status, "active"),
          ),
        )
        .limit(1);
      if (!form) {
        return htmlResponse(404, "Form not found", "<h1>Form not found</h1>");
      }

      const [tokenRow] = await db
        .select({
          status: captureVerificationTokens.status,
          expiresAt: captureVerificationTokens.expiresAt,
        })
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, organizationId),
            eq(captureVerificationTokens.formId, form.id),
            eq(captureVerificationTokens.tokenHash, verified.tokenHash),
          ),
        )
        .limit(1);

      if (!tokenRow) {
        return htmlResponse(
          404,
          "Confirmation not found",
          "<h1>Confirmation link not found</h1>",
        );
      }

      if (tokenRow.status === "consumed") {
        return htmlResponse(
          200,
          "Already confirmed",
          `<h1>Already confirmed</h1><p>${escapeHtml(form.successMessage ?? "Your submission has already been confirmed.")}</p>`,
        );
      }

      if (tokenRow.status !== "pending" || tokenRow.expiresAt <= now) {
        return htmlResponse(
          400,
          "Link expired",
          "<h1>Confirmation link expired or invalid</h1>",
        );
      }

      const appConfig = await readCaptureAppConfig(db, organizationId);
      const validRedirect = validateCaptureRedirectUrl(
        form.redirectUrl,
        appConfig.allowedRedirectHosts,
      );
      const formActionOrigin = validRedirect
        ? new URL(validRedirect).origin
        : null;

      // Strictly non-mutating GET page with hidden token + POST submit button.
      return htmlResponse(
        200,
        `Confirm ${form.name}`,
        `<h1>Confirm your submission</h1>
<p>Confirm your submission to <strong>${escapeHtml(form.name)}</strong>.</p>
<form method="POST" action="/p/f/${escapeHtml(encodeURIComponent(form.slug))}/confirm">
  <input type="hidden" name="token" value="${escapeHtml(tokenShape.data)}" />
  <button type="submit">Confirm submission</button>
</form>`,
        { formActionOrigin },
      );
    }

    if (request.method !== "POST") {
      return jsonResponse(405, { error: "Method not allowed" });
    }

    const bodyRead = await readBoundedBody(request);
    if (!bodyRead.ok) {
      return jsonResponse(bodyRead.status, { error: bodyRead.error });
    }

    const parsedBody = parseSubmittedRecord(request, bodyRead.raw);
    if (!parsedBody.ok) {
      return jsonResponse(parsedBody.status, { error: parsedBody.error });
    }

    const rawToken = stringOrNull(parsedBody.data["token"]) ?? "";
    const tokenShape = CaptureTokenString.safeParse(rawToken);
    if (!tokenShape.success) {
      return parsedBody.isJson
        ? jsonResponse(400, { error: "Invalid confirmation token" })
        : htmlResponse(
            400,
            "Invalid confirmation token",
            "<h1>Invalid confirmation token</h1>",
          );
    }

    try {
      const result = PublicConfirmCaptureResult.parse(
        await runtime.execute(
          "capture.public.confirm",
          { slug, token: tokenShape.data },
          {
            organizationId,
            actor: { kind: "service", id: CAPTURE_PUBLIC_CONFIRM_SERVICE },
            permissions: ["capture:confirm"],
            allowedActions: ["capture.public.confirm"],
          },
          `capture.confirm:${randomUUID()}`,
        ),
      );

      if (parsedBody.isJson) {
        return jsonResponse(200, { ok: true, ...result });
      }

      if (result.redirectUrl) {
        return new Response(null, {
          status: 303,
          headers: {
            Location: result.redirectUrl,
            ...buildSecurityHeaders({
              formActionOrigin: new URL(result.redirectUrl).origin,
            }),
          },
        });
      }

      return htmlResponse(
        200,
        "Confirmed",
        `<h1>Submission confirmed</h1><p>${escapeHtml(result.successMessage ?? "Thank you! Your submission is confirmed.")}</p>`,
      );
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.code === "NOT_FOUND") {
          return parsedBody.isJson
            ? jsonResponse(404, { error: "Confirmation link not found" })
            : htmlResponse(
                404,
                "Not found",
                "<h1>Confirmation link not found</h1>",
              );
        }
        if (err.code === "INVALID_INPUT") {
          return parsedBody.isJson
            ? jsonResponse(400, { error: err.message })
            : htmlResponse(
                400,
                "Invalid confirmation",
                `<h1>Invalid confirmation</h1><p>${escapeHtml(err.message)}</p>`,
              );
        }
      }
      return parsedBody.isJson
        ? jsonResponse(503, { error: "Unable to confirm submission" })
        : htmlResponse(
            503,
            "Unavailable",
            "<h1>Confirmation temporarily unavailable</h1>",
          );
    }
  }

  return {
    handleForm,
    handleConfirm,
  };
}
