import { createHash } from "node:crypto";
import type { StudioAssetKind } from "@owneverything/contracts";

export interface AllowedMimeSpec {
  readonly kind: StudioAssetKind;
  readonly maxBytes: number;
  readonly canonicalMime: string;
}

const MB = 1024 * 1024;

export const STUDIO_ALLOWED_MIMES: Readonly<Record<string, AllowedMimeSpec>> = {
  "image/png": { kind: "image", maxBytes: 25 * MB, canonicalMime: "image/png" },
  "image/jpeg": { kind: "image", maxBytes: 25 * MB, canonicalMime: "image/jpeg" },
  "image/webp": { kind: "image", maxBytes: 25 * MB, canonicalMime: "image/webp" },
  "image/gif": { kind: "image", maxBytes: 25 * MB, canonicalMime: "image/gif" },
  "video/mp4": { kind: "video", maxBytes: 500 * MB, canonicalMime: "video/mp4" },
  "video/quicktime": {
    kind: "video",
    maxBytes: 500 * MB,
    canonicalMime: "video/quicktime",
  },
  "video/webm": { kind: "video", maxBytes: 500 * MB, canonicalMime: "video/webm" },
  "audio/mpeg": { kind: "audio", maxBytes: 100 * MB, canonicalMime: "audio/mpeg" },
  "audio/wav": { kind: "audio", maxBytes: 100 * MB, canonicalMime: "audio/wav" },
  "audio/mp4": { kind: "audio", maxBytes: 100 * MB, canonicalMime: "audio/mp4" },
  "application/pdf": {
    kind: "document",
    maxBytes: 50 * MB,
    canonicalMime: "application/pdf",
  },
  "text/vtt": { kind: "document", maxBytes: 5 * MB, canonicalMime: "text/vtt" },
  "application/x-subrip": {
    kind: "document",
    maxBytes: 5 * MB,
    canonicalMime: "application/x-subrip",
  },
};

const ALLOWED_MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "avc1",
  "mp41",
  "mp42",
  "mp71",
  "M4V ",
  "dash",
  "msdh",
  "msix",
  "f4v ",
]);

const ALLOWED_MOV_BRANDS = new Set(["qt  "]);
const ALLOWED_M4A_BRANDS = new Set(["M4A ", "M4B "]);

export function normalizeDeclaredMime(raw: string): string {
  const lower = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (lower === "image/jpg") return "image/jpeg";
  if (lower === "audio/x-wav" || lower === "audio/wave") return "audio/wav";
  if (lower === "audio/mp3") return "audio/mpeg";
  return lower;
}

export function lookupAllowedMime(raw: string): AllowedMimeSpec | null {
  const normalized = normalizeDeclaredMime(raw);
  return STUDIO_ALLOWED_MIMES[normalized] ?? null;
}

export interface SniffedMediaHeader {
  readonly detectedMime: string | null;
  readonly width: number | null;
  readonly height: number | null;
}

function readPngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function readGifDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 10) return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function readJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1]!;
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) continue;
    if (offset + 2 > buf.length) break;
    const len = buf.readUInt16BE(offset);
    if (len < 2 || offset + len > buf.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += len;
  }
  return null;
}

function readWebpDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30) return null;
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X" && buf.length >= 30) {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8 " && buf.length >= 30) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L" && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * Inspects container magic bytes from a bounded prefix buffer (up to 64 KiB)
 * to reject MIME spoofing and unsupported container brands (e.g., HEIC/AVIF/HTML).
 */
