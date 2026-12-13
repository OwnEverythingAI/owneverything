import {
  CompanyDomain,
  CompanySizeBand,
  PostalAddress,
  type CrmEnrichmentAdapter,
  type CrmEnrichmentAdapterKind,
  type CrmEnrichmentOutput,
} from "@owneverything/contracts";
import {
  safeOutboundFetch,
  scrubSecrets,
  validateOutboundUrlSyntax,
  type OutboundUrlOptions,
} from "@owneverything/core";
import { parseRfc4180Csv } from "./csv.ts";
import { domainKey } from "./records.ts";

export const MAX_HTML_BYTES = 131_072; // 128 KiB
export const MAX_PLACES_BYTES = 262_144; // 256 KiB
export const DOMAIN_FETCH_TIMEOUT_MS = 4000;
export const PLACES_FETCH_TIMEOUT_MS = 5000;

export const GOOGLE_PLACES_SEARCH_TEXT_URL =
  "https://places.googleapis.com/v1/places:searchText";
export const GOOGLE_PLACES_FIELD_MASK =
  "places.id,places.displayName,places.formattedAddress,places.addressComponents,places.postalAddress,places.nationalPhoneNumber,places.internationalPhoneNumber,places.websiteUri,places.primaryTypeDisplayName";

const FORMULA_PREFIX_RE = /^[\s]*[=+\-@\t\r\n]/;
const SAFE_INTL_PHONE_RE =
  /^\+\d[\d\s().-]*(?:\s*(?:x|ext\.?)\s*\d{1,6})?$/i;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export function validateHttpOrHttpsUrl(
  rawUrl: string | undefined,
  baseUrl?: string,
): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return undefined;
    }
    return resolved.toString();
  } catch {
    return undefined;
  }
}

export function validatePublicWebsiteUrl(
  rawUrl: string | undefined,
  baseUrl?: string,
): string | undefined {
  const safe = validateHttpOrHttpsUrl(rawUrl, baseUrl);
  if (!safe) return undefined;
  try {
    validateOutboundUrlSyntax(safe, {
      allowHttp: true,
      allowPrivateNetwork: false,
      allowLoopbackHttp: false,
    });
    return safe;
  } catch {
    return undefined;
  }
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function extractAttr(tag: string, attr: string): string | undefined {
  const re = new RegExp(
    `\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` +
      "`" +
      `]+))`,
    "i",
  );
  const m = re.exec(tag);
  return m?.[1] ?? m?.[2] ?? m?.[3];
}

export function parseDomainMetadataHtml(
  html: string,
  _domain: string,
  baseUrl: string,
): Omit<CrmEnrichmentOutput, "provider" | "domain" | "websiteUrl"> {
  let siteName: string | undefined;
  let description: string | undefined;
  let faviconUrl: string | undefined;

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const pageTitle = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1])
    : undefined;

  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    const prop = extractAttr(tag, "property")?.toLowerCase();
    const name = extractAttr(tag, "name")?.toLowerCase();
    const content = extractAttr(tag, "content");
    if (!content) continue;
    const decoded = decodeHtmlEntities(content);
    if (!decoded) continue;

    if (prop === "og:site_name" && !siteName) {
      siteName = decoded.slice(0, 200);
    } else if (
      (name === "description" || prop === "og:description") &&
      !description
    ) {
      description = decoded.slice(0, 2000);
    }
  }

  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const rel = extractAttr(tag, "rel")?.toLowerCase() ?? "";
    const tokens = rel.split(/\s+/).filter(Boolean);
    if (
      tokens.includes("icon") ||
      tokens.includes("apple-touch-icon") ||
      rel === "shortcut icon"
    ) {
      const href = extractAttr(tag, "href");
      const safe = validateHttpOrHttpsUrl(href, baseUrl);
      if (safe) {
        faviconUrl = safe;
        break;
      }
    }
  }

  const resolvedName =
    siteName ?? (pageTitle ? pageTitle.slice(0, 200) : undefined);

  return {
    ...(resolvedName ? { name: resolvedName } : {}),
    ...(description ? { description } : {}),
    ...(faviconUrl ? { faviconUrl } : {}),
    ...(siteName ? {} : { customAttributes: {} }),
  };
}

