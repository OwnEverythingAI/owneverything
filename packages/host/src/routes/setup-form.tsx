import { useState } from "react";

/** First-owner creation deliberately ends at normal sign-in, without a provisioning session. */
export function SetupForm() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [complete, setComplete] = useState(false);
  if (complete)
    return (
      <>
        <p className="notice success" role="status">
          Your owner account is ready. Sign in to open your workspace.
        </p>
        <a className="button-link primary" href="/login">
          Continue to sign in
        </a>
      </>
    );
  return (
    <>
      <p className="auth-lede">
        Create the first owner account. You can invite your team afterwards.
      </p>
      <form
        method="post"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          const form = event.currentTarget;
          const data = new FormData(form);
          setBusy(true);
          setError("");
          try {
            const response = await fetch("/api/setup", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(Object.fromEntries(data)),
            });
            const result = await response.json();
            if (!response.ok)
              throw new Error(result.error ?? "Unable to create your account");
            form.reset();
            setComplete(true);
          } catch (error) {
            setError(
              error instanceof Error
                ? error.message
                : "Unable to create your account",
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset className="record-fields">
          <div className="auth-field">
            <label>
              Setup code
              <input
                name="code"
                type="password"
                autoComplete="off"
                required
                minLength={64}
                maxLength={64}
                pattern="[a-fA-F0-9]{64}"
                title="Enter the 64-character hexadecimal setup code from your server startup logs."
                aria-describedby="setup-code-help"
              />
            </label>
            <p id="setup-code-help" className="auth-note">
              Copy the 64-character hex setup code from your server’s startup
              logs. It confirms that you manage this installation.
            </p>
          </div>
          <label>
            Your name
            <input name="name" autoComplete="name" required maxLength={100} />
          </label>
          <label>
            Email
            <input
              name="email"
              type="email"
              autoComplete="username"
              required
              maxLength={254}
            />
          </label>
          <div className="auth-field">
            <label>
              Password
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={12}
                maxLength={128}
                aria-describedby="setup-password-help"
              />
            </label>
            <p id="setup-password-help" className="auth-note">
              Use at least 12 characters.
            </p>
          </div>
        </fieldset>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" aria-disabled={busy}>
          {busy ? "Creating your account…" : "Create owner account"}
        </button>
      </form>
      <p className="auth-note">
        Already completed setup?{" "}
        <a className="text-link" href="/login">
          Reload to sign in
        </a>
        .
      </p>
    </>
  );
}
