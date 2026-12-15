import { useEffect, useState } from "react";
import { authRequest } from "../auth.ts";
import { useHostContext } from "../context.ts";
import { SetupForm } from "./setup-form.tsx";
import "./auth.css";

function safeReturnTo(): string {
  if (typeof window === "undefined") return "/";
  const raw = new URLSearchParams(window.location.search).get("returnTo");
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
}

/** Mount at `/login`: `createFileRoute("/login")({ ...loginRoute })`. */
export const loginRoute = {
  head: () => ({ meta: [{ title: "Sign in · OwnEverything" }] }),
  component: Login,
};
function Login() {
  const { workspace } = useHostContext();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Read after mount: the server render has no address to read it from.
  const [returnTo, setReturnTo] = useState("/");
  useEffect(() => setReturnTo(safeReturnTo()), []);
  // Buttons are `aria-disabled` while a request runs, not `disabled`: a
  // disabled button drops keyboard focus, and a failed request would leave it
  // on the page body.
  async function signIn(path: string, body: unknown) {
    if (busy) return;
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
  async function signOut() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await authRequest("sign-out", {});
      window.location.assign("/login");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Unable to sign out");
      setBusy(false);
    }
  }
  return (
    <main id="main" className="auth-page" tabIndex={-1}>
      <div className="auth-panel">
        <div className="auth-brand">
          <span className="brand-mark" aria-hidden="true">
            O
          </span>
          OwnEverything
        </div>
        <h1>
          {workspace.setupRequired
            ? "Set up your workspace"
            : workspace.mode === "demo"
              ? "Demo workspace"
              : workspace.user
                ? "You’re signed in"
                : "Welcome back"}
        </h1>
        {workspace.setupRequired ? (
          <>
            {workspace.console?.signInUrl && (
              // A hosted workspace is claimed by signing in from its console;
              // the setup code below is for whoever runs the server.
              <>
                <p className="auth-lede">
                  Open this workspace from your hosting account and you will be
                  signed in as its owner.
                </p>
                <a
                  className="button-link primary"
                  href={workspace.console.signInUrl}
                >
                  Continue with {new URL(workspace.console.url).host}
                </a>
                <p className="auth-note">Or set it up with a setup code:</p>
              </>
            )}
            <SetupForm />
          </>
        ) : workspace.mode === "demo" ? (
          <>
            <p className="auth-lede">
              This installation runs without accounts, so there is nothing to
              sign in to.
            </p>
            <a className="button-link primary" href="/">
              Open the demo workspace
            </a>
          </>
        ) : workspace.user ? (
          <>
            {workspace.access ? (
              <>
                <p className="auth-lede">
                  You already have access to this workspace.
                </p>
                <a className="button-link primary" href={returnTo}>
                  Open workspace
                </a>
              </>
            ) : (
              <>
                <p className="auth-lede">
                  This account does not have access to the workspace yet. Ask
                  a workspace owner to add you.
                </p>
                <p className="auth-note">
                  Your user ID: <code>{workspace.user.id}</code>
                </p>
              </>
            )}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button
              className={workspace.access ? "quiet" : undefined}
              onClick={() => signOut()}
              aria-disabled={busy}
            >
              Sign out
            </button>
          </>
        ) : (
          <>
            <p className="auth-lede">Sign in to your company’s workspace.</p>
            {workspace.console?.signInUrl && (
              <>
                <a
                  className="button-link primary"
                  href={workspace.console.signInUrl}
                >
                  Continue with {new URL(workspace.console.url).host}
                </a>
                {workspace.mode !== "oidc" && (
                  <p className="auth-note">
                    Or sign in with a workspace password, if you set one.
                  </p>
                )}
              </>
            )}
            {workspace.mode !== "local" && (
              <button
                className={workspace.mode === "oidc" ? "primary" : undefined}
                aria-disabled={busy}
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
                <fieldset className="record-fields">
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
                </fieldset>
                {error && (
                  <p className="form-error" role="alert">
                    {error}
                  </p>
                )}
                <button
                  className={
                    workspace.console?.signInUrl ? undefined : "primary"
                  }
                  aria-disabled={busy}
                >
                  {busy ? "Signing in…" : "Sign in"}
                </button>
              </form>
            )}
            {error && workspace.mode === "oidc" && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <p className="auth-note">
              Need an account or help signing in? Ask a workspace owner.
            </p>
          </>
        )}
      </div>
    </main>
  );
}
