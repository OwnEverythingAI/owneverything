import "./email-setup.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  EMAIL_CONNECTION_WEBHOOK_EVENTS,
  EmailConnectionView,
  ProvisionEmailConnectionWebhookResult,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type EmailCapabilityState,
  type EmailSetupMailbox,
  type EmailSetupProps,
} from "@owneverything/core/web";
import { useHostContext } from "./context.ts";
import {
  inboxOptions,
  isUnreachableOrigin,
  offeredCapabilities,
  providerDomain,
  setupOrder,
  setupPills,
} from "./email-setup-model.ts";
import { useConfirmation } from "./shell/workspace-confirmations.tsx";
import { useActionClient } from "./use-action-client.ts";

/**
 * The email setup card (ADR 0089). An owner connects a mail provider once,
 * chooses a mailbox from the ones its key can see, and wires it for every use
 * the installed modules offer in one step. The host owns the card; each
 * module contributes its own wiring through `WebModule.emailCapabilities`, so
 * a page can show another module's use without importing it.
 *
 * The pills state only what was observed. Pages render the card inline through
 * `ModulePageProps.EmailSetup`.
 */

const PROVIDER_NAMES: Record<string, string> = { agentmail: "AgentMail" };
const OTHER = "\u0000other";
const looksLikeAddress = (value: string) =>
  /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value) && value.length <= 254;

type CapabilityStates = Record<string, EmailCapabilityState | undefined>;

export function EmailSetup(props: EmailSetupProps) {
  const actions = useActionClient();
  // Outside an authenticated workspace there is nothing to connect.
  if (!actions || !actions.permissions.includes("email:read")) return null;
  return <EmailSetupCard {...props} actions={actions} />;
}

