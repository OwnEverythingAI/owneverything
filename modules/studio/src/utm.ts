import { CaptureFormSlug } from "@owneverything/contracts";
import { ActionError, validateOutboundUrlSyntax } from "@owneverything/core";
import {
  assembleUtmUrl,
  normalizeUtmParam,
  UtmValidationError,
  type AssembleUtmUrlInput,
  type BuiltUtmUrlResult,
} from "./utm-shared.ts";

export {
  MAX_BUILT_URL_LENGTH,
  MAX_UTM_PARAM_LENGTH,
  type AssembleUtmUrlInput,
  type BuiltUtmUrlResult,
} from "./utm-shared.ts";

function toInvalidInput(err: unknown): ActionError {
  if (err instanceof ActionError) return err;
  return new ActionError(
    "INVALID_INPUT",
    err instanceof Error ? err.message : "Invalid UTM input",
  );
}

export function normalizeRequiredUtmParam(
  raw: string,
  fieldName: string,
): string {
  try {
    return normalizeUtmParam(raw, { required: true, fieldName });
  } catch (err) {
    throw toInvalidInput(err);
  }
}

export function normalizeOptionalUtmParam(
  raw: string | null | undefined,
  fieldName: string,
): string | null {
  try {
    return normalizeUtmParam(raw, { required: false, fieldName });
  } catch (err) {
    throw toInvalidInput(err);
  }
}

export function parseAllowedLandingHosts(
  raw: string | null | undefined,
): string[] | null {
  if (!raw || !raw.trim()) return null;
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/^\.+|\.+$/g, ""))
    .filter(
      (entry) =>
        entry.length > 0 &&
        !entry.includes("/") &&
        !entry.includes("*") &&
        !/\s/.test(entry),
    );
}

export function isLandingHostAllowlisted(
  hostname: string,
  allowedHosts: readonly string[],
): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized || allowedHosts.length === 0) return false;
  return allowedHosts.some(
    (allowed) =>
      normalized === allowed || normalized.endsWith(`.${allowed}`),
  );
}

export function validateLandingUrl(
  rawUrl: string,
  allowedLandingHosts?: string | null | undefined,
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ActionError("INVALID_INPUT", "Landing URL is required");
  }

  let parsed: URL;
  try {
    ({ url: parsed } = validateOutboundUrlSyntax(trimmed, {
      allowHttp: false,
      allowLoopbackHttp: false,
      allowPrivateNetwork: false,
    }));
  } catch (err) {
    throw new ActionError(
      "INVALID_INPUT",
      err instanceof Error ? err.message : "Invalid landing URL",
    );
  }

  if (parsed.protocol !== "https:") {
    throw new ActionError("INVALID_INPUT", "Landing URL must use HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new ActionError(
      "INVALID_INPUT",
      "Landing URL must not contain embedded credentials",
    );
  }

  const allowedHosts = parseAllowedLandingHosts(allowedLandingHosts);
  if (
    allowedHosts !== null &&
    !isLandingHostAllowlisted(parsed.hostname, allowedHosts)
  ) {
    throw new ActionError(
      "INVALID_INPUT",
      "Landing URL host is not permitted by allowedLandingHosts",
    );
  }

  return parsed.toString();
}

export function buildCaptureFormBaseUrl(
  slug: string,
  publicBaseUrl: string | undefined,
): string {
  const parsedSlug = CaptureFormSlug.safeParse(slug);
  if (!parsedSlug.success) {
    throw new ActionError("INVALID_INPUT", "Invalid capture form slug");
  }

  const trimmedBase = publicBaseUrl?.trim();
  if (!trimmedBase) {
    throw new ActionError(
      "INVALID_INPUT",
      "OWNEVERYTHING_PUBLIC_URL must be configured to build capture form UTM links",
    );
  }

  let parsedBase: URL;
  try {
    parsedBase = new URL(trimmedBase);
  } catch {
    throw new ActionError("INVALID_INPUT", "Configured publicBaseUrl is invalid");
  }
  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    throw new ActionError(
      "INVALID_INPUT",
      "Configured publicBaseUrl must use http: or https:",
    );
  }
  if (parsedBase.username || parsedBase.password) {
    throw new ActionError(
      "INVALID_INPUT",
      "Configured publicBaseUrl must not contain credentials",
    );
  }

  const normalizedPath = parsedBase.pathname.replace(/\/+$/, "");
  return `${parsedBase.origin}${normalizedPath}/p/f/${encodeURIComponent(parsedSlug.data)}`;
}

export function buildUtmUrl(input: AssembleUtmUrlInput): BuiltUtmUrlResult {
  try {
    return assembleUtmUrl(input);
  } catch (err) {
    if (err instanceof UtmValidationError) {
      throw new ActionError("INVALID_INPUT", err.message);
    }
    throw toInvalidInput(err);
  }
}

export function buildCaptureFormUtmUrl(input: {
  slug: string;
  publicBaseUrl: string | undefined;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm?: string | null | undefined;
  utmContent?: string | null | undefined;
}): BuiltUtmUrlResult {
  const baseUrl = buildCaptureFormBaseUrl(input.slug, input.publicBaseUrl);
  return buildUtmUrl({
    baseUrl,
    utmSource: input.utmSource,
    utmMedium: input.utmMedium,
    utmCampaign: input.utmCampaign,
    utmTerm: input.utmTerm,
    utmContent: input.utmContent,
  });
}

export function buildLandingUtmUrl(input: {
  landingUrl: string;
  allowedLandingHosts?: string | null | undefined;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm?: string | null | undefined;
  utmContent?: string | null | undefined;
}): BuiltUtmUrlResult {
  const baseUrl = validateLandingUrl(
    input.landingUrl,
    input.allowedLandingHosts,
  );
  return buildUtmUrl({
    baseUrl,
    utmSource: input.utmSource,
    utmMedium: input.utmMedium,
    utmCampaign: input.utmCampaign,
    utmTerm: input.utmTerm,
    utmContent: input.utmContent,
  });
}
