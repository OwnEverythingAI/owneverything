import { z } from "zod";
import {
  DocumentRecord,
  DocumentRevision,
  DocumentSpace,
} from "@owneverything/contracts";
export type Space = z.infer<typeof DocumentSpace>;
export type Doc = z.infer<typeof DocumentRecord> & { body: string };
export type Revision = z.infer<typeof DocumentRevision>;
export async function fileContent(file: File) {
  if (file.size > 5 * 1024 * 1024)
    throw new Error("Files must be at most 5 MiB");
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  return { fileName: file.name, data: btoa(binary) };
}
export function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export type Run = (work: () => Promise<void>) => Promise<void>;
export function fields(f: FormData) {
  return {
    title: String(f.get("title") ?? ""),
    folder: String(f.get("folder") ?? ""),
    companyId: f.get("companyId") || null,
    projectId: f.get("projectId") || null,
    ticketId: f.get("ticketId") || null,
  };
}
