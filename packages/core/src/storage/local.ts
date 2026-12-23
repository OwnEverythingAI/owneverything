import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  copyFile,
  constants as fsConstants,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  ObjectStoragePort,
  PLUGIN_API_VERSION,
  type DeleteObjectInput,
  type FinalizeUploadInput,
  type FinalizeUploadResult,
  type HeadObjectInput,
  type HeadObjectResult,
  type ObjectReadStreamInput,
  type ObjectReadStreamResult,
  type ObjectStorageAdapter,
  type PluginManifest,
  type PresignedGetInput,
  type PresignedGetResult,
  type PresignedPutInput,
  type PresignedPutResult,
} from "@owneverything/contracts";
import type { ServerPlugin } from "../plugins/server.ts";
import { validateStorageKey } from "./s3.ts";

const LOCAL_STORAGE_HKDF_INFO = "owneverything:local-storage:url-signing:v1";
const DEFAULT_MAX_OBJECT_BYTES = 524_288_000;

export interface LocalObjectStorageConfig {
  readonly rootDir: string;
  readonly publicBaseUrl: string;
  readonly signingSecret: string;
  readonly maxObjectBytes?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface LocalObjectStorageAdapter extends ObjectStorageAdapter {
  readonly rootDir: string;
  handleHttpRequest(request: Request, token: string): Promise<Response>;
}

interface SignedTransferTokenPayload {
  readonly op: "put" | "get";
  readonly key: string;
  readonly exp: number;
  readonly contentType?: string;
  readonly contentLength?: number;
  readonly sha256Base64?: string;
  readonly ifNoneMatch?: "*";
  readonly responseContentType?: string;
  readonly responseContentDisposition?: string;
  readonly nonce: string;
}

interface StoredObjectMeta {
  readonly contentType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly etag: string;
  readonly versionId: string;
}

function signPayload(
  payload: SignedTransferTokenPayload,
  secretKey: Buffer,
): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", secretKey)
    .update(encoded, "utf8")
    .digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyPayload(
  token: string,
  secretKey: Buffer,
  nowMs: number,
): SignedTransferTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expectedSig = createHmac("sha256", secretKey)
    .update(encoded, "utf8")
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sig, "base64url");
  } catch {
    return null;
  }
  if (
    actualSig.length !== expectedSig.length ||
    !timingSafeEqual(actualSig, expectedSig)
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as SignedTransferTokenPayload;
    if (
      !parsed ||
      (parsed.op !== "put" && parsed.op !== "get") ||
      typeof parsed.key !== "string" ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= nowMs
    ) {
      return null;
    }
    validateStorageKey(parsed.key);
    return parsed;
  } catch {
    return null;
  }
}

function resolveContainedPath(rootDir: string, key: string): string {
  const cleanKey = validateStorageKey(key);
  const resolvedRoot = path.resolve(rootDir);
  const fullPath = path.resolve(resolvedRoot, ...cleanKey.split("/"));
  const rel = path.relative(resolvedRoot, fullPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Object storage key escapes storage root");
  }
  return fullPath;
}

function metaPathFor(objectPath: string): string {
  return `${objectPath}.oe-meta.json`;
}

async function readMeta(objectPath: string): Promise<StoredObjectMeta | null> {
  try {
    const raw = await readFile(metaPathFor(objectPath), "utf8");
    return JSON.parse(raw) as StoredObjectMeta;
  } catch {
    return null;
  }
}

async function computeFileSha256(
  filePath: string,
): Promise<{ sha256Hex: string; byteSize: number }> {
  const hash = createHash("sha256");
  let byteSize = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteSize += buf.byteLength;
    hash.update(buf);
  }
  return { sha256Hex: hash.digest("hex"), byteSize };
}

function parseSingleByteRange(
  header: string | null,
  totalSize: number,
): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return "invalid";
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return "invalid";
  if (totalSize === 0) return "invalid";

  if (!startStr && endStr) {
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }
  const start = Number.parseInt(startStr!, 10);
  const end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return "invalid";
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

