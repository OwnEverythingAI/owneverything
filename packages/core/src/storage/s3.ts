import { createHash, createHmac } from "node:crypto";
import {
  ObjectStoragePort,
  PLUGIN_API_VERSION,
  scrubStorageUrls,
  type DeleteObjectInput,
  type FinalizeUploadInput,
  type FinalizeUploadResult,
  type HeadObjectInput,
  type HeadObjectResult,
  type ObjectReadStreamInput,
  type ObjectReadStreamResult,
  type ObjectStorageAdapter,
  type ObjectStorageCapabilities,
  type PluginManifest,
  type PresignedGetInput,
  type PresignedGetResult,
  type PresignedPutInput,
  type PresignedPutResult,
} from "@owneverything/contracts";
import type { ServerPlugin } from "../plugins/server.ts";
import {
  safeOutboundFetch,
  validateOutboundUrlSyntax,
  type OutboundUrlOptions,
} from "../security/outbound.ts";

export interface S3ResolvedCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
}

export interface S3ObjectStorageConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region?: string | undefined;
  readonly accessKeyId?: string | undefined;
  readonly secretAccessKey?: string | undefined;
  readonly sessionToken?: string | undefined;
  /**
   * Optional dynamic credential provider (for temporary/scoped credentials such
   * as Cloudflare R2 temporary tokens or STS credentials).
   */
  readonly getCredentials?:
    | (() => Promise<S3ResolvedCredentials> | S3ResolvedCredentials)
    | undefined;
  /** Default true for R2, Tigris, MinIO, Garage, and S3 compatibility. */
  readonly forcePathStyle?: boolean | undefined;
  /**
   * Optional public endpoint origin used when minting presigned URLs (e.g. when
   * `endpoint` is an internal container address such as `http://minio:9000`).
   */
  readonly publicBaseUrl?: string | undefined;
  readonly publicInternetPullReachable?: boolean | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly allowPrivateNetwork?: boolean | undefined;
  readonly allowHttp?: boolean | undefined;
  readonly useEnvAllowedPrivateHosts?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly now?: (() => Date) | undefined;
}

const DEFAULT_S3_TIMEOUT_MS = 30_000;

export function assertStagingUploadKey(key: string): string {
  const clean = validateStorageKey(key);
  if (!clean.startsWith("uploads/") && !clean.includes("/uploads/")) {
    throw new Error(
      "Presigned PUT uploads must target a staging key under uploads/",
    );
  }
  return clean;
}

export class S3StorageError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(scrubStorageUrls(message));
    this.code = code;
    this.status = status;
    this.name = "S3StorageError";
  }
}

export function validateStorageKey(key: string): string {
  const trimmed = key.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new Error("Invalid object storage key");
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error("Invalid object storage key segment");
    }
  }
  return trimmed;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePathSegments(rawPath: string): string {
  return rawPath
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service = "s3",
): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function buildCanonicalQueryString(
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  return entries
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
    )
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

function buildObjectUrl(
  baseEndpoint: string,
  bucket: string,
  key: string,
  forcePathStyle: boolean,
): { url: URL; canonicalUri: string; hostHeader: string } {
  const base = new URL(baseEndpoint);
  const cleanKey = validateStorageKey(key);
  const basePath = base.pathname.replace(/\/+$/, "");

  if (forcePathStyle) {
    const encodedBucket = encodeRfc3986(bucket);
    const encodedKey = encodePathSegments(cleanKey);
    const canonicalUri = `${basePath}/${encodedBucket}/${encodedKey}`;
    const url = new URL(base.origin + canonicalUri);
    return { url, canonicalUri, hostHeader: url.host };
  }

  const hostWithBucket = `${bucket}.${base.hostname}`;
  const portPart = base.port ? `:${base.port}` : "";
  const encodedKey = encodePathSegments(cleanKey);
  const canonicalUri = `${basePath}/${encodedKey}`;
  const url = new URL(`${base.protocol}//${hostWithBucket}${portPart}${canonicalUri}`);
  return { url, canonicalUri, hostHeader: url.host };
}