export async function readBoundedText(
  res: Response,
  maxBytes = MAX_HTML_BYTES,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export interface DomainHtmlAdapterOptions {
  readonly fetchFn?: FetchLike | undefined;
  readonly resolveDns?: OutboundUrlOptions["resolveDns"] | undefined;
}

export function createBuiltinCrmEnrichmentAdapter(
  options: DomainHtmlAdapterOptions = {},
): CrmEnrichmentAdapter {
  return {
    id: "builtin-domain-metadata",
    async enrich(input) {
      const normalized = domainKey(input.domain);
      const candidateUrl = `https://${normalized}`;
      validateOutboundUrlSyntax(candidateUrl, {
        allowHttp: false,
        allowPrivateNetwork: false,
        allowLoopbackHttp: false,
      });
      const parsedDomain = CompanyDomain.safeParse(normalized);
      if (!parsedDomain.success) {
        throw new Error("Invalid domain for enrichment");
      }
      const websiteUrl = `https://${parsedDomain.data}`;

      const init: RequestInit = {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "text/html,application/xhtml+xml",
          "user-agent": "OwnEverything-CRM-Enrichment/1.0",
        },
        signal: AbortSignal.timeout(DOMAIN_FETCH_TIMEOUT_MS),
      };

      const res =
        options.fetchFn && !options.resolveDns
          ? await options.fetchFn(websiteUrl, init)
          : await safeOutboundFetch(websiteUrl, init, {
              allowHttp: false,
              allowPrivateNetwork: false,
              allowLoopbackHttp: false,
              ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
              ...(options.fetchFn
                ? { fetcher: options.fetchFn as typeof fetch }
                : {}),
            });

      if (!res.ok) {
        throw new Error(`Enrichment fetch returned HTTP ${res.status}`);
      }
      const html = await readBoundedText(res, MAX_HTML_BYTES);
      const parsed = parseDomainMetadataHtml(
        html,
        parsedDomain.data,
        websiteUrl,
      );
      const safeWebsite = validateHttpOrHttpsUrl(websiteUrl) ?? websiteUrl;
      return {
        provider: "builtin-domain-metadata",
        domain: parsedDomain.data,
        websiteUrl: safeWebsite,
        ...(parsed.faviconUrl ? { faviconUrl: parsed.faviconUrl } : {}),
        ...(parsed.name ? { name: parsed.name } : {}),
        ...(parsed.description ? { description: parsed.description } : {}),
      };
    },
  };
}

export function stripCsvFormulaPrefix(raw: string): string {
  let value = raw.replace(/^[\t\r\n]+/, "");
  while (FORMULA_PREFIX_RE.test(value)) {
    value = value.replace(/^[\s]*[=+\-@\t\r\n]+/, "");
  }
  return value.trim();
}

function sanitizeCsvPhone(raw: string): string {
  const withoutCtl = raw.replace(/^[\t\r\n]+/, "").trim();
  if (SAFE_INTL_PHONE_RE.test(withoutCtl)) {
    return withoutCtl;
  }
  return stripCsvFormulaPrefix(raw);
}

function normalizeCsvRowKeys(
  rawRow: Readonly<Record<string, string>>,
): Map<string, string> {
  const merged: Record<string, string> = { ...rawRow };
  if (typeof rawRow["csv"] === "string" && rawRow["csv"].includes("\n")) {
    try {
      const table = parseRfc4180Csv(rawRow["csv"]);
      if (table.length >= 2) {
        const headers = table[0]!;
        const row = table[1]!;
        for (let i = 0; i < headers.length; i++) {
          const header = headers[i]?.trim();
          const cell = row[i];
          if (header && cell !== undefined && merged[header] === undefined) {
            merged[header] = cell;
          }
        }
      }
    } catch {
      // Ignore malformed inline CSV blob and fall back to explicit row keys.
    }
  }

  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(merged)) {
    if (typeof v !== "string") continue;
    const normKey = k.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (!normKey || out.has(normKey)) continue;
    out.set(normKey, v);
  }
  return out;
}

