import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type {
  InlineWebviewBounds,
  LocalModeStatus,
  OAuthFlowState,
  WorkspaceRouteTarget,
} from "../types.ts";

export interface AppViewportProps {
  readonly inTauri: boolean;
  readonly activeWorkspaceId: string;
  readonly localStatus: LocalModeStatus | null;
  readonly localStartBusy: boolean;
  readonly oauthFlow: OAuthFlowState | null;
  readonly activeAppRoute?: WorkspaceRouteTarget | null;
  readonly workspaceName?: string;
  readonly workspaceBaseUrl?: string | null;
  readonly inlineViewError?: string | null;
  readonly onBoundsChange: (bounds: InlineWebviewBounds | null) => void;
  readonly onLaunchOAuth: (bounds?: InlineWebviewBounds) => void;
  readonly onOpenOAuthInBrowser?: (url: string) => void;
  readonly onRetryOAuth?: (baseUrl: string, name?: string) => void;
  readonly onCancelOAuth: () => void;
  readonly onPasteTokenManually: (baseUrl: string, name?: string) => void;
  readonly onStartLocal: () => void;
  readonly onOpenMoveToCloud?: () => void;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly onRetryInlineView?: () => void;
  readonly onBackToApprovals?: () => void;
}

export function buildWorkspaceWebPath(
  route?: WorkspaceRouteTarget | null,
): string {
  if (!route) return "/";
  const normalizedModule =
    route.module === "docs" ? "documents" : route.module.trim() || "home";
  if (route.recordType && route.recordId) {
    if (normalizedModule === "documents" && route.recordType === "document") {
      return `/documents?documentId=${encodeURIComponent(route.recordId)}`;
    }
    if (normalizedModule === "approvals" && route.recordType === "approval") {
      return `/approvals?id=${encodeURIComponent(route.recordId)}`;
    }
    if (normalizedModule === "approvals" && route.recordType === "view") {
      return `/approvals?view=${encodeURIComponent(route.recordId)}`;
    }
    const params = new URLSearchParams({
      recordModule: normalizedModule,
      recordType: route.recordType,
      recordId: route.recordId,
    });
    return `/${normalizedModule}?${params.toString()}`;
  }
  return normalizedModule === "home" ? "/" : `/${normalizedModule}`;
}

export function buildWorkspaceExternalUrl(
  baseUrl: string | null | undefined,
  route?: WorkspaceRouteTarget | null,
): string | null {
  if (!baseUrl) return null;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:") return null;
    return `${parsed.origin}${buildWorkspaceWebPath(route)}`;
  } catch {
    return null;
  }
}

export function formatOAuthHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
}

export function isLocalWorkspaceRunning(
  localStatus: LocalModeStatus | null,
): boolean {
  return Boolean(localStatus?.pgRunning && localStatus?.nodeRunning);
}

function boundsEqual(
  a: InlineWebviewBounds | null,
  b: InlineWebviewBounds | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}

