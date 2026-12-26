import { useState } from "react";
import {
  formatSecretStorageBackendLabel,
  type LegacyImportResult,
  type LocalModeStatus,
  type SecretStorageRecoveryResetResult,
} from "./types.ts";

export interface LocalOnboardingProps {
  readonly inTauri: boolean;
  readonly busy: boolean;
  readonly status: LocalModeStatus | null;
  readonly importBusy?: boolean;
  readonly resetBusy?: boolean;
  readonly onStartLocal: () => Promise<void>;
  readonly onStopLocal: () => Promise<void>;
  readonly onOpenLocalWindow: () => Promise<void>;
  readonly onOpenPairForm: () => void;
  readonly onOpenMoveToCloud: () => void;
  readonly onImportLegacyKeychain?: () => Promise<LegacyImportResult | void>;
  readonly onResetSecretStorageRecovery?: (
    confirm: boolean,
  ) => Promise<SecretStorageRecoveryResetResult | void>;
}

export function LocalOnboarding({
  inTauri,
  busy,
  status,
  importBusy = false,
  resetBusy = false,
  onStartLocal,
  onStopLocal,
  onOpenLocalWindow,
  onOpenPairForm,
  onOpenMoveToCloud,
  onImportLegacyKeychain,
  onResetSecretStorageRecovery,
}: LocalOnboardingProps) {
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);

  const isRunning = Boolean(status?.pgRunning && status?.nodeRunning);
  const localOrigin = status?.localOrigin ?? null;
  const mcpUrl =
    status?.mcpUrl ?? (localOrigin ? `${localOrigin}/api/mcp` : null);

  const storageBackendLabel = formatSecretStorageBackendLabel(
    status?.secretStorageBackend,
  );
  const inferredRecoveryRequired =
    status?.secretStorageState === "recovery_required" ||
    Boolean(status?.initialized && !status?.hasLocalKeys);
  const storageUnavailable = status?.secretStorageState === "unavailable";
  const storageBlocked = inferredRecoveryRequired || storageUnavailable;
  const vaultBadgeClass = storageBlocked
    ? "danger"
    : status?.hasLocalKeys
      ? "ok"
      : "";
  const vaultBadgeStatus = storageUnavailable
    ? "Unavailable"
    : inferredRecoveryRequired
      ? "Recovery required"
      : status?.hasLocalKeys
        ? "Ready"
        : "Will Provision";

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

  async function handleImportLegacy() {
    if (!onImportLegacyKeychain) return;
    setRecoveryError(null);
    setRecoveryNotice(null);
    try {
      const res = await onImportLegacyKeychain();
      if (res) {
        setRecoveryNotice(
          res.importedKeys > 0
            ? `Imported ${res.importedKeys} secret${res.importedKeys === 1 ? "" : "s"} into ${storageBackendLabel} (${res.skippedExisting} already present).`
            : "No new legacy macOS Keychain secrets were found to import.",
        );
      }
    } catch (err) {
      setRecoveryError(
        err instanceof Error
          ? err.message
          : "Failed to import legacy macOS Keychain secrets.",
      );
    }
  }

  async function handleConfirmReset() {
    if (!onResetSecretStorageRecovery) return;
    setRecoveryError(null);
    setRecoveryNotice(null);
    try {
      const res = await onResetSecretStorageRecovery(true);
      setConfirmResetOpen(false);
      if (res) {
        setRecoveryNotice(res.message);
      }
    } catch (err) {
      setRecoveryError(
        err instanceof Error
          ? err.message
          : "Failed to reset secret storage recovery state.",
      );
    }
  }

  return (
    <div className="card">
      <div className="actions-inline" style={{ justifyContent: "space-between", marginBottom: 10 }}>
        <div>
          <h2 style={{ margin: 0 }}>Local Workspace (Embedded PostgreSQL 17)</h2>
          <div className="muted">
            Run OwnEverything privately on this device with zero cloud account
            required. Move an eligible workspace to Cloud when you need to work together.
          </div>
        </div>
        <span className={`badge ${isRunning ? "ok" : storageBlocked ? "danger" : "warn"}`}>
          {isRunning
            ? "Running Locally"
            : storageBlocked
              ? "Recovery Required"
              : status?.initialized
                ? "Stopped"
                : "Ready to Initialize"}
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
            <span
              className={`badge ${vaultBadgeClass}`}
              title={`Secret storage backend: ${storageBackendLabel}`}
            >
              {storageBackendLabel}: {vaultBadgeStatus}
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

      {storageBlocked && (
        <div className="banner error" role="alert" style={{ marginTop: 12 }}>
          <div>
            <strong>Secret Storage Recovery Required:</strong>{" "}
            {status?.secretStorageMessage ??
              `Local Mode secrets are missing or unavailable in ${storageBackendLabel}.`}
          </div>
          <div className="muted" style={{ marginTop: 6 }}>
            Importing reads your legacy macOS Keychain items without deleting them.
            macOS may prompt for your login password once or once per legacy item.
          </div>
          <div className="actions-inline" style={{ marginTop: 10 }}>
            {onImportLegacyKeychain && !storageUnavailable && (
              <button
                type="button"
                className="primary"
                disabled={!inTauri || busy || importBusy || resetBusy}
                onClick={() => void handleImportLegacy()}
              >
                {importBusy
                  ? "Importing Legacy Keychain Secrets..."
                  : "Import Existing Keychain Secrets"}
              </button>
            )}
            {onResetSecretStorageRecovery && !confirmResetOpen && (
              <button
                type="button"
                disabled={!inTauri || busy || importBusy || resetBusy || isRunning}
                onClick={() => setConfirmResetOpen(true)}
              >
                Reset Secret Storage Recovery...
              </button>
            )}
          </div>
          {confirmResetOpen && onResetSecretStorageRecovery && (
            <div style={{ marginTop: 10 }}>
              <div className="muted" style={{ marginBottom: 8 }}>
                Resetting clears the saved secret storage backend pin so this build can
                start fresh (existing paired tokens and BYOK keys will need to be re-entered
                or re-imported). Your local PostgreSQL data directory is never deleted.
              </div>
              <div className="actions-inline">
                <button
                  type="button"
                  className="danger"
                  disabled={!inTauri || resetBusy}
                  onClick={() => void handleConfirmReset()}
                >
                  {resetBusy ? "Resetting..." : "Confirm Reset & Start Fresh"}
                </button>
                <button
                  type="button"
                  disabled={resetBusy}
                  onClick={() => setConfirmResetOpen(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {recoveryNotice && (
        <div className="banner" role="status" style={{ marginTop: 10 }}>
          {recoveryNotice}
        </div>
      )}
      {recoveryError && (
        <div className="banner error" role="alert" style={{ marginTop: 10 }}>
          {recoveryError}
        </div>
      )}

      <div className="actions-inline" style={{ marginTop: 14 }}>
        {!isRunning ? (
          <button
            type="button"
            className="primary"
            disabled={!inTauri || busy || storageBlocked}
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
          disabled={!inTauri || busy || (!status?.pendingCloudPairing && !status?.unconfirmedCloudImportUrl && (!status?.initialized || storageBlocked))}
          onClick={onOpenMoveToCloud}
          title={
            status?.pendingCloudPairing || status?.unconfirmedCloudImportUrl
              ? "Sign in to the imported workspace without uploading again"
              : status?.initialized
              ? "Migrate local PostgreSQL 17 data and secrets to OwnEverything Cloud"
              : "Initialize Local Mode first before migrating to Cloud"
          }
        >
          {status?.pendingCloudPairing ? "Finish Cloud pairing" : status?.unconfirmedCloudImportUrl ? "Check Cloud import" : "Bring in a teammate"}
        </button>

        <button type="button" onClick={onOpenPairForm}>
          Pair Existing Cloud Workspace
        </button>

        {onImportLegacyKeychain && !storageBlocked && (
          <button
            type="button"
            disabled={!inTauri || busy || importBusy}
            onClick={() => void handleImportLegacy()}
            title="Read legacy macOS Keychain secrets into the current vault without deleting the originals"
          >
            {importBusy ? "Importing..." : "Import Legacy Keychain..."}
          </button>
        )}
      </div>
    </div>
  );
}