function EmailSetupCard({
  focus,
  onChanged,
  actions,
}: EmailSetupProps & { actions: ActionClient }) {
  const { host, workspace } = useHostContext();
  const confirm = useConfirmation();
  const canManage = actions.permissions.includes("email:manage");
  const offered = useMemo(
    () =>
      offeredCapabilities(
        host.modules,
        workspace.enabledApps ?? [],
        actions.permissions,
        focus,
      ),
    [host.modules, workspace.enabledApps, actions.permissions, focus],
  );

  const [connections, setConnections] = useState<EmailConnectionView[] | null>(
    null,
  );
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<
    "" | "connect" | "refresh" | "webhook" | "secret" | "setup" | "disconnect"
  >("");
  const [apiKey, setApiKey] = useState("");
  const [addingAccount, setAddingAccount] = useState(false);
  const [inboxChoice, setInboxChoice] = useState("");
  const [manualAddress, setManualAddress] = useState("");
  const [manualInboxId, setManualInboxId] = useState("");
  const [states, setStates] = useState<CapabilityStates>({});
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [capabilityErrors, setCapabilityErrors] = useState<
    Record<string, string>
  >({});
  const [webhookSecret, setWebhookSecret] = useState("");
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState<"" | "copied" | "failed">("");
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const provisioned = useRef(new Set<string>());

  useEffect(() => {
    setOrigin(window.location.origin);
    return () => clearTimeout(copyTimer.current);
  }, []);

  const connection =
    connections?.find((entry) => entry.id === connectionId) ??
    connections?.[0] ??
    null;
  const providerName = connection
    ? (PROVIDER_NAMES[connection.provider] ?? connection.provider)
    : "AgentMail";

  const replaceConnection = useCallback((next: EmailConnectionView) => {
    setConnections((current) => {
      const rest = (current ?? []).filter((entry) => entry.id !== next.id);
      return next.status === "disconnected"
        ? rest
        : [...rest, next].sort((left, right) =>
            left.createdAt.localeCompare(right.createdAt),
          );
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("workspace.email.connection.list", {})
      .then((result) => {
        if (!cancelled) setConnections(z.array(EmailConnectionView).parse(result));
      })
      .catch((cause) => {
        if (!cancelled) {
          setConnections([]);
          setError(errorText(cause));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [actions]);

  const inboxes = useMemo(
    () => (connection ? inboxOptions(connection) : []),
    [connection],
  );
  // The first inbox is chosen for the person; one click fewer in the common case.
  useEffect(() => {
    if (!connection) return;
    if (inboxChoice === OTHER) return;
    if (inboxes.some((inbox) => inbox.inboxId === inboxChoice)) return;
    setInboxChoice(inboxes[0]?.inboxId ?? OTHER);
  }, [connection, inboxes, inboxChoice]);

  const mailbox = useMemo<EmailSetupMailbox | null>(() => {
    if (!connection) return null;
    const chosen = inboxes.find((inbox) => inbox.inboxId === inboxChoice);
    const address = (chosen?.address ?? manualAddress).trim().toLowerCase();
    // A typed address the provider listed is that inbox: its own ID is used,
    // because events name the inbox by ID and nothing else would match them.
    const known = chosen
      ? undefined
      : inboxes.find((inbox) => inbox.address === address);
    const inboxId =
      chosen?.inboxId ?? known?.inboxId ?? (manualInboxId.trim() || address);
    if (!looksLikeAddress(address) || !inboxId) return null;
    return {
      connectionId: connection.id,
      provider: connection.provider,
      inboxId,
      address,
      connectedByYou: connection.connectedByYou,
      webhookReady: connection.hasWebhookSecret,
    };
  }, [connection, inboxes, inboxChoice, manualAddress, manualInboxId]);
  const mailboxKey = mailbox
    ? `${mailbox.connectionId}\n${mailbox.inboxId}\n${mailbox.address}\n${mailbox.connectedByYou}\n${mailbox.webhookReady}`
    : "";

  const loadStates = useCallback(
    async (target: EmailSetupMailbox) => {
      const entries = await Promise.all(
        offered
          .filter((entry) => entry.appEnabled)
          .map(async ({ capability }) => {
            try {
              return [
                capability.id,
                await capability.status(actions, target),
              ] as const;
            } catch (cause) {
              return [
                capability.id,
                { state: "blocked", detail: errorText(cause) } as const,
              ] as const;
            }
          }),
      );
      return Object.fromEntries(entries) as CapabilityStates;
    },
    [actions, offered],
  );

  useEffect(() => {
    setStates({});
    setCapabilityErrors({});
    if (!mailbox) return;
    let cancelled = false;
    void loadStates(mailbox).then((next) => {
      if (cancelled) return;
      setStates(next);
      setSelected(
        Object.fromEntries(
          offered.map(({ capability, appEnabled }) => [
            capability.id,
            appEnabled &&
              (next[capability.id]?.state === "on" ||
                (next[capability.id]?.state === "off" &&
                  capability.defaultSelected === true)),
          ]),
        ),
      );
    });
    return () => {
      cancelled = true;
    };
    // `mailboxKey` stands for `mailbox`: a new object with the same choice is not a change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mailboxKey, loadStates, offered]);

  async function provisionWebhook(target: EmailConnectionView, quiet: boolean) {
    setBusy("webhook");
    if (!quiet) {
      setError("");
      setNotice("");
    }
    try {
      const result = ProvisionEmailConnectionWebhookResult.parse(
        await actions.execute(
          "workspace.email.connection.provisionWebhook",
          { id: target.id, expectedVersion: target.version },
          crypto.randomUUID(),
        ),
      );
      replaceConnection(result.connection);
      if (!quiet)
        setNotice(
          result.outcome === "created"
            ? `Registered the webhook in ${providerName}.`
            : `Found this workspace's webhook in ${providerName} and reused it.`,
        );
    } catch (cause) {
      // The connection itself is fine; the manual steps below still work.
      setError(errorText(cause));
    } finally {
      setBusy("");
    }
  }

  // A connected account with a public address and no webhook: register it
  // without being asked. Once per connection, and not again after the
  // provider refused, so a key that may not manage webhooks is not retried
  // on every visit; the manual steps offer the button.
  useEffect(() => {
    if (
      !canManage ||
      !connection ||
      busy ||
      connection.hasWebhookSecret ||
      !connection.webhookUrl ||
      !connection.connectedByYou ||
      connection.status !== "active" ||
      connection.lastErrorCode ||
      provisioned.current.has(connection.id)
    )
      return;
    provisioned.current.add(connection.id);
    void provisionWebhook(connection, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    connection?.id,
    connection?.hasWebhookSecret,
    connection?.lastErrorCode,
    canManage,
    busy,
  ]);

  async function connect() {
    if (busy || !apiKey.trim()) return;
    setBusy("connect");
    setError("");
    setNotice("");
    try {
      const next = EmailConnectionView.parse(
        await actions.execute(
          "workspace.email.connection.connect",
          { provider: "agentmail", apiKey: apiKey.trim() },
          crypto.randomUUID(),
        ),
      );
      setApiKey("");
      setAddingAccount(false);
      replaceConnection(next);
      setConnectionId(next.id);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
    }
  }

  async function run(
    kind: "refresh" | "secret" | "disconnect",
    name: string,
    input: object,
    done: string,
  ) {
    setBusy(kind);
    setError("");
    setNotice("");
    try {
      const next = EmailConnectionView.parse(
        await actions.execute(name, input, crypto.randomUUID()),
      );
      replaceConnection(next);
      setNotice(done);
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy("");
    }
  }

  async function setUpMailbox() {
    if (!mailbox || busy) return;
    setBusy("setup");
    setError("");
    setNotice("");
    const failures: Record<string, string> = {};
    let wired = 0;
    // Uses are wired in their own order and stop at the first failure, so
    // sending is never switched on ahead of the reply intake it depends on.
    for (const { capability, appEnabled } of setupOrder(offered)) {
      if (!appEnabled || !selected[capability.id]) continue;
      if (states[capability.id]?.state !== "off") continue;
      try {
        await capability.enable(actions, mailbox, confirm ? { confirm } : {});
        wired += 1;
      } catch (cause) {
        failures[capability.id] = errorText(cause);
        break;
      }
    }
    setCapabilityErrors(failures);
    setStates(await loadStates(mailbox));
    if (wired > 0 && Object.keys(failures).length === 0)
      setNotice(`${mailbox.address} is set up.`);
    setBusy("");
    if (wired > 0) onChanged?.();
  }

  async function copyUrl(url: string) {
    let next: "copied" | "failed" = "failed";
    try {
      await navigator.clipboard.writeText(url);
      next = "copied";
    } catch {
      // No clipboard on an insecure origin or without permission.
    }
    setCopied(next);
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(""), 2000);
  }

  const pills = setupPills(
    connection,
    offered.map(({ capability }) => states[capability.id]),
  );
  const pending = offered.filter(
    ({ capability, appEnabled }) =>
      appEnabled &&
      selected[capability.id] &&
      states[capability.id]?.state === "off",
  );
  const manualUrl = connection
    ? (connection.webhookUrl ??
      (origin && connection.webhookPath
        ? `${origin}${connection.webhookPath}`
        : ""))
    : "";
  const unreachable = !connection?.webhookUrl && isUnreachableOrigin(origin);
  const domain =
    connection && mailbox ? providerDomain(connection, mailbox.address) : null;

  return (
    <section
      className="module-section email-setup"
      aria-labelledby="email-setup-title"
    >
      <div className="module-section-heading">
        <div>
          <h2 id="email-setup-title">Email connection</h2>
          <p>
            Connect your mail provider once, then choose what each mailbox is
            used for. Nothing here asks for the same key twice.
          </p>
        </div>
        <ul className="email-setup-pills" aria-label="Email setup status">
          {pills.map((pill) => (
            <li key={pill.id}>
              <span
                className={`badge${pill.tone === "neutral" ? "" : ` ${pill.tone}`}`}
                title={pill.title}
              >
                {pill.label}
              </span>
            </li>
          ))}
        </ul>
      </div>

      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice success">
          {notice}
        </p>
      )}

      {connections === null ? (
        <p role="status" className="module-status">
          Loading the email connection…
        </p>
      ) : !canManage ? (
        <p className="notice">
          {connection
            ? "A workspace owner manages this connection and decides what each mailbox is used for."
            : "No mail provider is connected yet. A workspace owner connects one here."}
        </p>
      ) : (
        <ol className="email-setup-steps">
          <li>
            <h3>Connect {providerName}</h3>
            {connection && !addingAccount ? (
              <div className="email-setup-row">
                {connections.length > 1 ? (
                  <select
                    aria-label="Connected account"
                    className="email-setup-grow"
                    value={connection.id}
                    onChange={(event) => setConnectionId(event.target.value)}
                  >
                    {connections.map((entry, index) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.label} {index + 1}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span>
                    {connection.label} is connected.{" "}
                    <span className="email-setup-muted">
                      The key is stored encrypted and is never shown again.
                    </span>
                  </span>
                )}
                <button
                  type="button"
                  className="quiet"
                  disabled={busy !== ""}
                  onClick={() => setAddingAccount(true)}
                >
                  Use another key
                </button>
                <button
                  type="button"
                  className="quiet"
                  disabled={busy !== ""}
                  onClick={async () => {
                    if (
                      !(await confirm?.({
                        title: `Disconnect ${connection.label}?`,
                        message:
                          "Its key and webhook secret are erased. Mailboxes that use this connection stop sending and receiving until you link them to another one.",
                        confirmLabel: "Disconnect",
                        tone: "danger",
                      }))
                    )
                      return;
                    if (
                      await run(
                        "disconnect",
                        "workspace.email.connection.disconnect",
                        {
                          id: connection.id,
                          expectedVersion: connection.version,
                        },
                        `${connection.label} was disconnected.`,
                      )
                    )
                      onChanged?.();
                  }}
                >
                  Disconnect
                </button>
              </div>
            ) : (
              <form
                className="email-setup-row"
                onSubmit={(event) => {
                  event.preventDefault();
                  void connect();
                }}
              >
                <label className="email-setup-grow">
                  {providerName} API key
                  <input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    required
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    placeholder="Paste the key from your provider's console"
                  />
                </label>
                <button className="primary" disabled={busy !== ""}>
                  {busy === "connect" ? "Checking…" : `Connect ${providerName}`}
                </button>
                {connection && (
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => {
                      setAddingAccount(false);
                      setApiKey("");
                    }}
                  >
                    Cancel
                  </button>
                )}
              </form>
            )}
          </li>

          {connection && (
            <li>
              <h3>Choose a mailbox</h3>
              <div className="email-setup-row">
                <select
                  aria-label="Mailbox"
                  className="email-setup-grow"
                  value={inboxChoice}
                  onChange={(event) => setInboxChoice(event.target.value)}
                >
                  {inboxes.map((inbox) => (
                    <option key={inbox.inboxId} value={inbox.inboxId}>
                      {inbox.label}
                    </option>
                  ))}
                  <option value={OTHER}>Type an address…</option>
                </select>
                <button
                  type="button"
                  className="quiet"
                  disabled={busy !== ""}
                  onClick={() =>
                    void run(
                      "refresh",
                      "workspace.email.connection.refresh",
                      { id: connection.id },
                      `Asked ${providerName} for its inboxes again.`,
                    )
                  }
                >
                  {busy === "refresh" ? "Refreshing…" : "Refresh list"}
                </button>
              </div>
              {connection.discovery?.inboxes.status === "error" && (
                <p className="notice">
                  This key is not allowed to list inboxes, so type the address
                  it sends from.
                </p>
              )}
              {connection.discovery?.inboxes.status === "ok" &&
                inboxes.length === 0 && (
                  <p className="notice">
                    {providerName} has no inbox for this key yet. Create one in{" "}
                    {providerName}, then refresh the list.
                  </p>
                )}
              {(inboxChoice === OTHER ||
                inboxes.find((inbox) => inbox.inboxId === inboxChoice)
                  ?.address === null) && (
                <div className="email-setup-row">
                  <label className="email-setup-grow">
                    Mailbox address
                    <input
                      type="email"
                      value={manualAddress}
                      onChange={(event) => setManualAddress(event.target.value)}
                      placeholder="you@example.com"
                    />
                  </label>
                  {inboxChoice === OTHER && (
                    <label className="email-setup-grow">
                      Provider inbox ID
                      <input
                        value={manualInboxId}
                        onChange={(event) =>
                          setManualInboxId(event.target.value)
                        }
                        placeholder="Leave empty to use the address"
                      />
                    </label>
                  )}
                </div>
              )}
              {domain && (
                <p className="email-setup-muted">
                  {providerName} reports {domain.domain} as{" "}
                  {domain.status === "verified"
                    ? "verified"
                    : domain.status === "failed"
                      ? "failing verification"
                      : domain.status === "pending"
                        ? "waiting for verification"
                        : "not checked"}
                  {domain.missingRecords > 0
                    ? `, with ${domain.missingRecords} DNS record${domain.missingRecords === 1 ? "" : "s"} still to fix`
                    : ""}
                  .
                </p>
              )}
            </li>
          )}

          {connection && mailbox && (
            <li>
              <h3>Use {mailbox.address} for</h3>
              {offered.length === 0 ? (
                <p className="notice">
                  No installed app offers a use for a connected mailbox.
                </p>
              ) : (
                <ul className="email-setup-capabilities">
                  {offered.map(({ capability, appName, appEnabled }) => {
                    const state = states[capability.id];
                    const failure = capabilityErrors[capability.id];
                    const inputId = `email-setup-${capability.id}`;
                    return (
                      <li key={capability.id}>
                        <div className="email-setup-capability">
                          <input
                            id={inputId}
                            type="checkbox"
                            checked={
                              appEnabled &&
                              (state?.state === "on" ||
                                selected[capability.id] === true)
                            }
                            disabled={
                              !appEnabled ||
                              busy !== "" ||
                              state?.state !== "off"
                            }
                            onChange={(event) =>
                              setSelected((current) => ({
                                ...current,
                                [capability.id]: event.target.checked,
                              }))
                            }
                          />
                          <label htmlFor={inputId}>
                            <strong>{capability.label}</strong>
                            <span>{capability.description}</span>
                          </label>
                          {state?.state === "on" && (
                            <span className="badge success">On</span>
                          )}
                        </div>
                        {!appEnabled ? (
                          <p className="email-setup-muted">
                            {appName} is turned off.{" "}
                            <a className="text-link" href="/catalog">
                              Turn it on in the app catalog
                            </a>
                            , then come back.
                          </p>
                        ) : (
                          state?.detail && (
                            <p className="email-setup-muted">{state.detail}</p>
                          )
                        )}
                        {failure && (
                          <p role="alert" className="notice danger">
                            {failure}
                          </p>
                        )}
                        {appEnabled && (state?.checks?.length ?? 0) > 0 && (
                          <ul className="email-setup-checks">
                            {state!.checks!.map((check) => (
                              <li key={check.id}>
                                <span
                                  className={`badge${check.state === "ok" ? " success" : check.state === "failed" ? " danger" : " warn"}`}
                                >
                                  {check.label}
                                </span>
                                {check.detail && <span>{check.detail}</span>}
                                {check.action && (
                                  <button
                                    type="button"
                                    className="quiet"
                                    disabled={busy !== ""}
                                    onClick={async () => {
                                      setBusy("setup");
                                      setError("");
                                      try {
                                        await check.action!.run();
                                      } catch (cause) {
                                        setError(errorText(cause));
                                      }
                                      setStates(await loadStates(mailbox));
                                      setBusy("");
                                    }}
                                  >
                                    {check.action.label}
                                  </button>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="email-setup-row">
                <button
                  type="button"
                  className="primary"
                  disabled={busy !== "" || pending.length === 0}
                  onClick={() => void setUpMailbox()}
                >
                  {busy === "setup" ? "Setting up…" : "Set up mailbox"}
                </button>
                {pending.length === 0 &&
                  offered.some(
                    ({ capability }) => states[capability.id]?.state === "on",
                  ) && (
                    <span className="email-setup-muted">
                      Everything you selected is set up.
                    </span>
                  )}
              </div>
            </li>
          )}
        </ol>
      )}

      {canManage && connection && !connection.connectedByYou && (
        <p className="notice">
          {connection.hasWebhookSecret
            ? "Another owner connected this account and set up its webhook."
            : "Another owner connected this account, and its webhook is not set up yet."}{" "}
          Only someone who pasted the account&apos;s API key can change the
          webhook or receive its mail in Inbox. To do either, choose Use
          another key and paste the same key.
        </p>
      )}
      {canManage && connection && connection.connectedByYou && (
        <details
          className="email-setup-manual"
          // Open while there is something to do here.
          open={!connection.hasWebhookSecret || undefined}
        >
          <summary>Manual webhook setup</summary>
          <p>
            {connection.webhookMode === "auto"
              ? `This workspace registered its webhook in ${providerName} for you. Use these steps only if you would rather create it yourself.`
              : `Use this when the key may not manage webhooks, or you prefer to create the webhook in ${providerName} yourself.`}
            {connection.webhookVerifiedAt && (
              <>
                {" "}
                Last signed delivery:{" "}
                <time dateTime={connection.webhookVerifiedAt}>
                  {formatDateTime(connection.webhookVerifiedAt)}
                </time>
                .
              </>
            )}
          </p>
          {unreachable && (
            <p className="notice warn">
              {providerName} delivers from the internet and cannot reach this
              address. Webhooks need this installation to be served over HTTPS
              at a public address, set as OWNEVERYTHING_PUBLIC_URL.
            </p>
          )}
          <ol className="email-setup-manual-steps">
            <li>
              In {providerName}, create a webhook to this URL for{" "}
              {EMAIL_CONNECTION_WEBHOOK_EVENTS.map((type, index) => (
                <span key={type}>
                  {index > 0 &&
                    (index === EMAIL_CONNECTION_WEBHOOK_EVENTS.length - 1
                      ? " and "
                      : ", ")}
                  <code>{type}</code>
                </span>
              ))}{" "}
              only. The spam, blocked and unauthenticated events carry mail the
              provider did not accept as genuine; leave them off.
              <div className="email-setup-row">
                <input
                  readOnly
                  aria-label="Webhook URL"
                  className="email-setup-grow email-setup-mono"
                  value={manualUrl}
                  onFocus={(event) => event.target.select()}
                />
                <button
                  type="button"
                  className="quiet"
                  onClick={() => void copyUrl(manualUrl)}
                >
                  {copied === "copied"
                    ? "Copied"
                    : copied === "failed"
                      ? "Copy failed"
                      : "Copy URL"}
                </button>
                <span role="status" className="sr-only">
                  {copied === "copied"
                    ? "Copied the webhook URL to the clipboard."
                    : copied === "failed"
                      ? "Could not copy. Select the URL and copy it by hand."
                      : ""}
                </span>
              </div>
            </li>
            <li>
              Paste the webhook&apos;s signing secret. It is stored encrypted
              and is never shown again.
              <form
                className="email-setup-row"
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (
                    await run(
                      "secret",
                      "workspace.email.connection.setWebhookSecret",
                      {
                        id: connection.id,
                        expectedVersion: connection.version,
                        webhookSecret: webhookSecret.trim(),
                      },
                      "Saved the signing secret. Send a test email to confirm deliveries arrive.",
                    )
                  )
                    setWebhookSecret("");
                }}
              >
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  aria-label="Webhook signing secret"
                  className="email-setup-grow"
                  value={webhookSecret}
                  onChange={(event) => setWebhookSecret(event.target.value)}
                  placeholder="whsec_…"
                />
                <button disabled={busy !== ""}>
                  {busy === "secret" ? "Saving…" : "Save secret"}
                </button>
              </form>
            </li>
          </ol>
          {connection.webhookUrl && (
            <p>
              <button
                type="button"
                className="quiet"
                disabled={busy !== ""}
                onClick={() => void provisionWebhook(connection, false)}
              >
                {busy === "webhook"
                  ? "Registering…"
                  : `Register it in ${providerName} for me`}
              </button>
            </p>
          )}
        </details>
      )}
    </section>
  );
}