function pickCsvField(
  row: ReadonlyMap<string, string>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const raw = row.get(key);
    if (raw !== undefined) {
      const cleaned = stripCsvFormulaPrefix(raw);
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

function mapEmployeesToSizeBand(
  raw: string | undefined,
): CompanySizeBand | undefined {
  if (!raw) return undefined;
  const direct = CompanySizeBand.safeParse(raw);
  if (direct.success) return direct.data;
  const digits = raw.replace(/,/g, "").trim();
  if (!/^\d+$/.test(digits)) return undefined;
  const count = Number(digits);
  if (!Number.isFinite(count) || count <= 0) return undefined;
  if (count <= 10) return "1-10";
  if (count <= 50) return "11-50";
  if (count <= 200) return "51-200";
  if (count <= 1000) return "201-1000";
  if (count <= 5000) return "1001-5000";
  return "5001+";
}

function parseCsvAddress(row: ReadonlyMap<string, string>) {
  const rawAddress = row.get("address");
  if (rawAddress) {
    const trimmed = rawAddress.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsedJson = JSON.parse(trimmed) as Record<string, unknown>;
        const sanitized: Record<string, string> = {};
        for (const field of [
          "line1",
          "line2",
          "city",
          "region",
          "postalCode",
          "country",
        ] as const) {
          const val = parsedJson[field];
          if (typeof val === "string") {
            sanitized[field] = stripCsvFormulaPrefix(val);
          }
        }
        const validated = PostalAddress.safeParse(sanitized);
        if (validated.success && hasNonEmptyAddress(validated.data)) {
          return validated.data;
        }
      } catch {
        // Fall through to string/component mapping.
      }
    }
  }

  const line1 =
    pickCsvField(row, ["line1", "address1", "street", "streetaddress"]) ??
    (rawAddress && !rawAddress.trim().startsWith("{")
      ? stripCsvFormulaPrefix(rawAddress)
      : undefined);
  const line2 = pickCsvField(row, ["line2", "address2", "suite"]);
  const city = pickCsvField(row, ["city", "locality", "town"]);
  const region = pickCsvField(row, ["region", "state", "province"]);
  const postalCode = pickCsvField(row, ["postalcode", "zip", "zipcode"]);
  const country = pickCsvField(row, ["country", "countrycode", "regioncode"]);

  if (!line1 && !line2 && !city && !region && !postalCode && !country) {
    return undefined;
  }

  const candidate = {
    line1: (line1 ?? "").slice(0, 200),
    line2: (line2 ?? "").slice(0, 200),
    city: (city ?? "").slice(0, 120),
    region: (region ?? "").slice(0, 120),
    postalCode: (postalCode ?? "").slice(0, 20),
    country: (country ?? "").slice(0, 80),
  };
  const parsed = PostalAddress.safeParse(candidate);
  return parsed.success && hasNonEmptyAddress(parsed.data)
    ? parsed.data
    : undefined;
}

function hasNonEmptyAddress(
  addr: Record<string, string> | null | undefined,
): boolean {
  if (!addr) return false;
  return Object.values(addr).some(
    (v) => typeof v === "string" && v.trim().length > 0,
  );
}

