import { useEffect, useState } from "react";
import { desktopIpc } from "./ipc.ts";
import {
  formatSecretStorageBackendLabel,
  type MigrateLocalToCloudResponse,
  type MigrationProgressEvent,
  type SecretStorageBackendKind,
} from "./types.ts";

export interface MoveToCloudModalProps {
  readonly open: boolean;
  readonly inTauri: boolean;
  readonly secretStorageBackend?: SecretStorageBackendKind;
  readonly onClose: () => void;
  readonly onCompleted: (result: MigrateLocalToCloudResponse) => Promise<void>;
}

const MIGRATION_STEPS = [
  { id: "prepare", label: "1. Stop Local Mode server & prepare cloud target" },
  { id: "staging", label: "2. Local staging remap & secret re-encryption" },
  { id: "upload", label: "3. Upload custom PostgreSQL archive" },
  { id: "handoff", label: "4. Sign in & switch Desktop to Paired Mode" },
] as const;

export function MoveToCloudModal({
  open,
  inTauri,
  secretStorageBackend,
  onClose,
  onCompleted,
}: MoveToCloudModalProps) {
  const storageLabel = formatSecretStorageBackendLabel(secretStorageBackend);
  const [cloudApiUrl, setCloudApiUrl] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [cloudAuthToken, setCloudAuthToken] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [ownerPassword, setOwnerPassword] = useState("");

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<MigrationProgressEvent | null>(null);
  const [completed, setCompleted] =
    useState<MigrateLocalToCloudResponse | null>(null);

  useEffect(() => {
    if (!open || !inTauri) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void desktopIpc
      .listen<MigrationProgressEvent>(
        "desktop://migration-progress",
        (payload) => {
          if (active) setProgress(payload);
        },
      )
      .then((fn) => {
        if (!active) fn();
        else unlisten = fn;
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [inTauri, open]);

  if (!open) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const api = cloudApiUrl.trim();
    const wsId = workspaceId.trim();
    const token = cloudAuthToken.trim();
    const email = ownerEmail.trim();
    const password = ownerPassword;
    const name = workspaceName.trim();
    if (!api || !wsId || !token || !email || !password) return;

    setRunning(true);
    setError(null);
    setCompleted(null);
    setProgress({
      step: "prepare",
      message: "Preparing Cloud workspace import target...",
    });

    // Clear sensitive inputs from React state immediately before IPC dispatch.
    setCloudAuthToken("");
    setOwnerPassword("");

    try {
      const result = await desktopIpc.migrateLocalToCloud({
        cloudApiUrl: api,
        workspaceId: wsId,
        cloudAuthToken: token,
        ownerEmail: email,
        ownerPassword: password,
        ...(name ? { workspaceName: name } : {}),
      });
      setCompleted(result);
      await onCompleted(result);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Local-to-Cloud migration failed",
      );
    } finally {
      setRunning(false);
    }
  }

  const currentStepIdx = progress
    ? MIGRATION_STEPS.findIndex((s) => s.id === progress.step)
    : -1;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="move-to-cloud-title"
    >
      <div className="modal-card">
        <div
          className="actions-inline"
          style={{ justifyContent: "space-between", marginBottom: 8 }}
        >
          <h2 id="move-to-cloud-title" style={{ margin: 0 }}>
            Move Local Workspace to Cloud
          </h2>
          <button
            type="button"
            className="small"
            disabled={running}
            onClick={onClose}
          >
            Close
          </button>
        </div>

        <div className="banner" style={{ marginBottom: 12 }}>
          <strong>Zero-Local-Key-Egress:</strong> Your local database encryption
          keys never leave this computer. Secrets are decrypted and re-encrypted
          locally inside a temporary PostgreSQL 17 staging database using the
          target Cloud workspace&apos;s keys before uploading. Your local data
          directory remains intact as a cold backup.
        </div>

        {error && (
          <div className="banner error" style={{ marginBottom: 12 }}>
            {error}
          </div>
        )}

        {completed ? (
          <div className="card" style={{ marginBottom: 12 }}>
            <h3>Migration Complete — Paired Mode Active</h3>
            <p className="muted">
              Workspace <strong>{completed.workspaceId}</strong> is live at{" "}
              <span className="mono">{completed.workspaceUrl}</span> (org{" "}
              <span className="mono">{completed.organizationId}</span>). A
              Desktop Personal AI Token was minted and stored in{" "}
              {storageLabel}, and embedded PG 17 was cleanly stopped.
            </p>
            <button type="button" className="primary" onClick={onClose}>
              Done
            </button>
          </div>
        ) : (
          <form
            className="row-list"
            onSubmit={(e) => void handleSubmit(e)}
          >
            <label className="field-label">
              Cloud Control Plane API URL
              <input
                type="url"
                placeholder="https://api.example.com"
                value={cloudApiUrl}
                onChange={(e) => setCloudApiUrl(e.target.value)}
                disabled={running}
                required
              />
            </label>

            <div className="onboarding-grid">
              <label className="field-label">
                Target Cloud Workspace ID
                <input
                  type="text"
                  placeholder="ws_..."
                  value={workspaceId}
                  onChange={(e) => setWorkspaceId(e.target.value)}
                  disabled={running}
                  required
                />
              </label>

              <label className="field-label">
                Display Name (optional)
                <input
                  type="text"
                  placeholder="My Cloud Workspace"
                  value={workspaceName}
                  onChange={(e) => setWorkspaceName(e.target.value)}
                  disabled={running}
                />
              </label>
            </div>

            <label className="field-label">
              Cloud Session Cookie or Auth Token (cleared immediately after migration and never written to disk)
              <input
                type="password"
                placeholder="better-auth.session_token=... or bearer token"
                value={cloudAuthToken}
                onChange={(e) => setCloudAuthToken(e.target.value)}
                autoComplete="off"
                disabled={running}
                required
              />
            </label>

            <div className="onboarding-grid">
              <label className="field-label">
                Local Owner Email (used post-import to mint Paired token)
                <input
                  type="text"
                  placeholder="owner@example.com"
                  value={ownerEmail}
                  onChange={(e) => setOwnerEmail(e.target.value)}
                  disabled={running}
                  required
                />
              </label>

              <label className="field-label">
                Local Owner Password
                <input
                  type="password"
                  placeholder="Workspace owner password"
                  value={ownerPassword}
                  onChange={(e) => setOwnerPassword(e.target.value)}
                  autoComplete="off"
                  disabled={running}
                  required
                />
              </label>
            </div>

            {(running || progress) && (
              <div className="progress-steps">
                {MIGRATION_STEPS.map((step, idx) => {
                  const state =
                    currentStepIdx > idx
                      ? "done"
                      : currentStepIdx === idx
                        ? "active"
                        : "pending";
                  return (
                    <div key={step.id} className={`progress-step ${state}`}>
                      <span>{step.label}</span>
                      {state === "active" && progress?.message && (
                        <span className="muted">{progress.message}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="actions-inline" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                disabled={running}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="primary"
                disabled={!inTauri || running}
              >
                {running ? "Migrating to Cloud..." : "Start Migration"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
