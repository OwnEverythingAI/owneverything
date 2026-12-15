import { useRef, useState } from "react";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { authRequest } from "../auth.ts";

/** Where the workspace owner manages the plan and billing on the hosting console. */
export function hostingBillingUrl(consoleUrl: string): string {
  return `${consoleUrl}/billing`;
}

/**
 * Link back to the hosting console's billing page (ADR 0088). Rendered only
 * when the operator set `OWNEVERYTHING_CLOUD_CONSOLE_URL`.
 */
export function HostingBillingLink({
  consoleUrl,
  className,
}: {
  consoleUrl: string;
  className?: string;
}) {
  return (
    <a
      className={className}
      href={hostingBillingUrl(consoleUrl)}
      target="_blank"
      rel="noopener noreferrer"
    >
      Cloud Billing &amp; Plan
      <ArrowSquareOut size={13} aria-hidden="true" />
    </a>
  );
}

/**
 * For a member who has only ever signed in through the hosting console: adds a
 * local password, so the workspace can be used without the console.
 */
export function SetPasswordMenuItem() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  // A new key per opening gives every visit an empty form.
  const [opened, setOpened] = useState(0);
  if (done && !dialog.current?.open) return null;
  return (
    <>
      <button
        className="quiet"
        onClick={() => {
          setError("");
          setOpened((value) => value + 1);
          dialog.current?.showModal();
        }}
      >
        Set workspace password
      </button>
      <dialog
        ref={dialog}
        aria-label="Set workspace password"
        aria-busy={busy}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        {done ? (
          <form method="dialog">
            <h2>Password saved</h2>
            <p>
              You can now sign in at this address with your email and this
              password, as well as through your hosting console.
            </p>
            <div className="dialog-actions">
              <button className="primary">Done</button>
            </div>
          </form>
        ) : (
          <form
            key={opened}
            onSubmit={async (event) => {
              event.preventDefault();
              if (busy) return;
              const data = new FormData(event.currentTarget);
              setBusy(true);
              setError("");
              try {
                await authRequest("console/set-password", {
                  newPassword: data.get("password"),
                });
                setDone(true);
              } catch (failure) {
                setError(
                  failure instanceof Error
                    ? failure.message
                    : "Unable to save the password",
                );
              } finally {
                setBusy(false);
              }
            }}
          >
            <h2>Set workspace password</h2>
            <p>
              Optional. You sign in through your hosting console today; a
              password also lets you sign in here directly, and keeps working
              if you move this workspace to your own server.
            </p>
            <fieldset className="record-fields">
              <label>
                New password
                <input
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  minLength={12}
                  maxLength={128}
                  required
                  autoFocus
                />
              </label>
            </fieldset>
            <p>At least 12 characters.</p>
            {error && (
              <p className="notice danger" role="alert">
                {error}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => dialog.current?.close()}
              >
                Cancel
              </button>
              <button className="primary" disabled={busy}>
                {busy ? "Saving…" : "Save password"}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}