export function createLocalObjectStorageAdapter(
  config: LocalObjectStorageConfig,
): LocalObjectStorageAdapter {
  const rootDir = path.resolve(config.rootDir);
  const baseUrl = config.publicBaseUrl.replace(/\/+$/, "");
  const maxObjectBytes = config.maxObjectBytes ?? DEFAULT_MAX_OBJECT_BYTES;
  const nowFn = config.now ?? (() => new Date());
  const secretKey = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(config.signingSecret, "utf8"),
      Buffer.alloc(0),
      Buffer.from(LOCAL_STORAGE_HKDF_INFO, "utf8"),
      32,
    ),
  );

  return {
    id: "local",
    rootDir,
    capabilities: {
      browserPreviewReachable: true,
      serverDirectRead: true,
      publicInternetPullReachable: false,
    },

    async createPresignedPut(
      input: PresignedPutInput,
    ): Promise<PresignedPutResult> {
      const cleanKey = validateStorageKey(input.key);
      if (input.contentLength <= 0 || input.contentLength > maxObjectBytes) {
        throw new Error("Requested upload byte size exceeds storage bounds");
      }
      const expiresSec = Math.max(1, Math.min(86_400, Math.trunc(input.expiresInSeconds)));
      const expMs = nowFn().getTime() + expiresSec * 1000;
      const token = signPayload(
        {
          op: "put",
          key: cleanKey,
          exp: expMs,
          contentType: input.contentType,
          contentLength: input.contentLength,
          sha256Base64: input.sha256Base64,
          ...(input.ifNoneMatch === "*" ? { ifNoneMatch: "*" } : {}),
          nonce: randomBytes(12).toString("hex"),
        },
        secretKey,
      );
      const headers: Record<string, string> = {
        "Content-Type": input.contentType,
        "Content-Length": String(input.contentLength),
        "x-amz-checksum-sha256": input.sha256Base64,
      };
      if (input.ifNoneMatch === "*") {
        headers["If-None-Match"] = "*";
      }
      return {
        url: `${baseUrl}/api/storage/local/${token}`,
        method: "PUT",
        headers,
        expiresAt: new Date(expMs).toISOString(),
      };
    },

    async finalizeUpload(
      input: FinalizeUploadInput,
    ): Promise<FinalizeUploadResult> {
      const stagingPath = resolveContainedPath(rootDir, input.stagingKey);
      const finalPath = resolveContainedPath(rootDir, input.finalKey);
      if (stagingPath === finalPath) {
        throw new Error("stagingKey and finalKey must differ");
      }

      const st = await stat(stagingPath).catch(() => null);
      if (!st || !st.isFile()) {
        throw new Error("Staged upload not found");
      }
      const { sha256Hex, byteSize } = await computeFileSha256(stagingPath);
      if (
        input.expectedByteSize !== undefined &&
        byteSize !== input.expectedByteSize
      ) {
        throw new Error("Staged upload byte size mismatch");
      }
      if (
        input.expectedSha256Hex !== undefined &&
        sha256Hex !== input.expectedSha256Hex.toLowerCase()
      ) {
        throw new Error("Staged upload SHA-256 mismatch");
      }

      await mkdir(path.dirname(finalPath), { recursive: true });
      // Write-once promotion: COPYFILE_EXCL fails if the immutable revision already exists.
      await copyFile(stagingPath, finalPath, fsConstants.COPYFILE_EXCL);
      const versionId = randomUUID();
      const etag = sha256Hex.slice(0, 32);
      const meta: StoredObjectMeta = {
        contentType: input.contentType,
        byteSize,
        sha256: sha256Hex,
        etag,
        versionId,
      };
      await writeFile(metaPathFor(finalPath), JSON.stringify(meta), "utf8");

      // Best-effort staging removal.
      await unlink(stagingPath).catch(() => {});
      await unlink(metaPathFor(stagingPath)).catch(() => {});

      return {
        storageKey: validateStorageKey(input.finalKey),
        storageVersionId: versionId,
        etag,
        byteSize,
      };
    },

    async createPresignedGet(
      input: PresignedGetInput,
    ): Promise<PresignedGetResult> {
      const cleanKey = validateStorageKey(input.key);
      const expiresSec = Math.max(1, Math.min(86_400, Math.trunc(input.expiresInSeconds)));
      const expMs = nowFn().getTime() + expiresSec * 1000;
      const token = signPayload(
        {
          op: "get",
          key: cleanKey,
          exp: expMs,
          ...(input.responseContentType
            ? { responseContentType: input.responseContentType }
            : {}),
          ...(input.responseContentDisposition
            ? { responseContentDisposition: input.responseContentDisposition }
            : {}),
          nonce: randomBytes(12).toString("hex"),
        },
        secretKey,
      );
      return {
        url: `${baseUrl}/api/storage/local/${token}`,
        expiresAt: new Date(expMs).toISOString(),
      };
    },

    async openReadStream(
      input: ObjectReadStreamInput,
    ): Promise<ObjectReadStreamResult> {
      const objectPath = resolveContainedPath(rootDir, input.key);
      const st = await stat(objectPath).catch(() => null);
      if (!st || !st.isFile()) {
        throw new Error("Object not found in local storage");
      }
      const meta = await readMeta(objectPath);
      const start = input.range ? Math.max(0, Math.trunc(input.range.start)) : 0;
      const end =
        input.range?.end !== undefined
          ? Math.min(st.size - 1, Math.max(start, Math.trunc(input.range.end)))
          : st.size > 0
            ? st.size - 1
            : 0;
      const nodeStream =
        st.size === 0
          ? Readable.from([])
          : createReadStream(objectPath, { start, end });
      return {
        stream: Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>,
        byteSize: st.size === 0 ? 0 : end - start + 1,
        contentType: meta?.contentType ?? "application/octet-stream",
        etag: meta?.etag ?? null,
        versionId: meta?.versionId ?? null,
      };
    },

    async headObject(input: HeadObjectInput): Promise<HeadObjectResult> {
      const objectPath = resolveContainedPath(rootDir, input.key);
      const st = await stat(objectPath).catch(() => null);
      if (!st || !st.isFile()) {
        return {
          exists: false,
          byteSize: null,
          contentType: null,
          etag: null,
          versionId: null,
        };
      }
      const meta = await readMeta(objectPath);
      return {
        exists: true,
        byteSize: st.size,
        contentType: meta?.contentType ?? "application/octet-stream",
        etag: meta?.etag ?? null,
        versionId: meta?.versionId ?? null,
      };
    },

    async deleteObject(input: DeleteObjectInput): Promise<void> {
      const objectPath = resolveContainedPath(rootDir, input.key);
      await unlink(objectPath).catch(() => {});
      await unlink(metaPathFor(objectPath)).catch(() => {});
    },

    async handleHttpRequest(
      request: Request,
      token: string,
    ): Promise<Response> {
      const payload = verifyPayload(token, secretKey, nowFn().getTime());
      if (!payload) {
        return new Response("Invalid or expired storage transfer token", {
          status: 403,
          headers: { "Cache-Control": "no-store" },
        });
      }

      const method = request.method.toUpperCase();

      if (method === "PUT") {
        if (payload.op !== "put") {
          return new Response("Token not valid for upload", { status: 403 });
        }
        const objectPath = resolveContainedPath(rootDir, payload.key);
        const existing = await stat(objectPath).catch(() => null);
        if (existing && payload.ifNoneMatch === "*") {
          return new Response("Upload already exists", { status: 412 });
        }
        if (
          payload.contentType &&
          request.headers.get("content-type") &&
          request.headers.get("content-type")!.split(";")[0]!.trim().toLowerCase() !==
            payload.contentType.toLowerCase()
        ) {
          return new Response("Content-Type mismatch", { status: 400 });
        }
        if (!request.body) {
          return new Response("Request body required", { status: 400 });
        }

        await mkdir(path.dirname(objectPath), { recursive: true });
        const tmpPath = `${objectPath}.tmp-${randomUUID()}`;
        const hash = createHash("sha256");
        let receivedBytes = 0;
        const limit = Math.min(
          payload.contentLength ?? maxObjectBytes,
          maxObjectBytes,
        );
        const writer = createWriteStream(tmpPath, { flags: "wx" });
        const reader = request.body.getReader();

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            receivedBytes += value.byteLength;
            if (receivedBytes > limit) {
              throw new Error("PAYLOAD_TOO_LARGE");
            }
            hash.update(value);
            if (!writer.write(value)) {
              await new Promise<void>((resolve, reject) => {
                writer.once("drain", resolve);
                writer.once("error", reject);
              });
            }
          }
          await new Promise<void>((resolve, reject) => {
            writer.end(() => resolve());
            writer.once("error", reject);
          });
        } catch (err) {
          writer.destroy();
          await unlink(tmpPath).catch(() => {});
          if (err instanceof Error && err.message === "PAYLOAD_TOO_LARGE") {
            return new Response("Payload exceeds signed Content-Length", {
              status: 413,
            });
          }
          return new Response("Upload stream failed", { status: 400 });
        }

        if (
          payload.contentLength !== undefined &&
          receivedBytes !== payload.contentLength
        ) {
          await unlink(tmpPath).catch(() => {});
          return new Response("Content-Length mismatch", { status: 400 });
        }

        const digest = hash.digest();
        const sha256Base64 = digest.toString("base64");
        const sha256Hex = digest.toString("hex");
        if (payload.sha256Base64 && sha256Base64 !== payload.sha256Base64) {
          await unlink(tmpPath).catch(() => {});
          return new Response("SHA-256 checksum mismatch", { status: 400 });
        }

        try {
          if (payload.ifNoneMatch === "*") {
            await copyFile(tmpPath, objectPath, fsConstants.COPYFILE_EXCL);
            await unlink(tmpPath).catch(() => {});
          } else {
            await rename(tmpPath, objectPath);
          }
        } catch (err) {
          await unlink(tmpPath).catch(() => {});
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "EEXIST") {
            return new Response("Upload already exists", { status: 412 });
          }
          return new Response("Failed to commit staged upload", { status: 500 });
        }

        const etag = sha256Hex.slice(0, 32);
        const meta: StoredObjectMeta = {
          contentType: payload.contentType ?? "application/octet-stream",
          byteSize: receivedBytes,
          sha256: sha256Hex,
          etag,
          versionId: randomUUID(),
        };
        await writeFile(metaPathFor(objectPath), JSON.stringify(meta), "utf8");
        return new Response(null, {
          status: 200,
          headers: {
            ETag: `"${etag}"`,
            "Cache-Control": "no-store",
          },
        });
      }

      if (method === "GET" || method === "HEAD") {
        if (payload.op !== "get") {
          return new Response("Token not valid for download", { status: 403 });
        }
        const objectPath = resolveContainedPath(rootDir, payload.key);
        const st = await stat(objectPath).catch(() => null);
        if (!st || !st.isFile()) {
          return new Response("Not found", { status: 404 });
        }
        const meta = await readMeta(objectPath);
        const contentType =
          payload.responseContentType ??
          meta?.contentType ??
          "application/octet-stream";

        const baseHeaders: Record<string, string> = {
          "Content-Type": contentType,
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          ...(meta?.etag ? { ETag: `"${meta.etag}"` } : {}),
          ...(payload.responseContentDisposition
            ? { "Content-Disposition": payload.responseContentDisposition }
            : {}),
        };

        const parsedRange = parseSingleByteRange(
          request.headers.get("range"),
          st.size,
        );
        if (parsedRange === "invalid") {
          return new Response("Range Not Satisfiable", {
            status: 416,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes */${st.size}`,
            },
          });
        }

        if (parsedRange) {
          const chunkLen = parsedRange.end - parsedRange.start + 1;
          const headers = {
            ...baseHeaders,
            "Content-Length": String(chunkLen),
            "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${st.size}`,
          };
          if (method === "HEAD") {
            return new Response(null, { status: 206, headers });
          }
          const stream = Readable.toWeb(
            createReadStream(objectPath, {
              start: parsedRange.start,
              end: parsedRange.end,
            }),
          ) as ReadableStream<Uint8Array>;
          return new Response(stream, { status: 206, headers });
        }

        const headers = {
          ...baseHeaders,
          "Content-Length": String(st.size),
        };
        if (method === "HEAD") {
          return new Response(null, { status: 200, headers });
        }
        const stream =
          st.size === 0
            ? null
            : (Readable.toWeb(
                createReadStream(objectPath),
              ) as ReadableStream<Uint8Array>);
        return new Response(stream, { status: 200, headers });
      }

      return new Response("Method Not Allowed", { status: 405 });
    },
  };
}

