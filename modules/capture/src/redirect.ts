import { validateOutboundUrlSyntax } from "@owneverything/core";

export function parseAllowedRedirectHosts(
  raw: string | null | undefined,
): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/^\.+|\.+$/g, ""))
    .filter((entry) => entry.length > 0 && !entry.includes("/") && !entry.includes("*"));
}

export function isRedirectHostAllowlisted(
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

export function validateCaptureRedirectUrl(
  rawUrl: string | null | undefined,
  allowedHostsRaw: string | null | undefined,
): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    ({ url: parsed } = validateOutboundUrlSyntax(trimmed, {
      allowHttp: false,
      allowLoopbackHttp: false,
      allowPrivateNetwork: false,
    }));
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;

  const allowedHosts = parseAllowedRedirectHosts(allowedHostsRaw);
  if (!isRedirectHostAllowlisted(parsed.hostname, allowedHosts)) {
    return null;
  }

  return parsed.toString();
}
