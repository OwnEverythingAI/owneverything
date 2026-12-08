import { marked } from "marked";
import { RecordReference } from "@owneverything/contracts";

/** At most this many distinct targets are stored for one page. */
export const MAX_REFERENCES = 100;

export interface ReferenceTarget {
  module: string;
  type: string;
  id: string;
}

const base = "http://workspace.invalid";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Read one link target. Two workspace link shapes count:
 * - a host record link, `/<page>?recordModule=…&recordType=…&recordId=…`
 *   (ADR 0026), the address shown while a record panel is open;
 * - a Documents library link, `/documents?documentId=<uuid>`.
 * Relative paths and absolute `http(s)` URLs are read the same way; the host
 * part is not compared, because the server does not know every public origin.
 * Other schemes, protocol-relative URLs and malformed addresses are ignored.
 * A link is an address, not a grant: readers still need access to the target.
 */
export function referenceFromHref(href: string): ReferenceTarget | null {
  if (href.startsWith("//")) return null;
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const search = url.searchParams;
  if (search.has("recordModule") || search.has("recordType")) {
    const parsed = RecordReference.safeParse({
      module: search.get("recordModule"),
      type: search.get("recordType"),
      id: search.get("recordId"),
    });
    if (!parsed.success) return null;
    const { module, type, id } = parsed.data;
    return { module, type, id: uuid.test(id) ? id.toLowerCase() : id };
  }
  const documentId = search.get("documentId");
  if (url.pathname === "/documents" && documentId && uuid.test(documentId))
    return { module: "documents", type: "document", id: documentId.toLowerCase() };
  return null;
}

/**
 * Distinct record and document references in a page's Markdown, in order of
 * first appearance. Links inside code spans and code blocks are not links and
 * are ignored, as is a page's link to itself.
 */
export function extractReferences(
  markdown: string,
  selfId?: string,
): ReferenceTarget[] {
  const found = new Map<string, ReferenceTarget>();
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type !== "link" || found.size >= MAX_REFERENCES) return;
    const target = referenceFromHref(token.href);
    if (!target) return;
    if (
      target.module === "documents" &&
      target.type === "document" &&
      target.id === selfId?.toLowerCase()
    )
      return;
    found.set(`${target.module}\u0000${target.type}\u0000${target.id}`, target);
  });
  return [...found.values()];
}
