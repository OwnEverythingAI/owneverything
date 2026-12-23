import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { scrubStorageUrls } from "@owneverything/contracts";

export interface OutboundUrlOptions {
  /** Allow loopback (`127.0.0.1`, `::1`, `localhost`) for local Ollama or dev webhook receivers. */
  allowLoopbackHttp?: boolean;
  /** Allow private RFC1918 / CGNAT / ULA networks (still blocks cloud metadata, link-local, and internal mesh). */
  allowPrivateNetwork?: boolean;
  /** Allow non-TLS `http:` for public URLs (defaults to true for `web_fetch` / `baseUrl`, false if TLS-only). */
  allowHttp?: boolean;
  /**
   * Explicit exact `host:port` allowlist for self-hosted private/sibling services
   * (e.g. Docker Compose containers). Allows RFC1918/ULA/CGNAT/loopback IPs and
   * `http:` for exact matches while still unconditionally blocking cloud metadata,
   * link-local, unspecified, multicast, `fdaa::/16`, and `*.internal`.
   */
  allowedPrivateHosts?: readonly string[];
  /**
   * When true, merges parsed entries from `process.env.OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS`
   * into `allowedPrivateHosts`.
   */
  useEnvAllowedPrivateHosts?: boolean;
  /** Optional DNS lookup override for deterministic unit testing. */
  resolveDns?: (hostname: string) => Promise<readonly { address: string; family: number }[]>;
}

export interface ValidatedOutboundTarget {
  url: URL;
  addresses: readonly { address: string; family: number }[];
}

const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.replace(/\.+$/, "").toLowerCase();
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  if (normalized.startsWith("metadata.")) return true;
  if (normalized.endsWith(".internal")) return true;
  return false;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8) | n;
  }
  return value >>> 0;
}

function inCidr4(ip: number, base: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ip & mask) === (base & mask);
}

function parseIpv6Groups(raw: string): number[] | null {
  const cleaned = raw.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!cleaned) return null;

  let working = cleaned;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4 = ipv4ToUint32(working.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 2 && missing < 0) return null;
  const groups = [
    ...left,
    ...(halves.length === 2 ? Array<string>(missing).fill("0") : []),
    ...right,
  ];
  if (groups.length !== 8) return null;
  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(Number.parseInt(g, 16));
  }
  return nums;
}

function checkIpv4(
  ipNum: number,
  options: Required<Pick<OutboundUrlOptions, "allowLoopbackHttp" | "allowPrivateNetwork">>,
): string | null {
  // Always blocked: unspecified 0.0.0.0/8, link-local/metadata 169.254.0.0/16,
  // IETF special-purpose 192.0.0.0/24, multicast/reserved >= 224.0.0.0
  if (inCidr4(ipNum, 0x00000000, 8)) return "unspecified IPv4 address";
  if (inCidr4(ipNum, 0xa9fe0000, 16)) return "link-local/metadata IPv4 address";
  if (inCidr4(ipNum, 0xc0000000, 24)) return "special-purpose IPv4 address";
  if (ipNum >= 0xe0000000) return "multicast/reserved IPv4 address";

  if (inCidr4(ipNum, 0x7f000000, 8)) {
    return options.allowLoopbackHttp ? null : "loopback IPv4 address";
  }
  if (
    inCidr4(ipNum, 0x0a000000, 8) ||
    inCidr4(ipNum, 0xac100000, 12) ||
    inCidr4(ipNum, 0xc0a80000, 16) ||
    inCidr4(ipNum, 0x64400000, 10)
  ) {
    return options.allowPrivateNetwork ? null : "private network IPv4 address";
  }
  return null;
}

