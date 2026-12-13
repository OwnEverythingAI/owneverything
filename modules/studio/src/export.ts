import {
  ExportStudioDraftResult,
  type StudioChannel,
  type StudioDraftRecord,
  type StudioExportFormat,
} from "@owneverything/contracts";

const EXTENSION_BY_FORMAT: Record<StudioExportFormat, string> = {
  markdown: "md",
  json: "json",
  channel_text: "txt",
};

const MIME_BY_FORMAT: Record<StudioExportFormat, string> = {
  markdown: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8",
  channel_text: "text/plain; charset=utf-8",
};

export function buildExportFilename(
  title: string,
  channel: StudioChannel,
  format: StudioExportFormat,
): string {
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^\.+/, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");

  const stem = cleaned || "draft";
  const ext = EXTENSION_BY_FORMAT[format];
  return `${stem}.${channel}.${ext}`;
}

function wrapParagraphForThread(
  paragraph: string,
  getBudget: (chunkIndex1Based: number) => number,
  startIndex1Based: number,
): string[] {
  const words = paragraph.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const chunks: string[] = [];
  let current = "";

  for (const word of words) {
    let budget = getBudget(startIndex1Based + chunks.length);
    if (current.length > 0 && current.length + 1 + word.length <= budget) {
      current = `${current} ${word}`;
      continue;
    }

    if (current.length > 0) {
      chunks.push(current);
      current = "";
      budget = getBudget(startIndex1Based + chunks.length);
    }

    if (word.length <= budget) {
      current = word;
      continue;
    }

    let offset = 0;
    while (offset < word.length) {
      const sliceBudget = getBudget(startIndex1Based + chunks.length);
      const slice = word.slice(offset, offset + sliceBudget);
      offset += slice.length;
      if (offset < word.length) {
        chunks.push(slice);
      } else {
        current = slice;
      }
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

export function splitXThreadParts(
  input: string | readonly string[],
  maxChars = 280,
): string[] {
  const rawSegments = typeof input === "string" ? [input] : input;
  const paragraphs = rawSegments
    .flatMap((segment) => segment.split(/\r?\n\s*\r?\n/))
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (paragraphs.length === 0) return [];

  let estimatedTotal = Math.max(1, paragraphs.length);
  for (let pass = 0; pass < 16; pass++) {
    const bodies: string[] = [];
    for (const paragraph of paragraphs) {
      const wrapped = wrapParagraphForThread(
        paragraph,
        (chunkIndex) => {
          const prefixLen = `${chunkIndex}/${estimatedTotal} `.length;
          const budget = maxChars - prefixLen;
          if (budget < 1) {
            throw new Error(
              `maxChars (${maxChars}) is too small for thread prefix`,
            );
          }
          return budget;
        },
        bodies.length + 1,
      );
      bodies.push(...wrapped);
    }

    const actualTotal = bodies.length;
    if (actualTotal === 0) return [];
    if (actualTotal === estimatedTotal) {
      return bodies.map((body, idx) => `${idx + 1}/${actualTotal} ${body}`);
    }
    estimatedTotal = actualTotal;
  }

  throw new Error("Failed to converge X thread chunk count");
}

function formatHashtags(tags: readonly string[]): string | null {
  const normalized = tags
    .map((tag) => tag.trim())
    .filter(Boolean)
    .map((tag) => (tag.startsWith("#") ? tag : `#${tag}`));
  return normalized.length > 0 ? normalized.join(" ") : null;
}

function collectTextSegments(draft: StudioDraftRecord): string[] {
  const segments: string[] = [];
  if (draft.bodyJson.hook?.trim()) {
    segments.push(draft.bodyJson.hook.trim());
  }
  const sections = draft.bodyJson.sections
    .map((s) => s.trim())
    .filter(Boolean);
  if (sections.length > 0) {
    segments.push(...sections);
  } else if (draft.bodyText.trim()) {
    segments.push(draft.bodyText.trim());
  }
  if (draft.bodyJson.cta?.trim()) {
    segments.push(draft.bodyJson.cta.trim());
  }
  if (draft.utmUrl?.trim()) {
    segments.push(draft.utmUrl.trim());
  }
  const hashtags = formatHashtags(draft.bodyJson.hashtags);
  if (hashtags) {
    segments.push(hashtags);
  }
  if (segments.length === 0 && draft.title.trim()) {
    segments.push(draft.title.trim());
  }
  return segments;
}

function renderMarkdownExport(draft: StudioDraftRecord): string {
  const lines: string[] = [`# ${draft.title}`, ""];
  lines.push(`- Channel: ${draft.channel}`);
  lines.push(`- Format: ${draft.format}`);
  lines.push(`- Status: ${draft.status}`);
  lines.push(`- Time zone: ${draft.timeZone}`);
  if (draft.scheduledFor) {
    lines.push(`- Scheduled for: ${draft.scheduledFor}`);
  }
  if (draft.campaignId) {
    lines.push(`- Campaign ID: ${draft.campaignId}`);
  }
  if (draft.utmUrl) {
    lines.push(`- UTM URL: ${draft.utmUrl}`);
  }

  if (draft.memoryRefs.length > 0) {
    lines.push("", "## Memory References", "");
    for (const ref of draft.memoryRefs) {
      const singleLineExcerpt = ref.excerpt.replace(/\s+/g, " ").trim();
      lines.push(
        singleLineExcerpt
          ? `- [${ref.kind}] ${ref.title} (v${ref.version}): ${singleLineExcerpt}`
          : `- [${ref.kind}] ${ref.title} (v${ref.version})`,
      );
    }
  }

  const bodySegments = collectTextSegments(draft);
  if (bodySegments.length > 0) {
    lines.push("", "## Content", "", ...bodySegments.flatMap((s) => [s, ""]));
    if (lines[lines.length - 1] === "") lines.pop();
  }

  if (draft.bodyJson.notes?.trim()) {
    lines.push("", "## Notes", "", draft.bodyJson.notes.trim());
  }

  return lines.join("\n");
}

function renderJsonExport(draft: StudioDraftRecord): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      id: draft.id,
      campaignId: draft.campaignId,
      channel: draft.channel,
      format: draft.format,
      status: draft.status,
      title: draft.title,
      bodyText: draft.bodyText,
      bodyJson: draft.bodyJson,
      utmLinkId: draft.utmLinkId,
      utmUrl: draft.utmUrl,
      scheduledFor: draft.scheduledFor,
      timeZone: draft.timeZone,
      memoryRefs: draft.memoryRefs,
      version: draft.version,
    },
    null,
    2,
  );
}

export function exportDraft(
  draft: StudioDraftRecord,
  format: StudioExportFormat,
): ExportStudioDraftResult {
  const filename = buildExportFilename(draft.title, draft.channel, format);
  const mimeType = MIME_BY_FORMAT[format];

  let content: string;
  let threadParts: string[] | undefined;

  if (format === "markdown") {
    content = renderMarkdownExport(draft);
  } else if (format === "json") {
    content = renderJsonExport(draft);
  } else {
    const segments = collectTextSegments(draft);
    if (draft.channel === "x" && draft.format === "thread") {
      threadParts = splitXThreadParts(segments, 280);
      content = threadParts.join("\n\n");
    } else {
      content = segments.join("\n\n");
    }
  }

  return ExportStudioDraftResult.parse({
    draftId: draft.id,
    channel: draft.channel,
    format,
    filename,
    mimeType,
    content,
    characterCount: content.length,
    ...(threadParts !== undefined ? { threadParts } : {}),
    status: draft.status,
    version: draft.version,
  });
}
