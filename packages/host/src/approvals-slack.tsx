import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MutableRefObject,
} from "react";
import { z } from "zod";
import { WorkspaceConnectionView } from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";
import {
  approvalChannelUpdateInput,
  memberSlackLinks,
  metadataText,
  retryKeyFor,
  slackApp,
  workspaceAppInput,
} from "./approvals-slack-model.ts";

interface SlackSettings {
  /** The member's own active Slack account links. */
  links: WorkspaceConnectionView[];
  /** The workspace's active Slack connection (OAuth or manual bot token). */
  app: WorkspaceConnectionView | null;
}

type RetryKey = { signature: string; key: string } | null;

/**
 * The server answered, so this submission is over: its key is not reused.
 * Only a lost response (no status) keeps the key, so trying again replays
 * whatever the first try did.
 */
function settle(slot: MutableRefObject<RetryKey>, cause?: unknown) {
  if (cause === undefined || typeof (cause as { status?: unknown }).status === "number")
    slot.current = null;
}

/**
 * "Approve from Slack" (ADR 0063): a workspace owner connects Slack (via OAuth
 * or a manual bot token for self-hosted deployments) and optionally configures
 * a shared approval channel. Members see and can unlink their active Slack
 * account link.
 */
export function SlackApprovalSettings({
  actions,
  confirm,
}: {
  actions: ActionClient;
  confirm?: ConfirmAction;
}) {
  const canManageConnections = actions.permissions.includes("connection:manage");
  // Managing the workspace's Slack connection is for owners; the server checks the role itself.
  const mayManageApp =
    canManageConnections && actions.permissions.includes("app:manage");
  const [state, setState] = useState<SlackSettings | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(
    null,
  );
  const [appTeamId, setAppTeamId] = useState("");
  const [botToken, setBotToken] = useState("");
  const [channelId, setChannelId] = useState("");
  const [editChannelId, setEditChannelId] = useState("");
  const appKey = useRef<RetryKey>(null);
  const channelKey = useRef<RetryKey>(null);
  const disconnectKey = useRef<RetryKey>(null);
  const epoch = useRef(0);

  async function load() {
    const current = ++epoch.current;
    try {
      const rows = z
        .array(WorkspaceConnectionView)
        .parse(await actions.execute("workspace.connection.list", { provider: "slack" }));
      if (current !== epoch.current) return;
      const app = slackApp(rows);
      setState({
        links: memberSlackLinks(rows),
        app,
      });
      setEditChannelId(app ? (metadataText(app, "approvalChannelId") ?? "") : "");
      setLoadError("");
    } catch (cause) {
      if (current !== epoch.current) return;
      setLoadError(errorText(cause));
    }
  }
  useEffect(() => {
    void load();
    return () => {
      epoch.current += 1;
    };
  }, [actions]);

  async function run(
    action: string,
    input: unknown,
    slot: MutableRefObject<RetryKey>,
    signature: string,
    done: string,
    after?: () => void,
  ) {
    slot.current = retryKeyFor(slot.current, signature);
    setBusy(true);
    setMessage(null);
    try {
      await actions.execute(action, input, slot.current.key);
      settle(slot);
      after?.();
      setMessage({ text: done, failed: false });
      await load();
    } catch (cause) {
      settle(slot, cause);
      setMessage({ text: errorText(cause), failed: true });
    } finally {
      setBusy(false);
    }
  }

  function connectApp(event: FormEvent) {
    event.preventDefault();
    const built = workspaceAppInput({ teamId: appTeamId, botToken, channelId });
    if ("error" in built) return setMessage({ text: built.error, failed: true });
    void run(
      "workspace.connection.create",
      built.input,
      appKey,
      JSON.stringify(built.input),
      "Slack app saved. Its token is stored encrypted and is not shown again.",
      () => {
        setAppTeamId("");
        setBotToken("");
        setChannelId("");
      },
    );
  }

  function saveChannel(event: FormEvent) {
    event.preventDefault();
    if (!state?.app) return;
    const built = approvalChannelUpdateInput(state.app, editChannelId);
    if ("error" in built) return setMessage({ text: built.error, failed: true });
    void run(
      "workspace.connection.update",
      built.input,
      channelKey,
      JSON.stringify(built.input),
      editChannelId.trim()
        ? "Approval channel updated."
        : "Approval channel cleared.",
    );
  }

  async function disconnect(
    connection: { id: string; version: number },
    request: { title: string; message: string; confirmLabel: string },
    done: string,
  ) {
    if (!(await confirm?.({ ...request, tone: "danger" }))) return;
    // One key per connection version: a retry after a lost response replays the result.
    void run(
      "workspace.connection.disconnect",
      { id: connection.id, expectedVersion: connection.version },
      disconnectKey,
      `disconnect:${connection.id}:${connection.version}`,
      done,
    );
  }

  const interactionsUrl =
    typeof window === "undefined"
      ? "/api/slack/interactions"
      : `${window.location.origin}/api/slack/interactions`;

  return (
    <>
      {loadError && (
        <p role="alert" className="notice danger">
          {loadError}
        </p>
      )}
      {message && (
        <p
          role={message.failed ? "alert" : "status"}
          className={`notice ${message.failed ? "danger" : "success"}`}
        >
          {message.text}
        </p>
      )}

      <section className="module-section" aria-labelledby="slack-app-title">
        <div className="module-section-heading">
          <div>
            <h2 id="slack-app-title">Slack app for this workspace</h2>
            <p>
              Cards are posted through the workspace's Slack connection when an
              agent's action needs approval: to a shared approval channel if you
              name one, and by direct message to each linked member who may
              resolve approvals. A card shows the action, its risk tier, the
              requesting agent and the reason, never the action's input.
            </p>
          </div>
        </div>
        {!mayManageApp ? (
          <p className="module-empty">
            A workspace owner connects Slack for this workspace. Until they
            have, no approval cards are posted.
          </p>
        ) : !state ? (
          !loadError && (
            <p className="module-status" role="status">
              Loading…
            </p>
          )
        ) : state.app ? (
          <div className="approvals-slack-link">
            <div className="approvals-slack-row">
              <dl className="record-properties">
                <dt>Authentication</dt>
                <dd>
                  {state.app.kind === "oauth2"
                    ? `OAuth (${state.app.broker})`
                    : "Manual bot token (stored encrypted, never shown)"}
                </dd>
                <dt>Slack workspace</dt>
                <dd>{metadataText(state.app, "teamId") ?? "Not recorded"}</dd>
                <dt>Channel</dt>
                <dd>
                  {metadataText(state.app, "approvalChannelId")
                    ? `${metadataText(state.app, "approvalChannelId")}. Everyone in this channel sees every card, whether or not they can resolve it.`
                    : "None. Cards go to linked members only."}
                </dd>
              </dl>
              <button
                type="button"
                className="quiet danger"
                disabled={busy || !confirm}
                onClick={() =>
                  void disconnect(
                    state.app!,
                    {
                      title: "Disconnect the Slack app?",
                      message:
                        "Stored credentials are erased and no more approval cards are posted. Cards already in Slack keep working for linked members.",
                      confirmLabel: "Disconnect",
                    },
                    "Slack app disconnected.",
                  )
                }
              >
                Disconnect
              </button>
            </div>
            <form onSubmit={saveChannel}>
              <fieldset className="record-fields" disabled={busy}>
                <label>
                  Approval channel ID (optional)
                  <input
                    maxLength={32}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="C0123456789"
                    value={editChannelId}
                    onChange={(event) => setEditChannelId(event.target.value)}
                  />
                </label>
              </fieldset>
              <div className="dialog-actions">
                <button className="quiet" disabled={busy}>
                  Save channel
                </button>
              </div>
            </form>
          </div>
        ) : (
          <form onSubmit={connectApp}>
            <fieldset className="record-fields" disabled={busy}>
              <label>
                Slack workspace ID
                <input
                  required
                  maxLength={32}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="T0123456789"
                  value={appTeamId}
                  onChange={(event) => setAppTeamId(event.target.value)}
                />
              </label>
              <label>
                Bot User OAuth Token
                <input
                  required
                  type="password"
                  maxLength={260}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="xoxb-…"
                  value={botToken}
                  onChange={(event) => setBotToken(event.target.value)}
                />
              </label>
              <label>
                Approval channel ID (optional)
                <input
                  maxLength={32}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="C0123456789"
                  value={channelId}
                  onChange={(event) => setChannelId(event.target.value)}
                />
              </label>
            </fieldset>
            <p className="approvals-slack-note">
              For hosted workspaces, connect Slack through your OAuth broker.
              For self-hosted workspaces without an OAuth app, create a Slack
              app with the <code>chat:write</code> bot scope, install it in your
              Slack workspace and paste its bot token here. Set its
              Interactivity request URL to <code>{interactionsUrl}</code> and
              its signing secret as{" "}
              <code>OWNEVERYTHING_SLACK_SIGNING_SECRET</code> on this server.
              Invite the app to the channel you name here. Everyone in that
              channel sees every card. Saving stores the token; it does not test
              it against Slack.
            </p>
            <div className="dialog-actions">
              <button className="primary" disabled={busy}>
                Connect Slack app
              </button>
            </div>
          </form>
        )}
      </section>

      <section className="module-section" aria-labelledby="slack-link-title">
        <div className="module-section-heading">
          <div>
            <h2 id="slack-link-title">Your Slack account</h2>
            <p>
              Approve and Reject on a Slack approval card act as the member who
              linked the Slack account that pressed them, with that member's
              current permissions.
            </p>
          </div>
        </div>
        {!state ? (
          !loadError && (
            <p className="module-status" role="status">
              Loading…
            </p>
          )
        ) : state.links.length > 0 ? (
          state.links.map((item) => (
            <div key={item.id} className="approvals-slack-link">
              <div className="approvals-slack-row">
                <dl className="record-properties">
                  <dt>Member ID</dt>
                  <dd>{item.externalAccountId}</dd>
                  <dt>Slack workspace</dt>
                  <dd>{metadataText(item, "teamId")}</dd>
                  <dt>Status</dt>
                  <dd>Linked. Cards pressed from this account act as you.</dd>
                </dl>
                {canManageConnections && (
                  <button
                    type="button"
                    className="quiet danger"
                    disabled={busy || !confirm}
                    onClick={() =>
                      void disconnect(
                        { id: item.id, version: item.version },
                        {
                          title: "Unlink this Slack account?",
                          message:
                            "Cards pressed from this Slack account will no longer act as you, and no more cards are sent to it.",
                          confirmLabel: "Unlink",
                        },
                        "Slack account unlinked.",
                      )
                    }
                  >
                    Unlink
                  </button>
                )}
              </div>
            </div>
          ))
        ) : (
          <p className="module-empty">
            No Slack account is linked to your profile. Connect Slack with OAuth
            to link your account for direct approval cards and Slack button
            actions.
          </p>
        )}
      </section>
    </>
  );
}
