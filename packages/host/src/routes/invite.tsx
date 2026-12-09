import { useEffect, useState } from "react";
import { authRequest } from "../auth.ts";
import { useHostContext } from "../context.ts";

/** Mount at `/invite`: `createFileRoute("/invite")({ ...inviteRoute })`. */
export const inviteRoute = { component: Invite };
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
    <main id="main" className="login-page">
      <section className="login-panel">
        <p className="eyebrow">Team access</p>
        <h1>Join your workspace</h1>
        {done ? (
          <>
            <p>Invitation accepted. Sign in to open your workspace.</p>
            <a href={workspace.user ? "/" : "/login"}>Continue</a>
          </>
        ) : workspace.mode === "demo" ? (
          <p>Invitations are unavailable in demo mode.</p>
        ) : !token ? (
          <p>Open the invitation link your workspace owner shared.</p>
        ) : (
          <>
            {!workspace.user && (
              <>
                <p>
                  Already have an account? <a href="/login">Sign in</a>, then
                  return to this invitation.
                </p>
                {workspace.mode !== "local" && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      setBusy(true);
                      void authRequest("sign-in/social", {
                        provider: "company",
                        callbackURL: "/invite",
                      })
                        .then((r) => window.location.assign(r.url ?? "/invite"))
                        .catch((e) => {
                          setError(String(e));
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
                    <label>
                      Create password
                      <input
                        name="password"
                        type="password"
                        required
                        minLength={12}
                        maxLength={128}
                        autoComplete="new-password"
                      />
                    </label>
                  </>
                )}
                <button className="primary" disabled={busy}>
                  {busy ? "Joining…" : "Accept invitation"}
                </button>
              </form>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
    </main>
  );
}