function checkIpAddress(
  address: string,
  options: Required<Pick<OutboundUrlOptions, "allowLoopbackHttp" | "allowPrivateNetwork">>,
): string | null {
  const family = isIP(address);
  if (family === 4) {
    const v4 = ipv4ToUint32(address);
    return v4 === null ? "invalid IPv4 address" : checkIpv4(v4, options);
  }
  if (family === 6) {
    const groups = parseIpv6Groups(address);
    if (!groups) return "invalid IPv6 address";
    const allZero = groups.every((g) => g === 0);
    if (allZero) return "unspecified IPv6 address";
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) {
      return options.allowLoopbackHttp ? null : "loopback IPv6 address";
    }
    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
    const isV4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      (groups[5] === 0xffff || groups[5] === 0);
    if (isV4Mapped) {
      const embedded = (((groups[6]! << 16) | groups[7]!) >>> 0);
      return checkIpv4(embedded, options);
    }
    // NAT64 well-known prefix (64:ff9b::/96)
    const isNat64WellKnown =
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0;
    if (isNat64WellKnown) {
      const embedded = (((groups[6]! << 16) | groups[7]!) >>> 0);
      return checkIpv4(embedded, options);
    }
    // NAT64 local-use prefix (64:ff9b:1::/48)
    const isNat64LocalUse =
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0x0001;
    if (isNat64LocalUse) {
      const embedded = (((groups[6]! << 16) | groups[7]!) >>> 0);
      const embeddedReason = checkIpv4(embedded, options);
      if (embeddedReason) return embeddedReason;
      if (!options.allowPrivateNetwork) {
        return "private local-use NAT64 IPv6 address";
      }
    }
    // 6to4 (2002::/16) embedding IPv4 in groups[1..2]
    if (groups[0] === 0x2002) {
      const embedded = (((groups[1]! << 16) | groups[2]!) >>> 0);
      const embeddedReason = checkIpv4(embedded, options);
      if (embeddedReason) return embeddedReason;
    }
    // Teredo (2001:0000::/32) embedding server IPv4 in groups[2..3] and XOR'd client IPv4 in groups[6..7]
    if (groups[0] === 0x2001 && groups[1] === 0x0000) {
      const serverV4 = (((groups[2]! << 16) | groups[3]!) >>> 0);
      const clientV4 = ((((groups[6]! ^ 0xffff) << 16) | (groups[7]! ^ 0xffff)) >>> 0);
      const clientReason = checkIpv4(clientV4, options);
      if (clientReason) return clientReason;
      const serverReason = checkIpv4(serverV4, options);
      if (serverReason) return serverReason;
      if (!options.allowPrivateNetwork) {
        return "Teredo tunneled IPv6 address";
      }
    }
    // AWS IPv6 metadata fd00:ec2::254 (always blocked)
    if (
      groups[0] === 0xfd00 &&
      groups[1] === 0x0ec2 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 0x0254
    ) {
      return "cloud metadata IPv6 address";
    }
    // Link-local fe80::/10 (always blocked)
    if ((groups[0]! & 0xffc0) === 0xfe80) return "link-local IPv6 address";
    // Multicast ff00::/8 (always blocked)
    if ((groups[0]! & 0xff00) === 0xff00) return "multicast IPv6 address";
    // Fly.io 6PN internal mesh fdaa::/16 (always blocked)
    if (groups[0] === 0xfdaa) return "internal mesh IPv6 address";
    // ULA fc00::/7
    if ((groups[0]! & 0xfe00) === 0xfc00) {
      return options.allowPrivateNetwork ? null : "private ULA IPv6 address";
    }
    return null;
  }
  return "invalid IP address";
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower === "::1") {
    return true;
  }
  const v4 = ipv4ToUint32(lower);
  return v4 !== null && inCidr4(v4, 0x7f000000, 8);
}

function parseSingleAllowedPrivateHost(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  if (
    trimmed.includes("*") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@") ||
    /\s/.test(trimmed)
  ) {
    return null;
  }

  let hostPart: string;
  let portPart: string;
  if (trimmed.startsWith("[")) {
    const match = /^\[([^\]]+)\]:([1-9]\d{0,4})$/.exec(trimmed);
    if (!match) return null;
    hostPart = match[1]!.toLowerCase();
    portPart = match[2]!;
    if (isIP(hostPart) !== 6) return null;
    const portNum = Number(portPart);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
    if (
      checkIpAddress(hostPart, {
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
      }) !== null
    ) {
      return null;
    }
    try {
      const canonical = new URL(`http://[${hostPart}]:${portNum}/`).hostname;
      return `${canonical}:${portNum}`;
    } catch {
      return null;
    }
  }

  const colonIndex = trimmed.indexOf(":");
  if (colonIndex <= 0 || colonIndex !== trimmed.lastIndexOf(":")) {
    return null;
  }
  hostPart = trimmed.slice(0, colonIndex).toLowerCase();
  portPart = trimmed.slice(colonIndex + 1);

  if (!/^[1-9]\d{0,4}$/.test(portPart)) return null;
  const portNum = Number(portPart);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return null;
  }

  if (
    !/^[a-z0-9.-]+$/.test(hostPart) ||
    hostPart.startsWith(".") ||
    hostPart.endsWith(".") ||
    hostPart.startsWith("-") ||
    hostPart.endsWith("-") ||
    hostPart.includes("..")
  ) {
    return null;
  }

  if (isBlockedHostname(hostPart)) {
    return null;
  }

  const ipFamily = isIP(hostPart);
  if (ipFamily === 4) {
    if (
      checkIpAddress(hostPart, {
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
      }) !== null
    ) {
      return null;
    }
  }

  return `${hostPart}:${portNum}`;
}

