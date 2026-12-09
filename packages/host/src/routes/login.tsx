import { useState } from "react";
import { authRequest } from "../auth.ts";
import { useHostContext } from "../context.ts";
import { SetupForm } from "./setup-form.tsx";

function safeReturnTo(): string {
  if (typeof window === "undefined") return "/";
  const raw = new URLSearchParams(window.location.search).get("returnTo");
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
}

/** Mount at `/login`: `createFileRoute("/login")({ ...loginRoute })`. */
export const loginRoute = { component: Login };
function Login() {
  const { workspace } = useHostContext();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function signIn(path: string, body: unknown) {
    setBusy(true);
    setError("");
    try {
      const result = await authRequest(path, body);
      window.location.assign(result.url ?? safeReturnTo());
    } catch (error) {
      setError(error instanceof Error ? error.message : "Unable to sign in");
      setBusy(false);
    }
  }
  return (
    <main id="main" className="login-page">
      <section className="login-panel">
        <span className="brand-mark" aria-label="OwnEverything">O</span>
        <p className="eyebrow">Your workspace</p>
        <h1>{workspace.setupRequired ? "Set up your workspace." : workspace.user ? "You’re signed in." : "Welcome back."}</h1>
        {workspace.setupRequired ? <SetupForm /> : workspace.mode === "demo" ? (
          <p>
            This installation is a demo. <a href="/">Open the preview</a>
          </p>
        ) : workspace.user ? (
          <>
            <p>Ask your administrator to give you workspace access.</p>
            <p className="footer-caption">
              Your user ID: <code>{workspace.user.id}</code>
            </p>
            <button onClick={() => signIn("sign-out", {})} disabled={busy}>
              Sign out
            </button>
          </>
        ) : (
          <>
            <p>Sign in to your company’s workspace.</p>
            {workspace.mode !== "local" && (
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  signIn("sign-in/social", {
                    provider: "company",
                    callbackURL: safeReturnTo(),
                  })
                }
              >
                Continue with company SSO
              </button>
            )}
            {workspace.mode !== "oidc" && (
              <form
                method="post"
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  void signIn("sign-in/email", {
                    email: data.get("email"),
                    password: data.get("password"),
                  });
                }}
              >
                <label>
                  Email
                  <input
                    type="email"
                    name="email"
                    autoComplete="username"
                    required
                  />
                </label>
                <label>
                  Password
                  <input
                    type="password"
                    name="password"
                    autoComplete="current-password"
                    required
                  />
                </label>
                <button className="primary" disabled={busy}>
                  {busy ? "Signing in…" : "Sign in"}
                </button>
              </form>
            )}
            {error && <p role="alert">{error}</p>}
            <p className="footer-caption">
              Need an account or help signing in? Contact your administrator.
            </p>
          </>
        )}
        {error && workspace.user && <p role="alert">{error}</p>}
      </section>
    </main>
  );
}
