export const MAX_UTM_PARAM_LENGTH = 120;
export const MAX_BUILT_URL_LENGTH = 2048;

export class UtmValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UtmValidationError";
  }
}

export function normalizeUtmParam(
  raw: string,
  options: { required: true; fieldName: string },
): string;
export function normalizeUtmParam(
  raw: string | null | undefined,
  options: { required: false; fieldName: string },
): string | null;
export function normalizeUtmParam(
  raw: string | null | undefined,
  options: { required: boolean; fieldName: string },
): string | null {
  if (raw === null || raw === undefined) {
    if (options.required) {
      throw new UtmValidationError(`${options.fieldName} is required`);
    }
    return null;
  }

  const stripped = raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/\s+/g, "-");

  if (!stripped) {
    if (options.required) {
      throw new UtmValidationError(
        `${options.fieldName} must not be empty after stripping whitespace and control characters`,
      );
    }
    return null;
  }

  if (stripped.length > MAX_UTM_PARAM_LENGTH) {
    throw new UtmValidationError(
      `${options.fieldName} must be at most ${MAX_UTM_PARAM_LENGTH} characters`,
    );
  }

  return stripped;
}

export interface AssembleUtmUrlInput {
  baseUrl: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm?: string | null | undefined;
  utmContent?: string | null | undefined;
}

export interface BuiltUtmUrlResult {
  builtUrl: string;
  baseUrl: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm: string | null;
  utmContent: string | null;
}

export function assembleUtmUrl(input: AssembleUtmUrlInput): BuiltUtmUrlResult {
  let parsed: URL;
  try {
    parsed = new URL(input.baseUrl.trim());
  } catch {
    throw new UtmValidationError("Base URL is invalid");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new UtmValidationError(`Unsupported URL protocol: ${parsed.protocol}`);
  }

  const utmSource = normalizeUtmParam(input.utmSource, {
    required: true,
    fieldName: "utmSource",
  });
  const utmMedium = normalizeUtmParam(input.utmMedium, {
    required: true,
    fieldName: "utmMedium",
  });
  const utmCampaign = normalizeUtmParam(input.utmCampaign, {
    required: true,
    fieldName: "utmCampaign",
  });
  const utmTerm = normalizeUtmParam(input.utmTerm, {
    required: false,
    fieldName: "utmTerm",
  });
  const utmContent = normalizeUtmParam(input.utmContent, {
    required: false,
    fieldName: "utmContent",
  });

  const keysToDelete = new Set<string>();
  for (const key of parsed.searchParams.keys()) {
    if (key.toLowerCase().startsWith("utm_")) {
      keysToDelete.add(key);
    }
  }
  for (const key of keysToDelete) {
    parsed.searchParams.delete(key);
  }

  parsed.searchParams.set("utm_source", utmSource);
  parsed.searchParams.set("utm_medium", utmMedium);
  parsed.searchParams.set("utm_campaign", utmCampaign);
  if (utmTerm !== null) {
    parsed.searchParams.set("utm_term", utmTerm);
  }
  if (utmContent !== null) {
    parsed.searchParams.set("utm_content", utmContent);
  }

  const builtUrl = parsed.toString();
  if (builtUrl.length > MAX_BUILT_URL_LENGTH) {
    throw new UtmValidationError(
      `Built UTM URL exceeds ${MAX_BUILT_URL_LENGTH} characters`,
    );
  }

  return {
    builtUrl,
    baseUrl: input.baseUrl.trim(),
    utmSource,
    utmMedium,
    utmCampaign,
    utmTerm,
    utmContent,
  };
}