/**
 * Parses a comma-separated `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS` value into
 * validated, normalized `host:port` entries. Invalid entries (wildcards `*`,
 * schemes, paths, missing/invalid ports, empty entries, cloud metadata
 * hostnames, `*.internal`, or unconditionally blocked IPs) are rejected.
 */
export function parseAllowedPrivateHosts(raw?: string): readonly string[] {
  if (!raw) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const normalized = parseSingleAllowedPrivateHost(part);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function buildAllowedPrivateHostSet(
  options: Pick<
    OutboundUrlOptions,
    "allowedPrivateHosts" | "useEnvAllowedPrivateHosts"
  >,
): Set<string> {
  const allowed = new Set<string>();
  if (options.allowedPrivateHosts) {
    for (const rawEntry of options.allowedPrivateHosts) {
      const normalized = parseSingleAllowedPrivateHost(rawEntry);
      if (normalized) allowed.add(normalized);
    }
  }
  if (options.useEnvAllowedPrivateHosts) {
    for (const entry of parseAllowedPrivateHosts(
      process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"],
    )) {
      allowed.add(entry);
    }
  }
  return allowed;
}

function normalizedUrlHostPort(parsed: URL, hostname: string): string {
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return `${hostname}:${port}`;
}

function resolveEffectiveAllowFlags(
  parsed: URL,
  hostname: string,
  options: Pick<
    OutboundUrlOptions,
    | "allowLoopbackHttp"
    | "allowPrivateNetwork"
    | "allowHttp"
    | "allowedPrivateHosts"
    | "useEnvAllowedPrivateHosts"
  >,
): {
  allowLoopbackHttp: boolean;
  allowPrivateNetwork: boolean;
  allowHttp: boolean;
} {
  const allowedSet = buildAllowedPrivateHostSet(options);
  const matchesPrivateAllowlist =
    allowedSet.size > 0 &&
    allowedSet.has(normalizedUrlHostPort(parsed, hostname));

  return {
    allowLoopbackHttp:
      (options.allowLoopbackHttp ?? false) || matchesPrivateAllowlist,
    allowPrivateNetwork:
      (options.allowPrivateNetwork ?? false) || matchesPrivateAllowlist,
    allowHttp: (options.allowHttp ?? true) || matchesPrivateAllowlist,
  };
}

/**
 * Synchronously validates URL syntax, protocol, embedded credentials, blocked
 * metadata/internal hostnames, and literal IP targets (including NAT64, 6to4,
 * Teredo, IPv4-mapped IPv6, link-local, Fly 6PN mesh, unspecified, and
 * optionally loopback/private or exact `allowedPrivateHosts`).
 * Useful for configuration validation inside transactions where DNS I/O is forbidden.
 */
export function validateOutboundUrlSyntax(
  rawUrl: string,
  options: Pick<
    OutboundUrlOptions,
    | "allowLoopbackHttp"
    | "allowPrivateNetwork"
    | "allowHttp"
    | "allowedPrivateHosts"
    | "useEnvAllowedPrivateHosts"
  > = {},
): { url: URL; hostname: string; ipAddress: string | null; ipFamily: number } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Outbound URL is invalid");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Disallowed outbound URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Outbound URL must not contain embedded credentials");
  }
  const hostname = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (!hostname) {
    throw new Error("Outbound URL hostname is required");
  }
  if (isBlockedHostname(hostname)) {
    throw new Error(`Blocked outbound host: ${hostname}`);
  }

  const { allowLoopbackHttp, allowPrivateNetwork, allowHttp } =
    resolveEffectiveAllowFlags(parsed, hostname, options);

  const loopbackHost = isLoopbackHost(hostname);
  if (parsed.protocol === "http:" && !allowHttp) {
    if (!(allowLoopbackHttp && loopbackHost)) {
      throw new Error("HTTPS is required for outbound URLs");
    }
  }
  if (!allowLoopbackHttp && loopbackHost) {
    throw new Error(`Blocked loopback host: ${hostname}`);
  }

  const unbracketed = hostname.replace(/^\[|\]$/g, "");
  const ipFamily = isIP(unbracketed);
  if (ipFamily) {
    const reason = checkIpAddress(unbracketed, {
      allowLoopbackHttp,
      allowPrivateNetwork,
    });
    if (reason) throw new Error(`Blocked outbound IP (${reason})`);
    return { url: parsed, hostname, ipAddress: unbracketed, ipFamily };
  }
  return { url: parsed, hostname, ipAddress: null, ipFamily: 0 };
}

