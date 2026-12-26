import { useEffect, useState } from "react";
import { desktopIpc } from "./ipc.ts";
import type {
  MigrateLocalToCloudResponse,
  MigrationProgressEvent,
} from "./types.ts";

export interface MoveToCloudModalProps {
  readonly open: boolean;
  readonly inTauri: boolean;
  readonly pending: MigrateLocalToCloudResponse | null;
  readonly unconfirmedUrl: string | null;
  readonly onPairExisting: (url: string) => void;
  readonly onClose: () => void;
  readonly onRefresh: () => Promise<void>;
  readonly onCompleted: (result: MigrateLocalToCloudResponse) => Promise<void>;
}

export function MoveToCloudModal({
  open,
  inTauri,
  pending,
  unconfirmedUrl,
  onPairExisting,
  onClose,
  onRefresh,
  onCompleted,
}: MoveToCloudModalProps) {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<MigrationProgressEvent | null>(null);
  const [imported, setImported] = useState<MigrateLocalToCloudResponse | null>(
    null,
  );
  const [listening, setListening] = useState(false);
  const [retry, setRetry] = useState(false);

  useEffect(() => {
    if (!open || !inTauri) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    setProgress(null);
    setError(null);
    setImported(null);
    setRetry(false);
    setListening(false);
    void desktopIpc
      .listen<MigrationProgressEvent>(
        "desktop://migration-progress",
        (payload) => {
          if (active) setProgress(payload);
        },
      )
      .then((stop) => {
        if (!active) return stop();
        unlisten = stop;
        setListening(true);
      })
      .catch(() => {
        if (active)
          setError(
            "Unable to track the move. Close this window and try again.",
          );
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [inTauri, open]);

  if (!open) return null;
  const destination = pending ?? imported;
  const uncertain = !destination && !retry && !running && unconfirmedUrl;

  async function proceed() {
    if (running) return;
    setRunning(true);
    setError(null);
    try {
      if (destination) {
        await onCompleted(destination);
        return;
      }
      setProgress({
        step: "preflight",
        message: "Checking your local workspace…",
      });
      const result = await desktopIpc.migrateLocalToCloud({ mode: "browser" });
      setImported(result);
      await onCompleted(result);
    } catch (err) {
      setRetry(false);
      await onRefresh().catch(() => {});
      setError(
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Could not finish the move.",
      );
    } finally {
      setRunning(false);
      setProgress(null);
    }
  }

  const cancelFlow = progress?.step === "browser" ? progress.flowId : undefined;
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="move-to-cloud-title"
    >
      <div className="modal-card move-to-cloud">
        <h2 id="move-to-cloud-title">
          {destination
            ? "Finish Cloud pairing"
            : uncertain
              ? "Check your Cloud import"
              : "Bring in a teammate"}
        </h2>
        {destination ? (
          <>
            <p>
              Your workspace was imported at{" "}
              <strong>{destination.workspaceUrl}</strong>.
            </p>
            <p>
              Sign in to connect this Desktop and open Team &amp; Access. Your
              data won’t be uploaded again.
            </p>
          </>
        ) : uncertain ? (
          <>
            <p>
              Desktop couldn’t confirm whether the upload to{" "}
              <strong>{uncertain}</strong> finished.
            </p>
            <p>
              Check the workspace in Cloud first. If your projects are there,
              pair this Desktop without uploading again. Start a new move only
              if the import failed.
            </p>
          </>
        ) : (
          <>
            <p>
              Move your <strong>entire local workspace</strong> to a new Cloud
              workspace. This includes all projects and business records. A
              local copy stays on this computer.
            </p>
            <ol>
              <li>
                Sign in to Cloud in your browser and choose a new, empty
                workspace. A Cloud plan is required.
              </li>
              <li>
                Confirm the move. Desktop pauses local work while it transfers
                the database.
              </li>
              <li>
                Connect Desktop to Cloud, then choose who to invite in Team
                &amp; Access.
              </li>
            </ol>
            <p className="muted">
              For single-owner workspaces. Studio uploads and publisher
              connections aren’t supported yet. No invitations are sent
              automatically.
            </p>
          </>
        )}
        {running && progress && (
          <p role="status" className="banner">
            {progress.message}
          </p>
        )}
        {error && (
          <p role="alert" className="banner error">
            {error}
          </p>
        )}
        <div className="actions-inline" style={{ justifyContent: "flex-end" }}>
          {cancelFlow ? (
            <button
              type="button"
              onClick={() =>
                void desktopIpc
                  .cancelOAuthPairing(cancelFlow)
                  .catch(() => setError("Cancel the request in your browser."))
              }
            >
              Cancel sign-in
            </button>
          ) : (
            <button type="button" disabled={running} onClick={onClose}>
              {destination ? "Later" : "Cancel"}
            </button>
          )}
          {uncertain ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setRetry(true);
                  setError(null);
                }}
              >
                Start a new move
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => onPairExisting(uncertain)}
              >
                Pair existing workspace
              </button>
            </>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={!inTauri || running || (!destination && !listening)}
              onClick={() => void proceed()}
            >
              {running
                ? "Working…"
                : destination
                  ? "Finish pairing"
                  : "Continue in browser"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