export function isLocalObjectStorageAdapter(
  adapter: ObjectStorageAdapter | undefined,
): adapter is LocalObjectStorageAdapter {
  return (
    adapter !== undefined &&
    adapter.id === "local" &&
    typeof (adapter as LocalObjectStorageAdapter).handleHttpRequest === "function"
  );
}

export function resolveLocalObjectStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): LocalObjectStorageConfig | undefined {
  const rootDir = env["OWNEVERYTHING_LOCAL_STORAGE_DIR"]?.trim();
  if (!rootDir) return undefined;
  const signingSecret =
    env["OWNEVERYTHING_LOCAL_STORAGE_SECRET"]?.trim() ||
    env["OWNEVERYTHING_AUTH_SECRET"]?.trim();
  if (!signingSecret) return undefined;
  const localPort = /^\d+$/.test(env["PORT"]?.trim() ?? "")
    ? env["PORT"]!.trim()
    : "3000";
  const publicBaseUrl =
    env["OWNEVERYTHING_PUBLIC_URL"]?.trim() || `http://127.0.0.1:${localPort}`;
  return {
    rootDir,
    publicBaseUrl,
    signingSecret,
  };
}

export const localObjectStorageManifest: PluginManifest = {
  name: "core-storage-local",
  version: "0.9.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Local filesystem ObjectStoragePort adapter with signed loopback HTTP streaming for Desktop Local Mode and zero-Docker development.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [ObjectStoragePort.key],
};

export function localObjectStoragePlugin(
  config: LocalObjectStorageConfig,
): ServerPlugin {
  const adapter = createLocalObjectStorageAdapter(config);
  return {
    manifest: localObjectStorageManifest,
    install({ ports }) {
      ports.provide(localObjectStorageManifest.name, ObjectStoragePort, adapter);
    },
  };
}
