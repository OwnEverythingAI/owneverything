import { useState } from "react";

/** First-owner creation deliberately ends at normal sign-in, without a provisioning session. */
export function SetupForm() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [complete, setComplete] = useState(false);
  if (complete)
    return (
      <>
        <p role="status">Your owner account is ready. Sign in to open your workspace.</p>
        <a className="text-link" href="/login">Continue to sign in →</a>
      </>
    );
  return (
    <>
      <p>Create your account to start using this workspace and invite your team.</p>
      <form method="post" onSubmit={async (event) => {
        event.preventDefault();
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
          if (!response.ok) throw new Error(result.error ?? "Unable to create your account");
          form.reset();
          setComplete(true);
        } catch (error) {
          setError(error instanceof Error ? error.message : "Unable to create your account");
        } finally {
          setBusy(false);
        }
      }}>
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
        <p id="setup-code-help" className="footer-caption">
          Copy the 64-character hex workspace setup code from your server’s startup logs. It confirms that you manage this installation.
        </p>
        <label>
          Your name
          <input name="name" autoComplete="name" required maxLength={100} />
        </label>
        <label>
          Email
          <input name="email" type="email" autoComplete="username" required maxLength={254} />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} aria-describedby="setup-password-help" />
        </label>
        <p id="setup-password-help" className="footer-caption">Use at least 12 characters.</p>
        <button className="primary" disabled={busy}>{busy ? "Creating your account…" : "Create owner account"}</button>
      </form>
      {error && <p role="alert">{error}</p>}
      <p className="footer-caption">Already completed setup? <a href="/login">Reload to sign in</a>.</p>
    </>
  );
}
