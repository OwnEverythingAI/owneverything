import { AccessError } from "@owneverything/core/auth";
import { actionErrorResponse } from "./http.ts";
import type { Workspace } from "./workspace.ts";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INLINE_RASTER_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

function sanitizeAsciiFilename(fileName: string): string {
  const cleaned = fileName
    .replace(/[\x00-\x1f\x7f"\\/;]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim();
  return cleaned || "file";
}

function encodeRfc5987Filename(fileName: string): string {
  return encodeURIComponent(fileName).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function resolveDownloadMeta(fileName: string): {
  contentType: string;
  disposition: "inline" | "attachment";
} {
  const dot = fileName.lastIndexOf(".");
  if (dot > 0 && dot < fileName.length - 1) {
    const ext = fileName.slice(dot + 1).toLowerCase();
    const mime = INLINE_RASTER_MIME[ext];
    if (mime) {
      return { contentType: mime, disposition: "inline" };
    }
  }
  return {
    contentType: "application/octet-stream",
    disposition: "attachment",
  };
}

export async function handleDocumentFileGet(
  request: Request,
  workspace: Workspace,
  id: string,
): Promise<Response> {
  try {
    if (!workspace) {
      throw new AccessError(404, "Persistence is disabled in demo mode");
    }
    const origin = request.headers.get("origin");
    if (
      origin !== null &&
      origin !== new URL(workspace.config.baseURL).origin
    ) {
      throw new AccessError(403, "Untrusted request origin");
    }
    const principal = await workspace.principal(request.headers);
    if (!UUID_RE.test(id)) {
      throw new AccessError(400, "Invalid document file ID");
    }

    const doc = (await workspace.platform.runtime.execute(
      "documents.document.get",
      { id },
      principal,
    )) as { id: string; kind: "page" | "file"; version: number };

    if (doc.kind !== "file") {
      throw new AccessError(400, "Document is not a file");
    }

    const downloaded = (await workspace.platform.runtime.execute(
      "documents.file.download",
      { id: doc.id, version: doc.version },
      principal,
    )) as { fileName: string; data: string };

    const bytes = Buffer.from(downloaded.data, "base64");
    const { contentType, disposition } = resolveDownloadMeta(
      downloaded.fileName,
    );
    const asciiFallback = sanitizeAsciiFilename(downloaded.fileName);
    const encodedName = encodeRfc5987Filename(downloaded.fileName);

    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    return actionErrorResponse(error);
  }
}