export function createCsvCrmEnrichmentAdapter(): CrmEnrichmentAdapter {
  return {
    id: "csv",
    async enrich(input) {
      const row = input.csvRow
        ? normalizeCsvRowKeys(input.csvRow)
        : new Map<string, string>();
      const rawInputDomain = input.domain ? domainKey(input.domain) : "";
      const parsedInputDomain = CompanyDomain.safeParse(rawInputDomain);

      if (row.size === 0 && !parsedInputDomain.success) {
        throw new Error("CSV row or domain is required for csv enrichment");
      }

      const rawWebsite = pickCsvField(row, [
        "websiteurl",
        "website",
        "url",
        "homepage",
      ]);
      const safeWebsite = validatePublicWebsiteUrl(rawWebsite);

      const rawCsvDomain = pickCsvField(row, [
        "domain",
        "companydomain",
        "domainname",
      ]);
      const domainCandidate = rawCsvDomain
        ? domainKey(rawCsvDomain)
        : safeWebsite
          ? domainKey(safeWebsite)
          : parsedInputDomain.success
            ? parsedInputDomain.data
            : "";
      const parsedDomain = CompanyDomain.safeParse(domainCandidate);
      const resolvedDomain = parsedDomain.success ? parsedDomain.data : "";

      const websiteUrl =
        safeWebsite ??
        (resolvedDomain ? `https://${resolvedDomain}` : undefined);

      const name = pickCsvField(row, [
        "name",
        "companyname",
        "company",
        "organization",
      ])?.slice(0, 200);
      const description = pickCsvField(row, [
        "description",
        "summary",
        "bio",
        "about",
      ])?.slice(0, 2000);
      const industry = pickCsvField(row, [
        "industry",
        "sector",
        "vertical",
      ])?.slice(0, 80);
      const sizeBandRaw = pickCsvField(row, [
        "sizeband",
        "companysize",
        "size",
        "employees",
        "employeecount",
      ]);
      const sizeBand = mapEmployeesToSizeBand(sizeBandRaw);

      let phone: string | undefined;
      for (const phoneKey of [
        "phone",
        "phonenumber",
        "telephone",
        "tel",
        "workphone",
      ]) {
        const rawPhone = row.get(phoneKey);
        if (rawPhone !== undefined) {
          const cleaned = sanitizeCsvPhone(rawPhone).slice(0, 40);
          if (cleaned) {
            phone = cleaned;
            break;
          }
        }
      }

      const address = parseCsvAddress(row);
      const title = pickCsvField(row, [
        "title",
        "jobtitle",
        "role",
        "position",
      ])?.slice(0, 120);
      const placeId = pickCsvField(row, ["placeid", "googleplaceid"])?.slice(
        0,
        200,
      );
      const rawFavicon = pickCsvField(row, ["faviconurl", "favicon"]);
      const faviconUrl = validatePublicWebsiteUrl(rawFavicon);

      return {
        provider: "csv",
        domain: resolvedDomain,
        ...(websiteUrl ? { websiteUrl } : {}),
        ...(faviconUrl ? { faviconUrl } : {}),
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        ...(industry ? { industry } : {}),
        ...(sizeBand ? { sizeBand } : {}),
        ...(phone ? { phone } : {}),
        ...(address ? { address } : {}),
        ...(placeId ? { placeId } : {}),
        ...(title ? { title } : {}),
      };
    },
  };
}

export interface GooglePlacesAdapterOptions {
  readonly apiKey?: string | undefined;
  readonly resolveApiKey?:
    | ((organizationId: string) => Promise<string | undefined>)
    | undefined;
  readonly fetchFn?: FetchLike | undefined;
  readonly resolveDns?: OutboundUrlOptions["resolveDns"] | undefined;
}

interface GooglePlacesApiPlace {
  readonly id?: unknown;
  readonly displayName?: unknown;
  readonly formattedAddress?: unknown;
  readonly postalAddress?: {
    readonly regionCode?: unknown;
    readonly postalCode?: unknown;
    readonly administrativeArea?: unknown;
    readonly locality?: unknown;
    readonly sublocality?: unknown;
    readonly addressLines?: readonly unknown[];
  };
  readonly addressComponents?: ReadonlyArray<{
    readonly longText?: unknown;
    readonly shortText?: unknown;
    readonly long_name?: unknown;
    readonly short_name?: unknown;
    readonly types?: readonly unknown[];
  }>;
  readonly nationalPhoneNumber?: unknown;
  readonly internationalPhoneNumber?: unknown;
  readonly websiteUri?: unknown;
  readonly primaryTypeDisplayName?: unknown;
}

function readLocalizedText(val: unknown): string | undefined {
  if (typeof val === "string") {
    const t = val.trim();
    return t || undefined;
  }
  if (val && typeof val === "object" && "text" in val) {
    const t = (val as { text?: unknown }).text;
    if (typeof t === "string" && t.trim()) return t.trim();
  }
  return undefined;
}

