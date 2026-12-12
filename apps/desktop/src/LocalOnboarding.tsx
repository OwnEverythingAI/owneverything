import { useState } from "react";
import type { LocalModeStatus } from "./types.ts";

export interface LocalOnboardingProps {
  readonly inTauri: boolean;
  readonly busy: boolean;
  readonly status: LocalModeStatus | null;
  readonly onStartLocal: () => Promise<void>;
  readonly onStopLocal: () => Promise<void>;
  readonly onOpenLocalWindow: () => Promise<void>;
  readonly onOpenPairForm: () => void;
  readonly onOpenMoveToCloud: () => void;
}

export function LocalOnboarding({
  inTauri,
  busy,
  status,
  onStartLocal,
  onStopLocal,
  onOpenLocalWindow,
  onOpenPairForm,
  onOpenMoveToCloud,
}: LocalOnboardingProps) {
  const [copiedMcp, setCopiedMcp] = useState(false);

  const isRunning = Boolean(status?.pgRunning && status?.nodeRunning);
  const localOrigin = status?.localOrigin ?? null;
  const mcpUrl =
    status?.mcpUrl ?? (localOrigin ? `${localOrigin}/api/mcp` : null);

  async function handleCopyMcp() {
    if (!mcpUrl || typeof navigator === "undefined" || !navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setCopiedMcp(true);
      setTimeout(() => setCopiedMcp(false), 2000);
    } catch {
      // Clipboard access may be unavailable in restricted contexts.
    }
  }

  return (
    <div className="card">
      <div className="actions-inline" style={{ justifyContent: "space-between", marginBottom: 10 }}>
        <div>
          <h2 style={{ margin: 0 }}>Local Workspace (Embedded PostgreSQL 17)</h2>
          <div className="muted">
            Run OwnEverything privately on this device with zero cloud account
            required. Move to Cloud anytime with end-to-end key re-encryption.
          </div>
        </div>
        <span className={`badge ${isRunning ? "ok" : "warn"}`}>
          {isRunning ? "Running Locally" : status?.initialized ? "Stopped" : "Ready to Initialize"}
        </span>
      </div>

      <div className="onboarding-grid">
        <div className="endpoint-box">
          <div className="field-label">Database &amp; Runtime</div>
          <div className="actions-inline">
            <span className={`badge ${status?.pgRunning ? "ok" : ""}`}>
              PG 17: {status?.pgRunning ? `127.0.0.1:${status.pgPort ?? "?"}` : "Stopped"}
            </span>
            <span className={`badge ${status?.nodeRunning ? "ok" : ""}`}>
              Server: {status?.nodeRunning ? "Listening" : "Stopped"}
            </span>
            <span className={`badge ${status?.hasLocalKeys ? "ok" : ""}`}>
              Keychain: {status?.hasLocalKeys ? "Ready" : "Will Provision"}
            </span>
          </div>
          {status?.dataDir && (
            <div className="muted mono" title={status.dataDir}>
              Data: {status.dataDir}
            </div>
          )}
        </div>

        <div className="endpoint-box">
          <div className="field-label">Local Origin &amp; MCP Endpoint</div>
          {localOrigin ? (
            <>
              <div className="mono">{localOrigin}</div>
              {mcpUrl && (
                <div className="actions-inline">
                  <code className="mono">{mcpUrl}</code>
                  <button
                    type="button"
                    className="small"
                    onClick={() => void handleCopyMcp()}
                  >
                    {copiedMcp ? "Copied" : "Copy MCP URL"}
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="muted">
              Start Local Mode to bind an ephemeral <code>127.0.0.1</code> port
              and expose the local MCP endpoint.
            </div>
          )}
        </div>
      </div>

      <div className="actions-inline" style={{ marginTop: 14 }}>
        {!isRunning ? (
          <button
            type="button"
            className="primary"
            disabled={!inTauri || busy}
            onClick={() => void onStartLocal()}
          >
            {busy ? "Starting Local Workspace..." : "Launch Local Workspace"}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="primary"
              disabled={!inTauri || busy}
              onClick={() => void onOpenLocalWindow()}
            >
              Open Local Web App
            </button>
            <button
              type="button"
              disabled={!inTauri || busy}
              onClick={() => void onStopLocal()}
            >
              Stop Local Server
            </button>
          </>
        )}

        <button
          type="button"
          disabled={!inTauri || busy || !status?.initialized}
          onClick={onOpenMoveToCloud}
          title={
            status?.initialized
              ? "Migrate local PostgreSQL 17 data and secrets to OwnEverything Cloud"
              : "Initialize Local Mode first before migrating to Cloud"
          }
        >
          Move to Cloud...
        </button>

        <button type="button" onClick={onOpenPairForm}>
          Pair Existing Cloud Workspace
        </button>
      </div>
    </div>
  );
}
