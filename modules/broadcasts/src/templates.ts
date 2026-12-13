import {
  isValidSuppressionEmail,
  signUnsubscribeToken,
} from "@owneverything/core";

const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const TEMPLATE_VAR_PATTERN = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

const TWO_LABEL_PUBLIC_SUFFIXES = new Set([
  "ac.uk",
  "co.jp",
  "co.kr",
  "co.nz",
  "co.il",
  "co.in",
  "co.za",
  "co.uk",
  "com.ar",
  "com.au",
  "com.br",
  "com.cn",
  "com.hk",
  "com.mx",
  "com.pl",
  "com.sg",
  "com.tr",
  "com.tw",
  "edu.au",
  "gov.uk",
  "ne.jp",
  "net.au",
  "net.uk",
  "or.jp",
  "org.au",
  "org.uk",
]);

/** Normalizes a DNS domain name by trimming, lowercasing, and stripping trailing dots. */
export function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

/** Validates syntactic DNS domain well-formedness (no IP literals, no single-label hosts). */
export function isValidDomainName(raw: string): boolean {
  const domain = normalizeDomain(raw);
  if (domain.length < 3 || domain.length > 253) return false;
  if (domain === "localhost" || IPV4_LITERAL_PATTERN.test(domain)) return false;
  if (domain.includes(":") || domain.includes("..")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1];
  if (!tld || /^\d+$/.test(tld)) return false;
  return labels.every((label) => DOMAIN_LABEL_PATTERN.test(label));
}

/**
 * Returns `true` when `raw` is a root/apex domain (e.g. `example.com` or
 * `example.co.uk`) rather than a dedicated subdomain (`updates.example.com`).
 */
export function isRootApexDomain(raw: string): boolean {
  const domain = normalizeDomain(raw);
  if (!isValidDomainName(domain)) return false;
  const labels = domain.split(".");
  if (labels.length <= 2) return true;
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (TWO_LABEL_PUBLIC_SUFFIXES.has(lastTwo)) {
    return labels.length <= 3;
  }
  return false;
}

/** Extracts and normalizes the domain part of a valid email address. */
export function extractEmailDomain(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  if (!isValidSuppressionEmail(trimmed)) return null;
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex <= 0) return null;
  const domain = normalizeDomain(trimmed.slice(atIndex + 1));
  return isValidDomainName(domain) ? domain : null;
}

export type SubdomainValidationResult =
  | { readonly ok: true; readonly domainNormalized: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Validates that a domain or `fromAddress` email belongs to a valid non-apex
 * subdomain suitable for `broadcast_bulk` marketing delivery.
 */
export function validateBroadcastSubdomain(
  domainOrEmail: string,
): SubdomainValidationResult {
  const candidate = domainOrEmail.includes("@")
    ? extractEmailDomain(domainOrEmail)
    : normalizeDomain(domainOrEmail);

  if (!candidate || !isValidDomainName(candidate)) {
    return {
      ok: false,
      reason: "Sender must use a valid domain name",
    };
  }
  if (isRootApexDomain(candidate)) {
    return {
      ok: false,
      reason:
        "Broadcast senders require a dedicated subdomain (for example updates.example.com); root/apex domains are rejected",
    };
  }
  return { ok: true, domainNormalized: candidate };
}

/** Escapes HTML special characters for safe variable interpolation in HTML bodies. */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Strips CR, LF, and C0/DEL control characters from email subject / preview lines
 * to prevent header injection, collapsing whitespace and bounding length.
 */
export function sanitizeSubjectLine(
  subject: string,
  maxLength = 998,
): string {
  const cleaned = subject
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();
  if (!cleaned) {
    throw new Error("Subject line cannot be empty after sanitization");
  }
  return cleaned;
}

function lookupVariable(
  variables: Readonly<Record<string, string | null | undefined>>,
  key: string,
): string {
  if (!Object.hasOwn(variables, key)) return "";
  const val = variables[key];
  return typeof val === "string" ? val : "";
}

/** Renders a plain-text email template using `{{variable}}` placeholders. */
export function renderTemplateText(
  template: string,
  variables: Readonly<Record<string, string | null | undefined>> = {},
): string {
  return template.replace(TEMPLATE_VAR_PATTERN, (_, key: string) =>
    lookupVariable(variables, key),
  );
}

/**
 * Renders an HTML email template, HTML-escaping every substituted variable
 * value so untrusted contact/CRM attributes cannot inject markup.
 */
export function renderTemplateHtml(
  template: string,
  variables: Readonly<Record<string, string | null | undefined>> = {},
): string {
  return template.replace(TEMPLATE_VAR_PATTERN, (_, key: string) =>
    escapeHtml(lookupVariable(variables, key)),
  );
}

/**
 * Converts Markdown-like paragraphs into HTML with HTML-escaped static text and
 * HTML-escaped variable interpolation.
 */
export function renderMarkdownParagraphsHtml(
  markdown: string,
  variables: Readonly<Record<string, string | null | undefined>> = {},
): string {
  const substituted = renderTemplateText(markdown, variables);
  return substituted
    .trim()
    .split(/\n{2,}/)
    .map(
      (block) => `<p>${escapeHtml(block).replace(/\r?\n/g, "<br />")}</p>`,
    )
    .join("");
}

/** Renders an email subject with `{{variable}}` substitution and strict CRLF sanitization. */
export function renderSubjectLine(
  subjectTemplate: string,
  variables: Readonly<Record<string, string | null | undefined>> = {},
  maxLength = 998,
): string {
  const rendered = renderTemplateText(subjectTemplate, variables);
  return sanitizeSubjectLine(rendered, maxLength);
}

export interface RenderCampaignEmailInput {
  readonly subject: string;
  readonly previewText?: string | null | undefined;
  readonly bodyMarkdown?: string | null | undefined;
  readonly bodyText?: string | null | undefined;
  readonly bodyHtml?: string | null | undefined;
  readonly variables?: Readonly<Record<string, string | null | undefined>>;
  readonly unsubscribeUrl?: string | undefined;
}

export interface RenderedCampaignEmail {
  readonly subject: string;
  readonly previewText: string | null;
  readonly text: string;
  readonly html: string | undefined;
}

export function renderCampaignEmailForRecipient(
  input: RenderCampaignEmailInput,
): RenderedCampaignEmail {
  const vars = input.variables ?? {};
  const subject = renderSubjectLine(input.subject, vars);
  const rawPreview =
    input.previewText !== undefined && input.previewText !== null
      ? renderTemplateText(input.previewText, vars)
          .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 300)
      : null;

  const baseTextSource = (input.bodyText ?? input.bodyMarkdown ?? "").trim();
  const renderedTextBody = renderTemplateText(baseTextSource, vars);
  let text = renderedTextBody;
  if (input.unsubscribeUrl) {
    const footer = `\n\n---\nUnsubscribe: ${input.unsubscribeUrl}`;
    const maxBodyLen = Math.max(1, 20_000 - footer.length);
    text = `${renderedTextBody.slice(0, maxBodyLen)}${footer}`;
  }

  let html: string | undefined;
  if (
    input.bodyHtml !== undefined &&
    input.bodyHtml !== null &&
    input.bodyHtml.length > 0
  ) {
    const renderedHtml = renderTemplateHtml(input.bodyHtml, vars);
    if (input.unsubscribeUrl) {
      const footer = `<hr /><p style="font-size:12px;color:#6b7280;">Don't want to receive these emails? <a href="${escapeHtml(input.unsubscribeUrl)}">Unsubscribe</a>.</p>`;
      const maxBodyLen = Math.max(0, 100_000 - footer.length - 16);
      html = `${renderedHtml.slice(0, maxBodyLen)}${footer}`;
    } else {
      html = renderedHtml;
    }
  } else if (
    input.bodyMarkdown !== undefined &&
    input.bodyMarkdown !== null &&
    input.bodyMarkdown.trim().length > 0
  ) {
    const paragraphs = renderMarkdownParagraphsHtml(input.bodyMarkdown, vars);
    if (input.unsubscribeUrl) {
      const footer = `<hr /><p style="font-size:12px;color:#6b7280;">Don't want to receive these emails? <a href="${escapeHtml(input.unsubscribeUrl)}">Unsubscribe</a>.</p>`;
      const maxBodyLen = Math.max(0, 100_000 - footer.length - 32);
      html = `<div>${paragraphs.slice(0, maxBodyLen)}${footer}</div>`;
    } else {
      html = `<div>${paragraphs}</div>`;
    }
  }

  return {
    subject,
    previewText: rawPreview || null,
    text,
    html,
  };
}