/**
 * Validates an outbound HTTP(S) URL against SSRF targets and returns both the
 * parsed URL and its validated DNS IP records for DNS-pinned connections.
 */
export async function validateOutboundTarget(
  rawUrl: string,
  options: OutboundUrlOptions = {},
): Promise<ValidatedOutboundTarget> {
  const resolveDns =
    options.resolveDns ??
    ((hostname: string) => lookup(hostname, { all: true, verbatim: true }));

  const syntax = validateOutboundUrlSyntax(rawUrl, options);
  if (syntax.ipAddress) {
    return {
      url: syntax.url,
      addresses: [{ address: syntax.ipAddress, family: syntax.ipFamily }],
    };
  }

  const { allowLoopbackHttp, allowPrivateNetwork } = resolveEffectiveAllowFlags(
    syntax.url,
    syntax.hostname,
    options,
  );

  let records: readonly { address: string; family: number }[];
  try {
    records = await resolveDns(syntax.hostname);
  } catch {
    throw new Error(`Unable to resolve outbound host: ${syntax.hostname}`);
  }
  if (!records.length) {
    throw new Error(`No DNS records found for outbound host: ${syntax.hostname}`);
  }
  for (const record of records) {
    const reason = checkIpAddress(record.address, {
      allowLoopbackHttp,
      allowPrivateNetwork,
    });
    if (reason) throw new Error(`Blocked outbound DNS target (${reason})`);
  }
  return {
    url: syntax.url,
    addresses: records.map((r) => ({ address: r.address, family: r.family })),
  };
}

/**
 * Validates an outbound HTTP(S) URL against SSRF targets (cloud metadata,
 * link-local, unspecified, IPv4-mapped/NAT64/6to4/Teredo IPv6, credentials,
 * and optionally loopback/private networks). Resolves DNS and validates every
 * returned IP.
 */
export async function validateOutboundUrl(
  rawUrl: string,
  options: OutboundUrlOptions = {},
): Promise<URL> {
  const target = await validateOutboundTarget(rawUrl, options);
  return target.url;
}

function toNodeBodyBuffer(body: BodyInit | null | undefined): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new Error("Unsupported outbound request body type");
}

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException(
    typeof reason === "string" && reason ? reason : "The operation was aborted",
    "AbortError",
  );
}

/**
 * Performs an HTTP(S) fetch pinned to the already-validated IP addresses in
 * `target`, eliminating DNS-rebinding TOCTOU between validation and connect.
 */
