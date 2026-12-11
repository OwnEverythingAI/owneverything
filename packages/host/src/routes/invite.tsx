import { useEffect, useState } from "react";
import { authRequest } from "../auth.ts";
import { useHostContext } from "../context.ts";
import { BrandMark } from "../shell/brand-mark.tsx";
import "./auth.css";

/** Mount at `/invite`: `createFileRoute("/invite")({ ...inviteRoute })`. */
export const inviteRoute = {
  head: () => ({ meta: [{ title: "Join your workspace · OwnEverything" }] }),
  component: Invite,
};
function Invite() {
  const { workspace } = useHostContext();
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => {
    const value = window.location.hash.slice(1);
    if (value) sessionStorage.setItem("workspace-invitation", value);
    setToken(value || sessionStorage.getItem("workspace-invitation") || "");
    window.history.replaceState(null, "", "/invite");
  }, []);
  async function accept(form: HTMLFormElement) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const f = new FormData(form);
      const response = await fetch("/api/invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token,
          email: f.get("email"),
          ...(!workspace.user
            ? { name: f.get("name"), password: f.get("password") }
            : {}),
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      sessionStorage.removeItem("workspace-invitation");
      setDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to accept invitation");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main id="main" className="auth-page" tabIndex={-1}>
      <div className="auth-panel">
        <div className="auth-brand">
          <span className="brand-mark" aria-hidden="true">
            <BrandMark />
          </span>
          OwnEverything
        </div>
        <h1>Join your workspace</h1>
        {done ? (
          <>
            <p className="notice success" role="status">
              Invitation accepted. Sign in to open your workspace.
            </p>
            <a
              className="button-link primary"
              href={workspace.user ? "/" : "/login"}
            >
              Continue
            </a>
          </>
        ) : workspace.mode === "demo" ? (
          <p className="auth-lede">
            Invitations are unavailable in demo mode.
          </p>
        ) : !token ? (
          <p className="auth-lede">
            Open the invitation link your workspace owner shared.
          </p>
        ) : (
          <>
            {!workspace.user && (
              <>
                <p className="auth-lede">
                  Already have an account?{" "}
                  <a className="text-link" href="/login">
                    Sign in
                  </a>
                  , then return to this invitation.
                </p>
                {workspace.mode !== "local" && (
                  <button
                    className={
                      workspace.mode === "oidc" ? "primary" : undefined
                    }
                    aria-disabled={busy}
                    onClick={() => {
                      if (busy) return;
                      setBusy(true);
                      void authRequest("sign-in/social", {
                        provider: "company",
                        callbackURL: "/invite",
                      })
                        .then((r) => window.location.assign(r.url ?? "/invite"))
                        .catch((e) => {
                          setError(
                            e instanceof Error
                              ? e.message
                              : "Unable to start single sign-on",
                          );
                          setBusy(false);
                        });
                    }}
                  >
                    Continue with company SSO
                  </button>
                )}
              </>
            )}
            {(workspace.user || workspace.mode !== "oidc") && (
              <form
                method="post"
                onSubmit={(e) => {
                  e.preventDefault();
                  void accept(e.currentTarget);
                }}
              >
                <fieldset className="record-fields">
                  <label>
                    Invited email
                    <input
                      name="email"
                      type="email"
                      required
                      autoComplete="email"
                    />
                  </label>
                  {!workspace.user && (
                    <>
                      <label>
                        Your name
                        <input
                          name="name"
                          required
                          maxLength={100}
                          autoComplete="name"
                        />
                      </label>
                      <div className="auth-field">
                        <label>
                          Create password
                          <input
                            name="password"
                            type="password"
                            required
                            minLength={12}
                            maxLength={128}
                            autoComplete="new-password"
                            aria-describedby="invite-password-help"
                          />
                        </label>
                        <p id="invite-password-help" className="auth-note">
                          Use at least 12 characters.
                        </p>
                      </div>
                    </>
                  )}
                </fieldset>
                {error && (
                  <p className="form-error" role="alert">
                    {error}
                  </p>
                )}
                <button className="primary" aria-disabled={busy}>
                  {busy ? "Joining…" : "Accept invitation"}
                </button>
              </form>
            )}
            {error && !workspace.user && workspace.mode === "oidc" && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
          </>
        )}
      </div>
    </main>
  );
}