/**
 * Validates and normalizes `publicBaseUrl`, stripping trailing slashes and
 * rejecting non-HTTPS URLs (RFC 8058 `List-Unsubscribe` requires `<https://...>`).
 */
export function normalizePublicBaseUrl(
  raw: string,
  options: { readonly allowHttpInDev?: boolean } = {},
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Public base URL is required for RFC 8058 unsubscribe headers");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Public base URL is not a valid URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      "Public base URL must not contain credentials, query parameters, or fragments",
    );
  }
  const isLocalDevHost =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  const isProduction = process.env["NODE_ENV"] === "production";
  if (parsed.protocol !== "https:") {
    const allowHttp =
      options.allowHttpInDev === true &&
      !isProduction &&
      parsed.protocol === "http:" &&
      isLocalDevHost;
    if (!allowHttp) {
      throw new Error(
        "Public base URL must use https:// for RFC 8058 List-Unsubscribe headers",
      );
    }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export interface BuildRfc8058HeadersInput {
  readonly organizationId: string;
  readonly recipientEmail: string;
  readonly campaignId?: string | undefined;
  readonly publicBaseUrl: string;
  readonly unsubscribeSecret?: string | undefined;
  readonly issuedAtSeconds?: number | undefined;
  readonly allowHttpInDev?: boolean | undefined;
}

export interface Rfc8058UnsubscribeHeaders {
  readonly "List-Unsubscribe": string;
  readonly "List-Unsubscribe-Post": "List-Unsubscribe=One-Click";
}

/**
 * Builds per-recipient RFC 8058 one-click unsubscribe headers using
 * `signUnsubscribeToken` (`OWNEVERYTHING_UNSUBSCRIBE_SECRET`).
 */
export function buildRfc8058UnsubscribeHeaders(
  input: BuildRfc8058HeadersInput,
): Rfc8058UnsubscribeHeaders {
  const baseUrl = normalizePublicBaseUrl(
    input.publicBaseUrl,
    input.allowHttpInDev !== undefined
      ? { allowHttpInDev: input.allowHttpInDev }
      : undefined,
  );
  const token = signUnsubscribeToken(
    {
      organizationId: input.organizationId,
      subject: input.recipientEmail,
      kind: "address",
      scope: "marketing_all",
      ...(input.campaignId ? { campaignId: input.campaignId } : {}),
      ...(input.issuedAtSeconds !== undefined
        ? { issuedAtSeconds: input.issuedAtSeconds }
        : {}),
    },
    input.unsubscribeSecret,
  );
  return {
    "List-Unsubscribe": `<${baseUrl}/p/u/${encodeURIComponent(token)}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}