export function sniffMediaHeader(
  header: Buffer,
  declaredMime: string,
): SniffedMediaHeader {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    const dims = readPngDimensions(header);
    return {
      detectedMime: "image/png",
      width: dims?.width ?? null,
      height: dims?.height ?? null,
    };
  }

  // JPEG: FF D8 FF
  if (
    header.length >= 3 &&
    header[0] === 0xff &&
    header[1] === 0xd8 &&
    header[2] === 0xff
  ) {
    const dims = readJpegDimensions(header);
    return {
      detectedMime: "image/jpeg",
      width: dims?.width ?? null,
      height: dims?.height ?? null,
    };
  }

  // GIF87a / GIF89a
  if (
    header.length >= 6 &&
    (header.subarray(0, 6).toString("ascii") === "GIF87a" ||
      header.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    const dims = readGifDimensions(header);
    return {
      detectedMime: "image/gif",
      width: dims?.width ?? null,
      height: dims?.height ?? null,
    };
  }

  // RIFF....WEBP or RIFF....WAVE
  if (header.length >= 12 && header.subarray(0, 4).toString("ascii") === "RIFF") {
    const sub = header.subarray(8, 12).toString("ascii");
    if (sub === "WEBP") {
      const dims = readWebpDimensions(header);
      return {
        detectedMime: "image/webp",
        width: dims?.width ?? null,
        height: dims?.height ?? null,
      };
    }
    if (sub === "WAVE") {
      return { detectedMime: "audio/wav", width: null, height: null };
    }
  }

  // ISO Base Media (MP4 / QuickTime / M4A): validate explicit safe major brand!
  if (
    header.length >= 12 &&
    header.subarray(4, 8).toString("ascii") === "ftyp"
  ) {
    const majorBrand = header.subarray(8, 12).toString("ascii");
    if (ALLOWED_MOV_BRANDS.has(majorBrand)) {
      return { detectedMime: "video/quicktime", width: null, height: null };
    }
    if (ALLOWED_M4A_BRANDS.has(majorBrand)) {
      return { detectedMime: "audio/mp4", width: null, height: null };
    }
    if (ALLOWED_MP4_BRANDS.has(majorBrand)) {
      return { detectedMime: "video/mp4", width: null, height: null };
    }
    // Reject unknown/unsupported ISO BMFF brands such as heic, avif, mif1.
    return { detectedMime: null, width: null, height: null };
  }

  // WebM EBML: 1A 45 DF A3 AND DocType "webm" in header prefix
  if (
    header.length >= 16 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3 &&
    header.subarray(0, Math.min(header.length, 64)).includes(Buffer.from("webm", "ascii"))
  ) {
    return { detectedMime: "video/webm", width: null, height: null };
  }

  // PDF: %PDF-
  if (header.length >= 5 && header.subarray(0, 5).toString("ascii") === "%PDF-") {
    return { detectedMime: "application/pdf", width: null, height: null };
  }

  // MP3: ID3 or MPEG sync frame (FF FB / FF F3 / FF F2)
  if (
    (header.length >= 3 && header.subarray(0, 3).toString("ascii") === "ID3") ||
    (header.length >= 2 &&
      header[0] === 0xff &&
      (header[1] === 0xfb || header[1] === 0xf3 || header[1] === 0xf2))
  ) {
    return { detectedMime: "audio/mpeg", width: null, height: null };
  }

  // Plaintext caption formats (WebVTT / SRT)
  if (declaredMime === "text/vtt" || declaredMime === "application/x-subrip") {
    const text = header.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    if (/<script\b|<html\b|<svg\b|javascript:/i.test(text)) {
      return { detectedMime: null, width: null, height: null };
    }
    if (declaredMime === "text/vtt" && text.startsWith("WEBVTT")) {
      return { detectedMime: "text/vtt", width: null, height: null };
    }
    if (
      declaredMime === "application/x-subrip" &&
      /^\d+\r?\n\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}/.test(text)
    ) {
      return { detectedMime: "application/x-subrip", width: null, height: null };
    }
  }

  return { detectedMime: null, width: null, height: null };
}

export function isCompatibleSniffedMime(
  declaredMime: string,
  detectedMime: string | null,
): boolean {
  if (!detectedMime) return false;
  if (declaredMime === detectedMime) return true;
  if (
    (declaredMime === "video/quicktime" && detectedMime === "video/mp4") ||
    (declaredMime === "video/mp4" && detectedMime === "video/quicktime") ||
    (declaredMime === "audio/mp4" && detectedMime === "video/mp4")
  ) {
    return true;
  }
  return false;
}

export interface StreamVerificationResult {
  readonly byteSize: number;
  readonly sha256Hex: string;
  readonly detectedMime: string | null;
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * Streams an entire object with bounded memory (never buffers large videos in
 * RAM), captures the first 64 KiB for magic-byte & dimension sniffing, and
 * scans complete bounded caption files for active HTML/script markup.
 */
export async function verifyMediaStream(
  stream: ReadableStream<Uint8Array>,
  declaredMime: string,
  maxBytes: number,
): Promise<StreamVerificationResult> {
  const MAX_HEADER_BYTES = 65_536;
  const isCaption =
    declaredMime === "text/vtt" || declaredMime === "application/x-subrip";
  const headerChunks: Buffer[] = [];
  const captionChunks: Buffer[] = [];
  let headerBytes = 0;
  let totalBytes = 0;
  const hash = createHash("sha256");

  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error("Uploaded object exceeds maximum allowed byte size");
      }
      hash.update(value);
      if (headerBytes < MAX_HEADER_BYTES) {
        const take = Math.min(value.byteLength, MAX_HEADER_BYTES - headerBytes);
        headerChunks.push(Buffer.from(value.subarray(0, take)));
        headerBytes += take;
      }
      if (isCaption) {
        captionChunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }

  const header = Buffer.concat(headerChunks);
  const sniffed = sniffMediaHeader(header, declaredMime);
  if (isCaption && sniffed.detectedMime) {
    const fullText = Buffer.concat(captionChunks).toString("utf8");
    if (/<script\b|<html\b|<svg\b|javascript:/i.test(fullText)) {
      return {
        byteSize: totalBytes,
        sha256Hex: hash.digest("hex"),
        detectedMime: null,
        width: null,
        height: null,
      };
    }
  }
  return {
    byteSize: totalBytes,
    sha256Hex: hash.digest("hex"),
    detectedMime: sniffed.detectedMime,
    width: sniffed.width,
    height: sniffed.height,
  };
}
