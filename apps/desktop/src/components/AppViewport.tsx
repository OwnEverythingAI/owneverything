import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type {
  InlineWebviewBounds,
  LocalModeStatus,
  OAuthFlowState,
} from "../types.ts";

export interface AppViewportProps {
  readonly inTauri: boolean;
  readonly activeWorkspaceId: string;
  readonly localStatus: LocalModeStatus | null;
  readonly localStartBusy: boolean;
  readonly oauthFlow: OAuthFlowState | null;
  readonly onBoundsChange: (bounds: InlineWebviewBounds | null) => void;
  readonly onLaunchOAuth: (bounds: InlineWebviewBounds) => void;
  readonly onCancelOAuth: () => void;
  readonly onPasteTokenManually: (baseUrl: string, name?: string) => void;
  readonly onStartLocal: () => void;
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
  onBoundsChange,
  onLaunchOAuth,
  onCancelOAuth,
  onPasteTokenManually,
  onStartLocal,
}: AppViewportProps) {
  const webviewHostRef = useRef<HTMLDivElement | null>(null);
  const lastBoundsRef = useRef<InlineWebviewBounds | null>(null);
  const localRunning = isLocalWorkspaceRunning(localStatus);
  const showLocalLaunchCta =
    !oauthFlow && activeWorkspaceId === "local" && !localRunning;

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
    if (
      measured &&
      oauthFlow?.status === "preparing" &&
      !oauthFlow.flowId
    ) {
      onLaunchOAuth(measured);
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
      const measured = measureAndReport();
      if (
        measured &&
        oauthFlow?.status === "preparing" &&
        !oauthFlow.flowId
      ) {
        onLaunchOAuth(measured);
      }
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
  }, [measureAndReport, oauthFlow?.status, oauthFlow?.flowId, onLaunchOAuth]);

  useEffect(() => {
    return () => {
      lastBoundsRef.current = null;
      onBoundsChange(null);
    };
  }, [onBoundsChange]);

  const oauthHost = oauthFlow ? formatOAuthHost(oauthFlow.baseUrl) : "";
  const oauthStatusLabel = oauthFlow
    ? oauthFlow.status === "exchanging"
      ? `Completing sign-in to ${oauthHost}...`
      : oauthFlow.status === "error"
        ? (oauthFlow.error ?? `Sign-in failed for ${oauthHost}`)
        : `Signing in to ${oauthHost}...`
    : "";

  return (
    <section className="app-viewport" aria-label="Workspace App">
      {oauthFlow && (
        <div
          className={`app-oauth-bar ${oauthFlow.status === "error" ? "err" : ""}`}
          role="status"
          aria-live="polite"
        >
          <div className="app-oauth-status">
            {oauthFlow.status !== "error" && (
              <span className="spin" aria-hidden="true" />
            )}
            <span className="app-oauth-text">{oauthStatusLabel}</span>
          </div>
          <div className="app-oauth-actions">
            <button
              type="button"
              className="btn small"
              onClick={() =>
                onPasteTokenManually(oauthFlow.baseUrl, oauthFlow.name)
              }
            >
              Paste token manually
            </button>
            <button
              type="button"
              className="btn small"
              onClick={onCancelOAuth}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div ref={webviewHostRef} className="app-webview-host">
        {showLocalLaunchCta && (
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
        )}
      </div>
    </section>
  );
}