export function AppViewport({
  inTauri,
  activeWorkspaceId,
  localStatus,
  localStartBusy,
  oauthFlow,
  activeAppRoute = null,
  workspaceName,
  workspaceBaseUrl = null,
  inlineViewError = null,
  onBoundsChange,
  onLaunchOAuth,
  onOpenOAuthInBrowser,
  onRetryOAuth,
  onCancelOAuth,
  onPasteTokenManually,
  onStartLocal,
  onOpenMoveToCloud,
  onOpenExternalUrl,
  onRetryInlineView,
  onBackToApprovals,
}: AppViewportProps) {
  const webviewHostRef = useRef<HTMLDivElement | null>(null);
  const lastBoundsRef = useRef<InlineWebviewBounds | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const localRunning = isLocalWorkspaceRunning(localStatus);
  const showLocalLaunchCta =
    !oauthFlow && activeWorkspaceId === "local" && !localRunning;

  useEffect(() => {
    setCopiedLink(false);
    setCopyError(null);
  }, [oauthFlow?.flowId, oauthFlow?.authorizeUrl, oauthFlow?.status]);

  const measureAndReport = useCallback(() => {
    const el = webviewHostRef.current;
    if (!el) {
      if (lastBoundsRef.current !== null) {
        lastBoundsRef.current = null;
        onBoundsChange(null);
      }
      return null;
    }
    const rect = el.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (width < 1 || height < 1) {
      return null;
    }
    const next: InlineWebviewBounds = {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width,
      height,
    };
    if (!boundsEqual(lastBoundsRef.current, next)) {
      lastBoundsRef.current = next;
      onBoundsChange(next);
    }
    return next;
  }, [onBoundsChange]);

  useLayoutEffect(() => {
    const measured = measureAndReport();
    if (oauthFlow?.status === "preparing" && !oauthFlow.flowId) {
      onLaunchOAuth(measured ?? undefined);
    }
  }, [
    measureAndReport,
    oauthFlow?.status,
    oauthFlow?.flowId,
    oauthFlow?.baseUrl,
    showLocalLaunchCta,
    onLaunchOAuth,
  ]);

  useEffect(() => {
    const el = webviewHostRef.current;
    const handleResize = () => {
      measureAndReport();
    };

    let observer: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(handleResize);
      observer.observe(el);
    }
    window.addEventListener("resize", handleResize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", handleResize);
    };
  }, [measureAndReport]);

  useEffect(() => {
    return () => {
      lastBoundsRef.current = null;
      onBoundsChange(null);
    };
  }, [onBoundsChange]);

  const oauthHost = oauthFlow ? formatOAuthHost(oauthFlow.baseUrl) : "";
  const authorizeUrl = oauthFlow?.authorizeUrl ?? null;
  const targetWebPath = buildWorkspaceWebPath(activeAppRoute);
  const externalAppUrl = buildWorkspaceExternalUrl(
    workspaceBaseUrl,
    activeAppRoute,
  );
  const isApprovalsTarget = activeAppRoute?.module === "approvals";
  const showHandoffFallback =
    !oauthFlow &&
    !showLocalLaunchCta &&
    (Boolean(inlineViewError) || (!inTauri && isApprovalsTarget));

  async function handleCopySignInLink() {
    if (!authorizeUrl) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(authorizeUrl);
        setCopiedLink(true);
        setCopyError(null);
        return;
      }
      setCopiedLink(false);
      setCopyError(
        "Clipboard access is unavailable here. Use Open in browser or Paste token manually.",
      );
    } catch {
      setCopiedLink(false);
      setCopyError(
        "Could not copy sign-in link to clipboard. Use Open in browser or Paste token manually.",
      );
    }
  }

  return (
    <section className="app-viewport" aria-label="Workspace App">
      {!oauthFlow && onOpenMoveToCloud && inTauri &&
        (localStatus?.pendingCloudPairing || localStatus?.unconfirmedCloudImportUrl ||
          (activeWorkspaceId === "local" && localRunning && activeAppRoute?.module === "projects")) && (
        <div className="app-oauth-bar">
          <span className="muted">
            {localStatus?.pendingCloudPairing
              ? "Your import is complete. Sign in to open the Cloud workspace."
              : localStatus?.unconfirmedCloudImportUrl
              ? "Check whether your import finished before starting another move."
              : "This workspace is on your computer. Move it to Cloud to share projects."}
          </span>
          <button type="button" className="btn" onClick={onOpenMoveToCloud}>
            {localStatus?.pendingCloudPairing ? "Finish Cloud pairing" : localStatus?.unconfirmedCloudImportUrl ? "Check Cloud import" : "Bring in a teammate"}
          </button>
        </div>
      )}
      <div ref={webviewHostRef} className="app-webview-host">
        {oauthFlow ? (
          <div className="app-local-cta">
            <div
              className={`card app-oauth-card ${oauthFlow.status === "error" ? "recovery-card" : ""}`}
              role="status"
              aria-live="polite"
            >
              <div className="app-oauth-head">
                {oauthFlow.status !== "error" && (
                  <span className="spin" aria-hidden="true" />
                )}
                <div className="ct" style={{ margin: 0 }}>
                  {oauthFlow.status === "exchanging"
                    ? `Completing sign-in to ${oauthHost}…`
                    : oauthFlow.status === "error"
                      ? `Sign-in failed for ${oauthHost}`
                      : `Sign in to ${oauthHost}`}
                </div>
              </div>
              <p className="muted" style={{ marginTop: 8 }}>
                {oauthFlow.status === "error"
                  ? (oauthFlow.error ??
                    "Could not complete workspace sign-in. Retry sign-in or paste a Personal AI token.")
                  : oauthFlow.status === "exchanging"
                    ? "Finishing OAuth token exchange and opening your workspace…"
                    : "Your browser should open to finish signing in. Once you approve access, OwnEverything Desktop will sign in automatically."}
              </p>

              {copyError && (
                <p
                  className="muted"
                  role="alert"
                  style={{ color: "var(--danger)", marginTop: 6 }}
                >
                  {copyError}
                </p>
              )}

              <div className="acts" style={{ flexWrap: "wrap", gap: 8 }}>
                {oauthFlow.status === "error" ? (
                  <button
                    type="button"
                    className="btn p"
                    onClick={() =>
                      onRetryOAuth?.(oauthFlow.baseUrl, oauthFlow.name)
                    }
                  >
                    Retry sign-in
                  </button>
                ) : (
                  authorizeUrl && (
                    <>
                      <button
                        type="button"
                        className="btn p"
                        disabled={!inTauri}
                        onClick={() => onOpenOAuthInBrowser?.(authorizeUrl)}
                      >
                        Open in browser
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleCopySignInLink()}
                      >
                        {copiedLink ? "Copied sign-in link" : "Copy sign-in link"}
                      </button>
                    </>
                  )
                )}
                <button
                  type="button"
                  className="btn"
                  disabled={oauthFlow.status === "exchanging"}
                  onClick={() =>
                    onPasteTokenManually(oauthFlow.baseUrl, oauthFlow.name)
                  }
                >
                  Paste token manually
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={oauthFlow.status === "exchanging"}
                  onClick={onCancelOAuth}
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        ) : showLocalLaunchCta ? (
          <div className="app-local-cta">
            <div className="card app-local-card">
              <div className="ct">Local Workspace</div>
              <p className="muted">
                Launch the embedded PostgreSQL 17 server to use your private
                local workspace inline.
              </p>
              <div className="acts">
                <button
                  type="button"
                  className="btn p"
                  disabled={!inTauri || localStartBusy}
                  onClick={onStartLocal}
                >
                  {localStartBusy
                    ? "Starting Local Workspace..."
                    : "Launch Local Workspace"}
                </button>
              </div>
            </div>
          </div>
        ) : showHandoffFallback ? (
          <div className="app-local-cta">
            <div
              className={`card app-local-card ${inlineViewError ? "recovery-card" : ""}`}
            >
              <div className="ct">
                {isApprovalsTarget &&
                activeAppRoute?.recordType === "view" &&
                activeAppRoute.recordId === "policy"
                  ? "Workspace Approval Policy"
                  : isApprovalsTarget &&
                      activeAppRoute?.recordType === "approval"
                    ? "Resolve Approval in Workspace App"
                    : workspaceName
                      ? `Workspace App · ${workspaceName}`
                      : "Workspace App"}
              </div>
              <p
                className="muted"
                style={inlineViewError ? { color: "var(--danger)" } : undefined}
              >
                {inlineViewError
                  ? inlineViewError
                  : `Open ${targetWebPath} in your workspace web session to confirm with direct human authentication.`}
              </p>
              <div className="cmd">{targetWebPath}</div>
              <div className="acts" style={{ flexWrap: "wrap", gap: 8 }}>
                {externalAppUrl && onOpenExternalUrl && (
                  <button
                    type="button"
                    className="btn p"
                    onClick={() => onOpenExternalUrl(externalAppUrl)}
                  >
                    Open in browser
                  </button>
                )}
                {inlineViewError && onRetryInlineView && (
                  <button
                    type="button"
                    className="btn"
                    onClick={onRetryInlineView}
                  >
                    Retry
                  </button>
                )}
                {isApprovalsTarget && onBackToApprovals && (
                  <button
                    type="button"
                    className="btn"
                    onClick={onBackToApprovals}
                  >
                    Back to Approvals
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