function mapGooglePlacesAddress(place: GooglePlacesApiPlace) {
  let line1 = "";
  let line2 = "";
  let city = "";
  let region = "";
  let postalCode = "";
  let country = "";

  const pa = place.postalAddress;
  if (pa && typeof pa === "object") {
    const lines = Array.isArray(pa.addressLines)
      ? pa.addressLines.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      : [];
    if (lines[0]) line1 = lines[0].trim();
    if (lines.length > 1) line2 = lines.slice(1).map((l) => l.trim()).join(", ");
    if (typeof pa.locality === "string" && pa.locality.trim()) {
      city = pa.locality.trim();
    } else if (typeof pa.sublocality === "string" && pa.sublocality.trim()) {
      city = pa.sublocality.trim();
    }
    if (typeof pa.administrativeArea === "string" && pa.administrativeArea.trim()) {
      region = pa.administrativeArea.trim();
    }
    if (typeof pa.postalCode === "string" && pa.postalCode.trim()) {
      postalCode = pa.postalCode.trim();
    }
    if (typeof pa.regionCode === "string" && pa.regionCode.trim()) {
      country = pa.regionCode.trim();
    }
  }

  if (Array.isArray(place.addressComponents)) {
    let streetNumber = "";
    let route = "";
    let subpremise = "";
    for (const comp of place.addressComponents) {
      if (!comp || !Array.isArray(comp.types)) continue;
      const types = comp.types.filter(
        (t: unknown): t is string => typeof t === "string",
      );
      const longText =
        typeof comp.longText === "string"
          ? comp.longText.trim()
          : typeof comp.long_name === "string"
            ? comp.long_name.trim()
            : "";
      const shortText =
        typeof comp.shortText === "string"
          ? comp.shortText.trim()
          : typeof comp.short_name === "string"
            ? comp.short_name.trim()
            : "";

      if (types.includes("street_number") && !streetNumber) {
        streetNumber = longText || shortText;
      } else if (types.includes("route") && !route) {
        route = longText || shortText;
      } else if (
        (types.includes("subpremise") || types.includes("premise")) &&
        !subpremise
      ) {
        subpremise = longText || shortText;
      } else if (
        (types.includes("locality") || types.includes("postal_town")) &&
        !city
      ) {
        city = longText || shortText;
      } else if (types.includes("administrative_area_level_1") && !region) {
        region = shortText || longText;
      } else if (types.includes("postal_code") && !postalCode) {
        postalCode = shortText || longText;
      } else if (types.includes("country") && !country) {
        country = shortText || longText;
      }
    }
    if (!line1) {
      const joined = [streetNumber, route].filter(Boolean).join(" ").trim();
      if (joined) line1 = joined;
    }
    if (!line2 && subpremise) {
      line2 = subpremise;
    }
  }

  if (!line1 && typeof place.formattedAddress === "string" && place.formattedAddress.trim()) {
    line1 = place.formattedAddress.trim();
  }

  if (!line1 && !line2 && !city && !region && !postalCode && !country) {
    return undefined;
  }

  const parsed = PostalAddress.safeParse({
    line1: line1.slice(0, 200),
    line2: line2.slice(0, 200),
    city: city.slice(0, 120),
    region: region.slice(0, 120),
    postalCode: postalCode.slice(0, 20),
    country: country.slice(0, 80),
  });
  return parsed.success && hasNonEmptyAddress(parsed.data)
    ? parsed.data
    : undefined;
}