export async function fetchValidatedTarget(
  target: ValidatedOutboundTarget,
  init: RequestInit = {},
  fetcher?: typeof fetch,
): Promise<Response> {
  if (init.signal?.aborted) {
    throw createAbortError(init.signal);
  }
  const redirectMode = init.redirect ?? "error";
  if (fetcher) {
    return await fetcher(target.url.toString(), {
      ...init,
      redirect: redirectMode,
    });
  }

  const method = (init.method ?? "GET").toUpperCase();
  const bodyBuf = toNodeBodyBuffer(init.body);
  const reqHeaders = new Headers(init.headers);
  const outgoingHeaders: Record<string, string> = {};
  reqHeaders.forEach((value, key) => {
    outgoingHeaders[key] = value;
  });
  if (bodyBuf && !reqHeaders.has("content-length")) {
    outgoingHeaders["content-length"] = String(bodyBuf.byteLength);
  }

  const parsed = target.url;
  const isHttps = parsed.protocol === "https:";
  const mod = isHttps ? https : http;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
  const pathWithQuery = `${parsed.pathname}${parsed.search}`;
  const pinnedAddresses = target.addresses;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const signal = init.signal;
    let req: http.ClientRequest;

    const cleanupSignal = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    };
    const onAbort = () => {
      const err = createAbortError(signal!);
      req?.destroy(err);
      fail(err);
    };

    const lookupPinned: http.RequestOptions["lookup"] = (_host, opts, cb) => {
      process.nextTick(() => {
        if (typeof opts === "object" && opts?.all) {
          cb(
            null,
            pinnedAddresses.map((a) => ({
              address: a.address,
              family: a.family,
            })) as unknown as string,
          );
        } else {
          const first = pinnedAddresses[0]!;
          cb(null, first.address, first.family);
        }
      });
    };

    const requestOptions: https.RequestOptions = {
      hostname,
      port,
      path: pathWithQuery,
      method,
      headers: outgoingHeaders,
      lookup: lookupPinned,
      ...(isHttps && !isIP(hostname) ? { servername: hostname } : {}),
    };

    req = mod.request(requestOptions, (res) => {
      const status = res.statusCode ?? 500;
      if (
        redirectMode === "error" &&
        status >= 300 &&
        status < 400 &&
        res.headers.location
      ) {
        res.resume();
        req.destroy();
        fail(new TypeError("Outbound request redirect blocked"));
        return;
      }

      const headers = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        const name = res.rawHeaders[i];
        const value = res.rawHeaders[i + 1];
        if (name !== undefined && value !== undefined) {
          headers.append(name, value);
        }
      }

      res.on("end", cleanupSignal);
      res.on("close", cleanupSignal);

      const noBody =
        status === 204 || status === 205 || status === 304 || method === "HEAD";
      if (noBody) {
        res.resume();
        if (!settled) {
          settled = true;
          resolve(
            new Response(null, {
              status,
              statusText: res.statusMessage ?? "",
              headers,
            }),
          );
        }
        return;
      }

      const webBody = Readable.toWeb(res) as ReadableStream<Uint8Array>;
      if (!settled) {
        settled = true;
        resolve(
          new Response(webBody, {
            status,
            statusText: res.statusMessage ?? "",
            headers,
          }),
        );
      }
    });

    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    if (signal) {
      if (signal.aborted) {
        const err = createAbortError(signal);
        req.destroy(err);
        fail(err);
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (bodyBuf) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

/**
 * Validates `rawUrl` against SSRF bounds and performs a DNS-pinned HTTP(S)
 * request with redirects disabled by default.
 */
export async function safeOutboundFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: OutboundUrlOptions & { fetcher?: typeof fetch } = {},
): Promise<Response> {
  if (init.signal?.aborted) {
    throw createAbortError(init.signal);
  }
  const target = await validateOutboundTarget(rawUrl, options);
  return fetchValidatedTarget(target, init, options.fetcher);
}

/**
 * Redacts OwnEverything credentials, vendor API keys, auth headers, and any
 * caller-supplied secret literals before storing or returning output/errors.
 */
export function scrubSecrets(
  text: string,
  extraSecrets: readonly (string | null | undefined)[] = [],
): string {
  let out = text;
  for (const secret of extraSecrets) {
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join("[REDACTED]");
  }
  out = out
    .replace(/\boe_agent_[A-Za-z0-9_-]{8,}\b/g, "oe_agent_[REDACTED]")
    .replace(/\boe_run_[A-Za-z0-9_-]{8,}\b/g, "oe_run_[REDACTED]")
    .replace(/\boe_user_[A-Za-z0-9_-]{8,}\b/g, "oe_user_[REDACTED]")
    .replace(/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,}\b/g, "sk-[REDACTED]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "xox-[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]")
    .replace(/(x-api-key["':=\s]+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
  return scrubStorageUrls(out);
}
