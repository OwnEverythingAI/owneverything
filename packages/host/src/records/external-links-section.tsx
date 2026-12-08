import { useEffect, useState, type CSSProperties } from "react";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { z } from "zod";
import {
  WorkspaceExternalLink,
  type ExternalLinkBadgeTone,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { LIVE_INVALIDATION_EVENT, type InvalidationHint } from "../live-sync.ts";
import { useActionClient } from "../use-action-client.ts";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_METADATA_VALUE_LENGTH = 80;
const WorkspaceExternalLinkList = z.array(WorkspaceExternalLink);

export interface ExternalLinkMetadataHighlight {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

/**
 * Strictly sanitizes external deep links rendered in record cards and navigation.
 * Only absolute `http:` and `https:` URLs with a non-empty host are allowed.
 */
export function sanitizeExternalDeepLinkUrl(
  url: string | null | undefined,
): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Maps an `ExternalLinkBadgeTone` to the host design system's `.label-chip`
 * modifier classes (ADR 0071).
 */
export function badgeToneClassName(
  tone: ExternalLinkBadgeTone | string | null | undefined,
): string {
  switch (tone) {
    case "info":
      return "label-chip label-blue";
    case "success":
      return "label-chip label-green";
    case "warning":
      return "label-chip label-yellow";
    case "danger":
      return "label-chip label-red";
    case "neutral":
    default:
      return "label-chip label-gray";
  }
}

function badgeToneStyle(
  tone: ExternalLinkBadgeTone | string | null | undefined,
): CSSProperties {
  switch (tone) {
    case "info":
      return {
        "--label": "var(--hue-blue)",
        background: "var(--selected)",
        color: "var(--accent)",
        borderColor: "transparent",
      } as CSSProperties;
    case "success":
      return {
        "--label": "var(--hue-green)",
        background: "var(--success-soft)",
        color: "var(--success)",
        borderColor: "transparent",
      } as CSSProperties;
    case "warning":
      return {
        "--label": "var(--hue-amber)",
        background: "var(--warn-soft)",
        color: "var(--warn)",
        borderColor: "transparent",
      } as CSSProperties;
    case "danger":
      return {
        "--label": "var(--hue-red)",
        background: "var(--danger-soft)",
        color: "var(--danger)",
        borderColor: "transparent",
      } as CSSProperties;
    case "neutral":
    default:
      return {
        "--label": "var(--hue-gray)",
        background: "var(--bg)",
        color: "var(--muted)",
        borderColor: "var(--border)",
      } as CSSProperties;
  }
}

function formatMetadataLabel(rawKey: string): string {
  const spaced = rawKey
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return "";
  const lower = spaced.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function formatScalarValue(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_METADATA_VALUE_LENGTH) {
      return `${trimmed.slice(0, MAX_METADATA_VALUE_LENGTH - 1).trimEnd()}…`;
    }
    return trimmed;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  return null;
}

/**
 * Extracts up to `maxEntries` scalar key-value highlights from external link
 * metadata for compact display on host-owned record cards.
 */
export function formatExternalLinkMetadata(
  metadata: Record<string, unknown> | null | undefined,
  maxEntries = 4,
): ExternalLinkMetadataHighlight[] {
  if (!metadata || typeof metadata !== "object" || maxEntries <= 0) {
    return [];
  }
  const highlights: ExternalLinkMetadataHighlight[] = [];
  for (const [key, rawValue] of Object.entries(metadata)) {
    if (highlights.length >= maxEntries) break;
    const label = formatMetadataLabel(key);
    if (!label) continue;
    const value = formatScalarValue(rawValue);
    if (value === null) continue;
    highlights.push({ key, label, value });
  }
  return highlights;
}

export interface ExternalLinksSectionProps {
  module: string;
  recordType: string;
  recordId: string;
  actions?: ActionClient | undefined;
  revision?: number | undefined;
}

/**
 * Pure presentation list of linked external record cards rendered natively by
 * the host without third-party UI JavaScript (ADR 0070).
 */
export function ExternalLinksCardList({
  links,
}: {
  links: readonly WorkspaceExternalLink[];
}) {
  if (links.length === 0) {
    return null;
  }

  return (
    <section
      className="workspace-record-section"
      aria-label="External links"
    >
      <h3>External links</h3>
      <ul
        style={{
          display: "grid",
          gap: "8px",
          margin: 0,
          padding: 0,
          listStyle: "none",
        }}
      >
        {links.map((link) => {
          const appBadge = link.externalAppSlug?.trim() || link.externalType;
          const status = link.status?.trim() || null;
          const safeUrl = sanitizeExternalDeepLinkUrl(link.deepLinkUrl);
          const highlights = formatExternalLinkMetadata(link.metadata, 4);
          const heading = link.title.trim() || link.externalId;

          return (
            <li
              key={link.id}
              style={{
                display: "grid",
                gap: "8px",
                padding: "10px 12px",
                border: "1px solid var(--border)",
                borderRadius: "var(--r-lg)",
                background: "var(--card)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: "6px",
                    minWidth: 0,
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      height: "20px",
                      padding: "0 6px",
                      borderRadius: "var(--r-sm)",
                      background: "var(--hover)",
                      color: "var(--muted)",
                      fontSize: "var(--text-xs)",
                      fontWeight: 500,
                      lineHeight: 1,
                    }}
                  >
                    {appBadge}
                  </span>
                  {status && (
                    <span
                      className={badgeToneClassName(link.badgeTone)}
                      style={badgeToneStyle(link.badgeTone)}
                    >
                      {status}
                    </span>
                  )}
                </div>
                {safeUrl && (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Open ${heading} in ${appBadge}`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      color: "var(--accent)",
                      fontSize: "var(--text-sm)",
                      fontWeight: 500,
                      whiteSpace: "nowrap",
                    }}
                  >
                    Open
                    <ArrowSquareOut size={14} aria-hidden="true" />
                  </a>
                )}
              </div>

              <div
                style={{
                  color: "var(--text)",
                  fontSize: "var(--text-base)",
                  fontWeight: 500,
                  lineHeight: 1.4,
                  overflowWrap: "anywhere",
                }}
              >
                {heading}
              </div>

              {highlights.length > 0 && (
                <dl
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                    gap: "6px 12px",
                    margin: 0,
                    paddingTop: "8px",
                    borderTop: "1px solid var(--border)",
                  }}
                >
                  {highlights.map((entry) => (
                    <div key={entry.key} style={{ minWidth: 0 }}>
                      <dt
                        style={{
                          color: "var(--faint)",
                          fontSize: "var(--text-xs)",
                          fontWeight: 500,
                          lineHeight: 1.3,
                        }}
                      >
                        {entry.label}
                      </dt>
                      <dd
                        title={entry.value}
                        style={{
                          margin: "1px 0 0",
                          color: "var(--muted)",
                          fontSize: "var(--text-sm)",
                          lineHeight: 1.4,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {entry.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ExternalLinksSectionContent({
  module,
  recordType,
  recordId,
  actions,
  revision = 0,
}: ExternalLinksSectionProps) {
  const [links, setLinks] = useState<WorkspaceExternalLink[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<InvalidationHint | undefined>).detail;
      if (
        !detail ||
        detail.module === "workspace" ||
        (detail.module === module && detail.id === recordId)
      ) {
        setRefreshTick((value) => value + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, [module, recordId]);

  useEffect(() => {
    setLinks([]);
    if (!actions || !actions.permissions.includes("connection:read")) {
      return;
    }
    let active = true;
    actions
      .execute("workspace.externalLink.list", {
        module,
        recordType,
        recordId,
      })
      .then((result) => {
        if (!active) return;
        const parsed = WorkspaceExternalLinkList.safeParse(result);
        setLinks(parsed.success ? parsed.data : []);
      })
      .catch(() => {
        if (active) setLinks([]);
      });
    return () => {
      active = false;
    };
  }, [actions, module, recordType, recordId, revision, refreshTick]);

  return <ExternalLinksCardList links={links} />;
}

function ConnectedExternalLinksSection(
  props: Omit<ExternalLinksSectionProps, "actions">,
) {
  const actions = useActionClient();
  return <ExternalLinksSectionContent {...props} actions={actions} />;
}

/**
 * Host-owned record section rendering `workspace_external_links` cards across
 * all workspace record views without executing third-party UI JavaScript (ADR 0070).
 */
export function ExternalLinksSection(props: ExternalLinksSectionProps) {
  if (Object.prototype.hasOwnProperty.call(props, "actions")) {
    return <ExternalLinksSectionContent {...props} />;
  }
  return (
    <ConnectedExternalLinksSection
      module={props.module}
      recordType={props.recordType}
      recordId={props.recordId}
      revision={props.revision}
    />
  );
}