function parseCopyEtag(xmlText: string, headerEtag: string | null): string | null {
  if (headerEtag) return headerEtag.replace(/^"+|"+$/g, "");
  const match = /<ETag>(?:&quot;|")?([^<"&]+)(?:&quot;|")?<\/ETag>/i.exec(xmlText);
  return match?.[1] ?? null;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(lower)
  ) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) {
    const [a, b] = lower.split(".").map(Number) as [number, number];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
  }
  if (lower.includes(":") && /^f[cd][0-9a-f]{2}:/i.test(lower)) {
    return true;
  }
  return false;
}

export function createS3ObjectStorageAdapter(
  config: S3ObjectStorageConfig,
): ObjectStorageAdapter {
  const bucket = config.bucket.trim();
  if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error("Invalid S3 bucket name");
  }
  const region = (config.region?.trim() || "auto").toLowerCase();
  const forcePathStyle = config.forcePathStyle ?? true;
  const nowFn = config.now ?? (() => new Date());

  const outboundOpts: OutboundUrlOptions = {
    allowLoopbackHttp: config.allowLoopbackHttp ?? false,
    allowPrivateNetwork: config.allowPrivateNetwork ?? false,
    allowHttp: config.allowHttp ?? false,
    useEnvAllowedPrivateHosts: config.useEnvAllowedPrivateHosts ?? true,
  };

  validateOutboundUrlSyntax(config.endpoint, outboundOpts);
  const presignBase = config.publicBaseUrl?.trim() || config.endpoint;
  const presignSyntax = validateOutboundUrlSyntax(presignBase, outboundOpts);

  const defaultPublicReachable =
    presignSyntax.url.protocol === "https:" &&
    !isPrivateOrLoopbackHost(presignSyntax.hostname);
  const timeoutMs = config.timeoutMs ?? DEFAULT_S3_TIMEOUT_MS;

  const capabilities: ObjectStorageCapabilities = {
    browserPreviewReachable: true,
    serverDirectRead: true,
    publicInternetPullReachable:
      config.publicInternetPullReachable ?? defaultPublicReachable,
  };

  async function resolveCredentials(): Promise<S3ResolvedCredentials> {
    if (config.getCredentials) {
      const creds = await config.getCredentials();
      if (!creds.accessKeyId || !creds.secretAccessKey) {
        throw new S3StorageError(
          "credentials_missing",
          500,
          "S3 credential provider returned empty credentials",
        );
      }
      return creds;
    }
    if (!config.accessKeyId || !config.secretAccessKey) {
      throw new S3StorageError(
        "credentials_missing",
        500,
        "S3 accessKeyId and secretAccessKey are required",
      );
    }
    return {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      sessionToken: config.sessionToken,
    };
  }

  async function signedRequest(params: {
    method: "GET" | "HEAD" | "PUT" | "DELETE";
    key: string;
    query?: ReadonlyArray<readonly [string, string]>;
    extraHeaders?: Readonly<Record<string, string>>;
    body?: Uint8Array | string | null;
  }): Promise<Response> {
    const creds = await resolveCredentials();
    const { url, canonicalUri, hostHeader } = buildObjectUrl(
      config.endpoint,
      bucket,
      params.key,
      forcePathStyle,
    );
    const queryEntries = params.query ?? [];
    const canonicalQuery = buildCanonicalQueryString(queryEntries);
    const requestUrl = canonicalQuery
      ? `${url.origin}${canonicalUri}?${canonicalQuery}`
      : `${url.origin}${canonicalUri}`;

    const now = nowFn();
    const { amzDate, dateStamp } = formatAmzDate(now);
    const payloadHash =
      params.body === undefined || params.body === null
        ? sha256Hex("")
        : sha256Hex(params.body);

    const headersToSign: Record<string, string> = {
      host: hostHeader,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (creds.sessionToken) {
      headersToSign["x-amz-security-token"] = creds.sessionToken;
    }
    for (const [k, v] of Object.entries(params.extraHeaders ?? {})) {
      headersToSign[k.toLowerCase()] = v.trim();
    }

    const sortedHeaderNames = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedHeaderNames
      .map((name) => `${name}:${headersToSign[name]}\n`)
      .join("");
    const signedHeaders = sortedHeaderNames.join(";");
    const canonicalRequest = [
      params.method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = deriveSigningKey(
      creds.secretAccessKey,
      dateStamp,
      region,
      "s3",
    );
    const signature = hmacSha256(signingKey, stringToSign).toString("hex");
    const authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const outgoingHeaders = new Headers();
    for (const [k, v] of Object.entries(headersToSign)) {
      if (k !== "host") outgoingHeaders.set(k, v);
    }
    outgoingHeaders.set("authorization", authorization);

    return safeOutboundFetch(
      requestUrl,
      {
        method: params.method,
        headers: outgoingHeaders,
        signal: AbortSignal.timeout(timeoutMs),
        ...(params.body !== undefined && params.body !== null
          ? { body: params.body as BodyInit }
          : {}),
      },
      {
        ...outboundOpts,
        ...(config.fetch ? { fetcher: config.fetch } : {}),
      },
    );
  }

  async function presignUrl(params: {
    method: "GET" | "PUT";
    key: string;
    expiresInSeconds: number;
    extraQuery?: ReadonlyArray<readonly [string, string]>;
    signedExtraHeaders?: Readonly<Record<string, string>>;
  }): Promise<{ url: string; expiresAt: string }> {
    const expires = Math.max(1, Math.min(604_800, Math.trunc(params.expiresInSeconds)));
    const creds = await resolveCredentials();
    const { url, canonicalUri, hostHeader } = buildObjectUrl(
      presignBase,
      bucket,
      params.key,
      forcePathStyle,
    );

    const now = nowFn();
    const { amzDate, dateStamp } = formatAmzDate(now);
    const expiresAt = new Date(now.getTime() + expires * 1000).toISOString();
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;

    const headersToSign: Record<string, string> = {
      host: hostHeader,
    };
    for (const [k, v] of Object.entries(params.signedExtraHeaders ?? {})) {
      headersToSign[k.toLowerCase()] = v.trim();
    }
    const sortedHeaderNames = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedHeaderNames
      .map((name) => `${name}:${headersToSign[name]}\n`)
      .join("");
    const signedHeaders = sortedHeaderNames.join(";");

    const queryEntries: Array<readonly [string, string]> = [
      ...(params.extraQuery ?? []),
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
      ["X-Amz-Credential", `${creds.accessKeyId}/${credentialScope}`],
      ["X-Amz-Date", amzDate],
      ["X-Amz-Expires", String(expires)],
      ["X-Amz-SignedHeaders", signedHeaders],
    ];
    if (creds.sessionToken) {
      queryEntries.push(["X-Amz-Security-Token", creds.sessionToken]);
    }

    const canonicalQuery = buildCanonicalQueryString(queryEntries);
    const canonicalRequest = [
      params.method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      "UNSIGNED-PAYLOAD",
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = deriveSigningKey(
      creds.secretAccessKey,
      dateStamp,
      region,
      "s3",
    );
    const signature = hmacSha256(signingKey, stringToSign).toString("hex");
    const finalUrl = `${url.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
    return { url: finalUrl, expiresAt };
  }

  return {
    id: "s3",
    capabilities,

    async createPresignedPut(
      input: PresignedPutInput,
    ): Promise<PresignedPutResult> {
      const cleanKey = assertStagingUploadKey(input.key);
      const headers: Record<string, string> = {
        "Content-Type": input.contentType,
        "Content-Length": String(input.contentLength),
        "x-amz-checksum-sha256": input.sha256Base64,
      };
      if (input.ifNoneMatch === "*") {
        headers["If-None-Match"] = "*";
      }
      const { url, expiresAt } = await presignUrl({
        method: "PUT",
        key: cleanKey,
        expiresInSeconds: input.expiresInSeconds,
        signedExtraHeaders: headers,
      });
      return {
        url,
        method: "PUT",
        headers,
        expiresAt,
      };
    },

    async finalizeUpload(
      input: FinalizeUploadInput,
    ): Promise<FinalizeUploadResult> {
      const stagingKey = assertStagingUploadKey(input.stagingKey);
      const finalKey = validateStorageKey(input.finalKey);
      if (stagingKey === finalKey) {
        throw new S3StorageError(
          "invalid_finalize_key",
          400,
          "stagingKey and finalKey must differ",
        );
      }
      const copySource = `/${encodeRfc3986(bucket)}/${encodePathSegments(stagingKey)}`;
      const copyRes = await signedRequest({
        method: "PUT",
        key: finalKey,
        extraHeaders: {
          "x-amz-copy-source": copySource,
          "x-amz-metadata-directive": "REPLACE",
          "content-type": input.contentType,
          "if-none-match": "*",
          ...(input.expectedSourceEtag
            ? {
                "x-amz-copy-source-if-match": input.expectedSourceEtag.startsWith(
                  '"',
                )
                  ? input.expectedSourceEtag
                  : `"${input.expectedSourceEtag}"`,
              }
            : {}),
        },
      });
      const copyText = await copyRes.text();
      if (!copyRes.ok) {
        throw new S3StorageError(
          copyRes.status === 412 ? "already_finalized" : "copy_failed",
          copyRes.status,
          `S3 finalize CopyObject failed with HTTP ${copyRes.status}`,
        );
      }
      // S3 CopyObject may return HTTP 200 with an embedded <Error> XML body.
      if (/<Error[\s>]/i.test(copyText) || !/<CopyObjectResult[\s>]/i.test(copyText)) {
        throw new S3StorageError(
          "copy_error_body",
          502,
          "S3 finalize CopyObject returned an error or missing CopyObjectResult",
        );
      }

      const versionId = copyRes.headers.get("x-amz-version-id");
      const etag = parseCopyEtag(copyText, copyRes.headers.get("etag"));

      // Confirm finalized object actually exists and matches expected size BEFORE touching staging.
      const head = await this.headObject({ key: finalKey, versionId });
      if (!head.exists || head.byteSize === null) {
        throw new S3StorageError(
          "finalize_verification_failed",
          502,
          "Finalized S3 object could not be verified via HeadObject",
        );
      }
      if (
        input.expectedByteSize !== undefined &&
        head.byteSize !== input.expectedByteSize
      ) {
        await this.deleteObject({
          key: finalKey,
          versionId: head.versionId ?? versionId,
        }).catch(() => {});
        throw new S3StorageError(
          "finalize_size_mismatch",
          409,
          "Finalized S3 object size did not match verified upload size",
        );
      }

      if (input.deleteStaging !== false) {
        try {
          await this.deleteObject({ key: stagingKey });
        } catch {
          // Staging lifecycle expiration cleans up any orphaned staging object.
        }
      }

      return {
        storageKey: finalKey,
        storageVersionId: head.versionId ?? versionId ?? null,
        etag: head.etag ?? etag,
        byteSize: head.byteSize,
      };
    },

    async createPresignedGet(
      input: PresignedGetInput,
    ): Promise<PresignedGetResult> {
      const cleanKey = validateStorageKey(input.key);
      const extraQuery: Array<readonly [string, string]> = [];
      if (input.versionId) {
        extraQuery.push(["versionId", input.versionId]);
      }
      if (input.responseContentType) {
        extraQuery.push(["response-content-type", input.responseContentType]);
      }
      if (input.responseContentDisposition) {
        extraQuery.push([
          "response-content-disposition",
          input.responseContentDisposition,
        ]);
      }
      return presignUrl({
        method: "GET",
        key: cleanKey,
        expiresInSeconds: input.expiresInSeconds,
        extraQuery,
      });
    },

    async openReadStream(
      input: ObjectReadStreamInput,
    ): Promise<ObjectReadStreamResult> {
      const cleanKey = validateStorageKey(input.key);
      const extraHeaders: Record<string, string> = {};
      if (input.range) {
        const start = Math.max(0, Math.trunc(input.range.start));
        const endPart =
          input.range.end !== undefined
            ? String(Math.max(start, Math.trunc(input.range.end)))
            : "";
        extraHeaders["range"] = `bytes=${start}-${endPart}`;
      }
      const query: Array<readonly [string, string]> = [];
      if (input.versionId) {
        query.push(["versionId", input.versionId]);
      }
      const res = await signedRequest({
        method: "GET",
        key: cleanKey,
        query,
        extraHeaders,
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new S3StorageError(
          res.status === 404 ? "not_found" : "read_failed",
          res.status,
          `S3 GetObject failed with HTTP ${res.status}`,
        );
      }
      if (!res.body) {
        throw new S3StorageError("empty_body", 502, "S3 GetObject returned empty body");
      }
      const lenRaw = res.headers.get("content-length");
      const byteSize =
        lenRaw && /^\d+$/.test(lenRaw) ? Number.parseInt(lenRaw, 10) : null;
      const etag = res.headers.get("etag")?.replace(/^"+|"+$/g, "") ?? null;
      return {
        stream: res.body,
        byteSize,
        contentType: res.headers.get("content-type"),
        etag,
        versionId: res.headers.get("x-amz-version-id"),
      };
    },

    async headObject(input: HeadObjectInput): Promise<HeadObjectResult> {
      const cleanKey = validateStorageKey(input.key);
      const query: Array<readonly [string, string]> = [];
      if (input.versionId) {
        query.push(["versionId", input.versionId]);
      }
      const res = await signedRequest({
        method: "HEAD",
        key: cleanKey,
        query,
      });
      if (res.status === 404) {
        return {
          exists: false,
          byteSize: null,
          contentType: null,
          etag: null,
          versionId: null,
        };
      }
      if (!res.ok) {
        throw new S3StorageError(
          "head_failed",
          res.status,
          `S3 HeadObject failed with HTTP ${res.status}`,
        );
      }
      const lenRaw = res.headers.get("content-length");
      const byteSize =
        lenRaw && /^\d+$/.test(lenRaw) ? Number.parseInt(lenRaw, 10) : null;
      const etag = res.headers.get("etag")?.replace(/^"+|"+$/g, "") ?? null;
      return {
        exists: true,
        byteSize,
        contentType: res.headers.get("content-type"),
        etag,
        versionId: res.headers.get("x-amz-version-id"),
      };
    },

    async deleteObject(input: DeleteObjectInput): Promise<void> {
      const cleanKey = validateStorageKey(input.key);
      const query: Array<readonly [string, string]> = [];
      if (input.versionId) {
        query.push(["versionId", input.versionId]);
      }
      const res = await signedRequest({
        method: "DELETE",
        key: cleanKey,
        query,
      });
      if (res.status === 404 || res.status === 204 || res.status === 200) {
        await res.body?.cancel();
        return;
      }
      await res.body?.cancel();
      throw new S3StorageError(
        "delete_failed",
        res.status,
        `S3 DeleteObject failed with HTTP ${res.status}`,
      );
    },
  };
}

export function resolveS3ObjectStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): S3ObjectStorageConfig | undefined {
  const endpoint = env["OWNEVERYTHING_S3_ENDPOINT"]?.trim();
  const bucket = env["OWNEVERYTHING_S3_BUCKET"]?.trim();
  const accessKeyId = env["OWNEVERYTHING_S3_ACCESS_KEY_ID"]?.trim();
  const secretAccessKey = env["OWNEVERYTHING_S3_SECRET_ACCESS_KEY"]?.trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return undefined;
  }
  const allowInsecure =
    env["OWNEVERYTHING_S3_ALLOW_INSECURE_HTTP"] === "1" ||
    env["NODE_ENV"] === "test" ||
    env["NODE_ENV"] === "development";
  const forcePathStyleRaw = env["OWNEVERYTHING_S3_FORCE_PATH_STYLE"]?.trim();
  const forcePathStyle =
    forcePathStyleRaw === undefined ? true : forcePathStyleRaw !== "0" && forcePathStyleRaw !== "false";

  return {
    endpoint,
    bucket,
    region: env["OWNEVERYTHING_S3_REGION"]?.trim() || "auto",
    accessKeyId,
    secretAccessKey,
    sessionToken: env["OWNEVERYTHING_S3_SESSION_TOKEN"]?.trim() || undefined,
    publicBaseUrl: env["OWNEVERYTHING_S3_PUBLIC_BASE_URL"]?.trim() || undefined,
    forcePathStyle,
    allowLoopbackHttp: allowInsecure,
    allowPrivateNetwork: env["OWNEVERYTHING_S3_ALLOW_PRIVATE_NETWORK"] === "1",
    allowHttp: allowInsecure,
    useEnvAllowedPrivateHosts: true,
  };
}

export const s3ObjectStorageManifest: PluginManifest = {
  name: "core-storage-s3",
  version: "0.9.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Zero-dependency S3v4 ObjectStoragePort adapter for Cloudflare R2, Tigris, AWS S3, MinIO, and Garage.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [ObjectStoragePort.key],
};

export function s3ObjectStoragePlugin(
  config: S3ObjectStorageConfig,
): ServerPlugin {
  const adapter = createS3ObjectStorageAdapter(config);
  return {
    manifest: s3ObjectStorageManifest,
    install({ ports }) {
      ports.provide(s3ObjectStorageManifest.name, ObjectStoragePort, adapter);
    },
  };
}
