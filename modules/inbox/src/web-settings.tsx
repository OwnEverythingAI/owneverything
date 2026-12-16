import { useState } from "react";
import { z } from "zod";
import { Envelope } from "@phosphor-icons/react/Envelope";
import { Warning } from "@phosphor-icons/react/Warning";
import {
  formatDateTime,
  formatDay,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";
import {
  InboxSetup,
  MailboxAliasRule,
  MailboxRecord,
} from "@owneverything/contracts";
import { Option, useMutation } from "./web-utils.ts";
/** The workspace directory, or null until it answers. */
type Members = z.infer<typeof Option>[] | null;
type MailboxRow = z.infer<typeof MailboxRecord>;
type AliasRule = z.infer<typeof MailboxAliasRule>;
type WebhookProvider = "agentmail" | "resend" | "cloudflare";

const PROVIDER_LABEL: Record<MailboxRow["provider"], string> = {
  gmail: "Gmail",
  agentmail: "AgentMail",
  resend: "Resend",
  cloudflare: "Cloudflare",
};

function State({ mailbox: m }: { mailbox: MailboxRow }) {
  return m.connected ? (
    m.enabled ? (
      <span className="badge success">Connected</span>
    ) : (
      <span className="badge warn">Paused</span>
    )
  ) : (
    <span className="badge">Not connected</span>
  );
}
export function MailboxSettings({
  actions,
  setup,
  members,
  changed,
  confirm,
}: {
  actions: ActionClient;
  setup: z.infer<typeof InboxSetup>;
  members: Members;
  changed: () => void;
  confirm?: ConfirmAction;
}) {
  const mutation = useMutation(actions),
    [name, setName] = useState(""),
    [whName, setWhName] = useState(""),
    [whProvider, setWhProvider] = useState<WebhookProvider>("agentmail"),
    [whOutbound, setWhOutbound] = useState<"agentmail" | "resend" | "">(
      "resend",
    ),
    [whEmail, setWhEmail] = useState(""),
    [whInboxId, setWhInboxId] = useState(""),
    [whSecret, setWhSecret] = useState(""),
    [whApiKey, setWhApiKey] = useState("");
  const canManage = actions.permissions.includes("inbox:manage");
  // Mailboxes this member connects and shares, then the ones they only read.
  const own = setup.mailboxes.filter((m) => canManage && m.canManage);
  const shared = setup.mailboxes.filter((m) => !own.includes(m));
  if (!canManage && !shared.length)
    return (
      <div className="empty-state">
        <Envelope size={20} aria-hidden="true" />
        <h2>No mailbox is shared with you</h2>
        <p>
          Workspace owners add and connect mailboxes, then share them with
          members.
        </p>
      </div>
    );
  return (
    <>
      {canManage && (
        <section className="module-section" aria-labelledby="inbox-add-title">
          <div className="module-section-heading">
            <div>
              <h2 id="inbox-add-title">Add a mailbox</h2>
              <p>
                Inbox reads mail from 30 days before a mailbox is added and
                sends only replies a member approves. A mailbox stays private to
                you until you share it.
              </p>
            </div>
          </div>
          {mutation.error && (
            <p role="alert" className="notice danger">
              <Warning size={16} aria-hidden="true" />
              <span>{mutation.error}</span>
            </p>
          )}
          <form
            className="inbox-add"
            onSubmit={(e) => {
              e.preventDefault();
              void mutation.run("inbox.mailbox.create", { name }, () => {
                setName("");
                changed();
              });
            }}
          >
            <fieldset className="record-fields" disabled={mutation.busy}>
              <label>
                Mailbox name
                <input
                  required
                  maxLength={100}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Customer support"
                />
              </label>
            </fieldset>
            <button className="primary" disabled={mutation.busy}>
              Add mailbox
            </button>
          </form>
        </section>
      )}
      {canManage && (
        <section
          className="module-section"
          aria-labelledby="inbox-webhook-add-title"
        >
          <div className="module-section-heading">
            <div>
              <h2 id="inbox-webhook-add-title">Connect webhook mailbox</h2>
              <p>
                For Resend or Cloudflare Email Routing, or an AgentMail mailbox
                with its own key and webhook. For AgentMail, the email
                connection above needs neither.
              </p>
            </div>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void mutation.run(
                "inbox.mailbox.configureWebhook",
                {
                  name: whName,
                  provider: whProvider,
                  email: whEmail,
                  ...(whProvider === "cloudflare"
                    ? { outboundProvider: whOutbound || null }
                    : {}),
                  ...(whInboxId.trim()
                    ? { providerInboxId: whInboxId.trim() }
                    : {}),
                  ...(whSecret.trim()
                    ? { webhookSecret: whSecret.trim() }
                    : {}),
                  ...(whApiKey.trim() ? { apiKey: whApiKey.trim() } : {}),
                },
                () => {
                  setWhName("");
                  setWhEmail("");
                  setWhInboxId("");
                  setWhSecret("");
                  setWhApiKey("");
                  changed();
                },
              );
            }}
          >
            <fieldset
              className="record-fields"
              disabled={mutation.busy || !setup.webhookConfigured}
            >
              <label>
                Provider
                <select
                  value={whProvider}
                  onChange={(e) =>
                    setWhProvider(e.target.value as WebhookProvider)
                  }
                >
                  <option value="agentmail">AgentMail</option>
                  <option value="resend">Resend</option>
                  <option value="cloudflare">Cloudflare Email Routing</option>
                </select>
              </label>
              {whProvider === "cloudflare" && (
                <label>
                  Outbound provider
                  <select
                    value={whOutbound}
                    onChange={(e) =>
                      setWhOutbound(
                        e.target.value as "agentmail" | "resend" | "",
                      )
                    }
                  >
                    <option value="resend">Resend</option>
                    <option value="agentmail">AgentMail</option>
                    <option value="">Inbound only</option>
                  </select>
                </label>
              )}
              <label>
                Webhook mailbox name
                <input
                  required
                  maxLength={100}
                  value={whName}
                  onChange={(e) => setWhName(e.target.value)}
                  placeholder="Team inbox"
                />
              </label>
              <label>
                Primary email address
                <input
                  type="email"
                  required
                  maxLength={254}
                  value={whEmail}
                  onChange={(e) => setWhEmail(e.target.value)}
                  placeholder="team@example.com"
                />
              </label>
              <label>
                Provider inbox ID (optional)
                <input
                  maxLength={320}
                  value={whInboxId}
                  onChange={(e) => setWhInboxId(e.target.value)}
                  placeholder="team@example.com"
                />
              </label>
              <label>
                Webhook signing secret
                <input
                  type="password"
                  maxLength={8000}
                  value={whSecret}
                  onChange={(e) => setWhSecret(e.target.value)}
                  placeholder={
                    whProvider === "cloudflare" ? "HMAC secret" : "whsec_..."
                  }
                />
              </label>
              <label>
                Outbound API key (optional for inbound-only)
                <input
                  type="password"
                  maxLength={8000}
                  value={whApiKey}
                  onChange={(e) => setWhApiKey(e.target.value)}
                  placeholder="API key"
                />
              </label>
            </fieldset>
            <button
              className="primary"
              disabled={mutation.busy || !setup.webhookConfigured}
            >
              Create webhook mailbox
            </button>
          </form>
        </section>
      )}
      {own.map((m) => (
        <Mailbox
          key={`${m.id}:${m.version}`}
          actions={actions}
          mailbox={m}
          members={members}
          ready={setup.configured}
          webhookReady={setup.webhookConfigured}
          changed={changed}
          {...(confirm ? { confirm } : {})}
        />
      ))}
      {shared.length > 0 && (
        <section
          className="module-section"
          aria-labelledby="inbox-shared-title"
        >
          <div className="module-section-heading">
            <div>
              <h2 id="inbox-shared-title">
                {canManage ? "Shared with you" : "Mailboxes"}
              </h2>
              <p>
                {canManage
                  ? "Their owners manage the connection and who it is shared with."
                  : "Workspace owners add and connect mailboxes. You see the ones shared with you."}
              </p>
            </div>
          </div>
          {shared.map(
            (m) =>
              m.error && (
                <p role="status" className="notice warn" key={m.id}>
                  <Warning size={16} aria-hidden="true" />
                  <span>
                    {m.name}: {m.error}
                  </span>
                </p>
              ),
          )}
          <table className="list-table inbox-mailboxes">
            <thead>
              <tr>
                <th>Mailbox</th>
                <th className="inbox-wide">Address</th>
                <th>Status</th>
                <th>Last synced</th>
              </tr>
            </thead>
            <tbody>
              {shared.map((m) => (
                <tr key={m.id}>
                  <td>
                    {m.name}{" "}
                    <span className="badge">{PROVIDER_LABEL[m.provider]}</span>
                  </td>
                  <td className="inbox-wide muted">
                    {m.email ?? "Not configured"}
                  </td>
                  <td>
                    <State mailbox={m} />
                  </td>
                  <td className="muted">
                    {m.lastSyncedAt ? (
                      <time dateTime={m.lastSyncedAt}>
                        {formatDateTime(m.lastSyncedAt)}
                      </time>
                    ) : (
                      "Not yet"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}
function Mailbox({
  actions,
  mailbox: m,
  members: choices,
  ready,
  webhookReady,
  changed,
  confirm,
}: {
  actions: ActionClient;
  mailbox: MailboxRow;
  members: Members;
  ready: boolean;
  webhookReady: boolean;
  changed: () => void;
  confirm?: ConfirmAction;
}) {
  const mutation = useMutation(actions),
    [name, setName] = useState(m.name),
    [enabled, setEnabled] = useState(m.enabled),
    [members, setMembers] = useState(m.memberIds),
    [aliases, setAliases] = useState<AliasRule[]>(m.aliases ?? []),
    [newPattern, setNewPattern] = useState(""),
    [newLabel, setNewLabel] = useState(""),
    [newAssignee, setNewAssignee] = useState(""),
    [newStatus, setNewStatus] = useState<"" | "open" | "waiting" | "resolved">(
      "",
    ),
    [newPriority, setNewPriority] = useState("100"),
    [rotateWebhookSecret, setRotateWebhookSecret] = useState(""),
    [rotateApiKey, setRotateApiKey] = useState("");
  const titleId = `inbox-mailbox-${m.id}`;
  const others = (choices ?? []).filter((c) => c.id !== m.ownerId);
  // Granted access, but no longer in the directory. Shown once it has answered.
  const unlisted = choices
    ? members.filter((id) => !choices.some((c) => c.id === id))
    : [];
  const memberOptions = [
    ...(choices?.filter((c) => c.id === m.ownerId) ?? []),
    ...others,
  ];
  return (
    <section
      className="module-section inbox-connection"
      aria-labelledby={titleId}
    >
      <div className="module-section-heading">
        <div>
          <h2 id={titleId}>{m.name}</h2>
          <p>
            <span className="badge">{PROVIDER_LABEL[m.provider]}</span>{" "}
            {m.email ??
              (m.provider === "gmail"
                ? "No Google account connected"
                : "No address configured")}
            {" · Captures mail from "}
            <time dateTime={m.captureSince}>
              {formatDay(new Date(m.captureSince))}
            </time>
            {m.lastSyncedAt && (
              <>
                {" · Last synced "}
                <time dateTime={m.lastSyncedAt}>
                  {formatDateTime(m.lastSyncedAt)}
                </time>
              </>
            )}
          </p>
          {m.provider !== "gmail" &&
            (m.emailConnectionId ? (
              <p className="record-caption">
                Receives and sends through the workspace email connection. It
                keeps no key or webhook secret of its own.
              </p>
            ) : (
              <p className="record-caption">
                Webhook path:{" "}
                <code>{`/api/inbox/email/${m.provider}/${m.id}`}</code>
                {m.hasWebhookSecret
                  ? " · Signing secret set"
                  : " · No signing secret"}
                {m.hasApiKey ? " · API key set" : " · No outbound API key"}
              </p>
            ))}
        </div>
        <div className="toolbar-actions">
          <State mailbox={m} />
          {m.provider === "gmail" && (
            <button
              type="button"
              // The next step for a new mailbox, so it stands out until it is done.
              className={m.connected ? "quiet" : undefined}
              disabled={mutation.busy || !ready}
              title={
                ready ? undefined : "Google mail is not configured on this server"
              }
              onClick={() =>
                void mutation.run(
                  "inbox.oauth.start",
                  { id: m.id, expectedVersion: m.version },
                  (v) => {
                    const { url } = z.object({ url: z.url() }).parse(v);
                    window.location.assign(url);
                  },
                )
              }
            >
              {m.connected ? "Reconnect" : "Connect Google"}
            </button>
          )}
          {/* Disconnecting asks first, in the host's confirmation dialog. */}
          {m.connected && confirm && (
            <button
              type="button"
              className="quiet danger"
              disabled={mutation.busy}
              onClick={async () => {
                const request = {
                  title: "Disconnect mailbox",
                  message: `Disconnect ${m.name}? This erases the stored credentials, cancels queued replies and stops synchronization. Captured conversations stay readable.`,
                  confirmLabel: "Disconnect",
                  tone: "danger" as const,
                };
                if (!(await confirm?.(request))) return;
                void mutation.run(
                  "inbox.mailbox.disconnect",
                  { id: m.id, expectedVersion: m.version },
                  changed,
                );
              }}
            >
              Disconnect
            </button>
          )}
        </div>
      </div>
      {m.error && (
        <p role="status" className="notice warn">
          <Warning size={16} aria-hidden="true" />
          <span>{m.error}</span>
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="notice danger">
          <Warning size={16} aria-hidden="true" />
          <span>{mutation.error}</span>
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void mutation.run(
            "inbox.mailbox.update",
            {
              id: m.id,
              expectedVersion: m.version,
              name,
              enabled,
              memberIds: members,
              aliases,
            },
            changed,
          );
        }}
      >
        <fieldset className="record-fields" disabled={mutation.busy}>
          <label>
            Name
            <input
              value={name}
              maxLength={100}
              required
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            Enable mail handling and sending
          </label>
          <fieldset className="inbox-share">
            <legend>Share all retained mail with these members</legend>
            {others.map((c) => (
              <label className="checkbox-label" key={c.id}>
                <input
                  type="checkbox"
                  checked={members.includes(c.id)}
                  onChange={(e) =>
                    setMembers((old) =>
                      e.target.checked
                        ? [...old, c.id]
                        : old.filter((id) => id !== c.id),
                    )
                  }
                />
                {c.name}
              </label>
            ))}
            {unlisted.map((id) => (
              <label className="checkbox-label" key={id}>
                <input
                  type="checkbox"
                  checked
                  onChange={() =>
                    setMembers((old) => old.filter((v) => v !== id))
                  }
                />
                Member {id}
              </label>
            ))}
            {choices && !others.length && !unlisted.length && (
              <p className="record-caption">
                No other members are available to share with.
              </p>
            )}
          </fieldset>
          <fieldset className="inbox-share">
            <legend>Alias routing rules</legend>
            {aliases.map((rule) => (
              <div key={rule.id} className="toolbar-actions">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    onChange={(e) =>
                      setAliases((old) =>
                        old.map((r) =>
                          r.id === rule.id
                            ? { ...r, enabled: e.target.checked }
                            : r,
                        ),
                      )
                    }
                  />
                  <span>
                    <code>{rule.pattern}</code> →{" "}
                    <span className="badge">{rule.label}</span> (p
                    {rule.priority})
                  </span>
                </label>
                <button
                  type="button"
                  className="quiet"
                  onClick={() =>
                    setAliases((old) => old.filter((r) => r.id !== rule.id))
                  }
                >
                  Remove
                </button>
              </div>
            ))}
            <div className="toolbar-actions">
              <input
                placeholder="Pattern (e.g. sponsors@)"
                value={newPattern}
                onChange={(e) => setNewPattern(e.target.value)}
              />
              <input
                placeholder="Tag label (e.g. sponsors)"
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
              />
              <select
                aria-label="Alias assignee"
                value={newAssignee}
                onChange={(e) => setNewAssignee(e.target.value)}
              >
                <option value="">No default assignee</option>
                {memberOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Alias initial status"
                value={newStatus}
                onChange={(e) =>
                  setNewStatus(
                    e.target.value as "" | "open" | "waiting" | "resolved",
                  )
                }
              >
                <option value="">Default status (open)</option>
                <option value="open">Open</option>
                <option value="waiting">Waiting</option>
                <option value="resolved">Resolved</option>
              </select>
              <input
                type="number"
                min={0}
                max={1000}
                aria-label="Alias priority"
                value={newPriority}
                onChange={(e) => setNewPriority(e.target.value)}
              />
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  const pattern = newPattern.trim();
                  const label = newLabel.trim();
                  if (!pattern || !label) return;
                  const parsedPriority = Number(newPriority);
                  const priority =
                    Number.isInteger(parsedPriority) &&
                    parsedPriority >= 0 &&
                    parsedPriority <= 1000
                      ? parsedPriority
                      : 100;
                  setAliases((old) => [
                    ...old,
                    {
                      id: crypto.randomUUID(),
                      pattern,
                      label,
                      assigneeId: newAssignee || null,
                      ...(newStatus ? { initialStatus: newStatus } : {}),
                      priority,
                      enabled: true,
                    },
                  ]);
                  setNewPattern("");
                  setNewLabel("");
                  setNewAssignee("");
                  setNewStatus("");
                  setNewPriority("100");
                }}
              >
                Add alias rule
              </button>
            </div>
          </fieldset>
        </fieldset>
        <button disabled={mutation.busy}>Save mailbox</button>
      </form>
      {m.provider !== "gmail" &&
        m.email &&
        webhookReady &&
        !m.emailConnectionId && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!rotateWebhookSecret.trim() && !rotateApiKey.trim()) return;
            void mutation.run(
              "inbox.mailbox.configureWebhook",
              {
                id: m.id,
                expectedVersion: m.version,
                name: m.name,
                provider: m.provider,
                email: m.email,
                ...(rotateWebhookSecret.trim()
                  ? { webhookSecret: rotateWebhookSecret.trim() }
                  : {}),
                ...(rotateApiKey.trim()
                  ? { apiKey: rotateApiKey.trim() }
                  : {}),
              },
              () => {
                setRotateWebhookSecret("");
                setRotateApiKey("");
                changed();
              },
            );
          }}
        >
          <fieldset className="record-fields" disabled={mutation.busy}>
            <label>
              Rotate webhook signing secret
              <input
                type="password"
                maxLength={8000}
                value={rotateWebhookSecret}
                onChange={(e) => setRotateWebhookSecret(e.target.value)}
                placeholder="Leave blank to keep existing"
              />
            </label>
            <label>
              Rotate outbound API key
              <input
                type="password"
                maxLength={8000}
                value={rotateApiKey}
                onChange={(e) => setRotateApiKey(e.target.value)}
                placeholder="Leave blank to keep existing"
              />
            </label>
          </fieldset>
          <button
            className="quiet"
            disabled={
              mutation.busy ||
              (!rotateWebhookSecret.trim() && !rotateApiKey.trim())
            }
          >
            Update credentials
          </button>
        </form>
      )}
    </section>
  );
}