export function createGooglePlacesCrmEnrichmentAdapter(
  options: GooglePlacesAdapterOptions = {},
): CrmEnrichmentAdapter {
  return {
    id: "google_places",
    async enrich(input) {
      const resolvedKey = (
        (await options.resolveApiKey?.(input.organizationId)) ?? options.apiKey
      )?.trim();
      if (!resolvedKey) {
        throw new Error("Google Places API key is not configured");
      }

      const textQuery =
        input.query?.trim() ||
        [input.existingName, input.domain].filter(Boolean).join(" ").trim();
      if (!textQuery) {
        throw new Error(
          "Query or domain is required for Google Places enrichment",
        );
      }

      try {
        const res = await safeOutboundFetch(
          GOOGLE_PLACES_SEARCH_TEXT_URL,
          {
            method: "POST",
            redirect: "error",
            headers: {
              "content-type": "application/json",
              "x-goog-api-key": resolvedKey,
              "x-goog-fieldmask": GOOGLE_PLACES_FIELD_MASK,
            },
            body: JSON.stringify({
              textQuery,
              maxResultCount: 1,
            }),
            signal: AbortSignal.timeout(PLACES_FETCH_TIMEOUT_MS),
          },
          {
            allowHttp: false,
            allowPrivateNetwork: false,
            allowLoopbackHttp: false,
            ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
            ...(options.fetchFn
              ? { fetcher: options.fetchFn as typeof fetch }
              : {}),
          },
        );

        if (!res.ok) {
          const errSnippet = await readBoundedText(res, 4096);
          throw new Error(
            `Google Places fetch returned HTTP ${res.status}${errSnippet ? `: ${errSnippet}` : ""}`,
          );
        }

        const rawJson = await readBoundedText(res, MAX_PLACES_BYTES);
        let parsedBody: { places?: readonly GooglePlacesApiPlace[] };
        try {
          parsedBody = JSON.parse(rawJson) as {
            places?: readonly GooglePlacesApiPlace[];
          };
        } catch {
          throw new Error("Google Places returned invalid JSON");
        }

        const place = Array.isArray(parsedBody?.places)
          ? parsedBody.places[0]
          : undefined;
        if (!place || typeof place !== "object") {
          throw new Error("No Google Places match found");
        }

        const placeId =
          typeof place.id === "string" && place.id.trim()
            ? place.id.trim().slice(0, 200)
            : undefined;
        const name = readLocalizedText(place.displayName)?.slice(0, 200);
        const industry = readLocalizedText(
          place.primaryTypeDisplayName,
        )?.slice(0, 80);

        const rawPhone =
          typeof place.internationalPhoneNumber === "string" &&
          place.internationalPhoneNumber.trim()
            ? place.internationalPhoneNumber.trim()
            : typeof place.nationalPhoneNumber === "string" &&
                place.nationalPhoneNumber.trim()
              ? place.nationalPhoneNumber.trim()
              : undefined;
        const phone = rawPhone?.slice(0, 40);

        const rawWebsite =
          typeof place.websiteUri === "string" ? place.websiteUri : undefined;
        const websiteUrl = validatePublicWebsiteUrl(rawWebsite);

        const candidateDomain = websiteUrl
          ? domainKey(websiteUrl)
          : input.domain
            ? domainKey(input.domain)
            : "";
        const parsedDomain = CompanyDomain.safeParse(candidateDomain);
        const domain = parsedDomain.success ? parsedDomain.data : "";

        const address = mapGooglePlacesAddress(place);

        return {
          provider: "google_places",
          domain,
          ...(websiteUrl ? { websiteUrl } : {}),
          ...(name ? { name } : {}),
          ...(industry ? { industry } : {}),
          ...(phone ? { phone } : {}),
          ...(address ? { address } : {}),
          ...(placeId ? { placeId } : {}),
        };
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "Google Places enrichment failed";
        throw new Error(scrubSecrets(message, [resolvedKey]));
      }
    },
  };
}

export function resolveCrmEnrichmentAdapterKind(input: {
  readonly adapter?: CrmEnrichmentAdapterKind | undefined;
  readonly query?: string | undefined;
  readonly csvRow?: Readonly<Record<string, string>> | undefined;
}): Exclude<CrmEnrichmentAdapterKind, "auto"> {
  if (input.adapter === "csv") return "csv";
  if (input.adapter === "google_places") return "google_places";
  if (input.adapter === "domain_html") return "domain_html";
  if (input.csvRow && Object.keys(input.csvRow).length > 0) return "csv";
  if (input.query && input.query.trim().length > 0) return "google_places";
  return "domain_html";
}

export interface MultiCrmEnrichmentAdapterOptions {
  readonly domainHtml?: DomainHtmlAdapterOptions | undefined;
  readonly googlePlaces?: GooglePlacesAdapterOptions | undefined;
}

export function createMultiCrmEnrichmentAdapter(
  options: MultiCrmEnrichmentAdapterOptions = {},
): CrmEnrichmentAdapter {
  const domainHtml = createBuiltinCrmEnrichmentAdapter(options.domainHtml);
  const csv = createCsvCrmEnrichmentAdapter();
  const googlePlaces = createGooglePlacesCrmEnrichmentAdapter(
    options.googlePlaces,
  );

  return {
    id: "multi-crm-enrichment",
    async enrich(input) {
      const kind = resolveCrmEnrichmentAdapterKind(input);
      if (kind === "csv") return csv.enrich(input);
      if (kind === "google_places") return googlePlaces.enrich(input);
      return domainHtml.enrich(input);
    },
  };
}
