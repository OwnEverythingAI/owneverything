import { useEffect, useState } from "react";
import {
  formatSecretStorageBackendLabel,
  type PairWorkspaceInput,
  type SecretStorageBackendKind,
} from "../types.ts";

export interface PairWorkspaceModalProps {
  readonly open: boolean;
  readonly initialMode?: "oauth" | "advanced";
  readonly initialBaseUrl?: string;
  readonly initialName?: string;
  readonly inTauri: boolean;
  readonly pairBusy: boolean;
  readonly secretStorageBackend?: SecretStorageBackendKind;
  readonly onClose: () => void;
  readonly onStartOAuth: (input: {
    readonly baseUrl: string;
    readonly name?: string;
  }) => void;
  readonly onSubmitManualPair: (input: PairWorkspaceInput) => Promise<void>;
}

export type WorkspaceUrlValidation =
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly error: string };

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]"
  );
}

export function validateWorkspaceUrlInput(raw: string): WorkspaceUrlValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter a valid https:// workspace URL." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Enter a valid https:// workspace URL." };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Workspace URL must not contain embedded credentials.",
    };
  }
  if (parsed.protocol === "https:") {
    return { ok: true, origin: parsed.origin };
  }
  if (parsed.protocol === "http:") {
    if (isLoopbackHost(parsed.hostname)) {
      return { ok: true, origin: parsed.origin };
    }
    return {
      ok: false,
      error:
        "Workspace URL must use https:// (http:// is only allowed for localhost or 127.0.0.1).",
    };
  }
  return {
    ok: false,
    error: "Workspace URL must use https:// (or http:// for localhost).",
  };
}

function fallbackWorkspaceName(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || "Workspace";
  } catch {
    return "Workspace";
  }
}

export function PairWorkspaceModal({
  open,
  initialMode = "oauth",
  initialBaseUrl = "",
  initialName = "",
  inTauri,
  pairBusy,
  secretStorageBackend,
  onClose,
  onStartOAuth,
  onSubmitManualPair,
}: PairWorkspaceModalProps) {
  const storageLabel = formatSecretStorageBackendLabel(secretStorageBackend);
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [name, setName] = useState(initialName);
  const [token, setToken] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(initialMode === "advanced");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setAdvancedOpen(initialMode === "advanced");
    setBaseUrl(initialBaseUrl);
    setName(initialName);
    setToken("");
    setError(null);
  }, [open, initialMode, initialBaseUrl, initialName]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  function handleOAuthSubmit() {
    setError(null);
    const validated = validateWorkspaceUrlInput(baseUrl);
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    const trimmedName = name.trim();
    onClose();
    onStartOAuth({
      baseUrl: validated.origin,
      ...(trimmedName ? { name: trimmedName } : {}),
    });
  }

  async function handleManualSubmit() {
    setError(null);
    const validated = validateWorkspaceUrlInput(baseUrl);
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    const trimmedToken = token.trim();
    if (!trimmedToken) {
      setError("Paste a Personal AI Token (oe_user_...).");
      return;
    }
    const resolvedName = name.trim() || fallbackWorkspaceName(validated.origin);
    setToken("");
    try {
      await onSubmitManualPair({
        name: resolvedName,
        baseUrl: validated.origin,
        token: trimmedToken,
      });
      setName("");
      setBaseUrl("");
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to pair workspace",
      );
    }
  }

  function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (advancedOpen) {
      void handleManualSubmit();
    } else {
      handleOAuthSubmit();
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pair-workspace-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card">
        <div
          className="actions-inline"
          style={{ justifyContent: "space-between", marginBottom: 12 }}
        >
          <h2 id="pair-workspace-title" style={{ margin: 0 }}>
            Sign in to Workspace
          </h2>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>

        <form className="row-list" onSubmit={handleFormSubmit}>
          <label className="field-label">
            Workspace URL
            <input
              type="url"
              placeholder="https://northstar.owneverything.cloud"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              required
              autoFocus
            />
          </label>
          <label className="field-label">
            Workspace Name (optional)
            <input
              type="text"
              placeholder="Northstar Studio"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          {error && (
            <div className="banner error" role="alert">
              {error}
            </div>
          )}

          {!advancedOpen && (
            <div className="acts">
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn p" disabled={!inTauri}>
                Sign in
              </button>
            </div>
          )}

          <div className="adv-section">
            <button
              type="button"
              className="adv-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
            >
              <span>Advanced</span>
              <span className="muted">
                {advancedOpen ? "Hide token paste" : "Paste oe_user_ token"}
              </span>
            </button>

            {advancedOpen && (
              <div className="adv-panel row-list">
                <label className="field-label">
                  Personal AI Token (stored in {storageLabel})
                  <input
                    type="password"
                    placeholder="oe_user_..."
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    autoComplete="off"
                  />
                </label>
                <div className="acts">
                  <button type="button" className="btn" onClick={onClose}>
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn p"
                    disabled={!inTauri || pairBusy}
                  >
                    {pairBusy ? "Pairing..." : "Pair workspace"}
                  </button>
                </div>
              </div>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
