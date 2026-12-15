import "./team.css";
import { useEffect, useRef, useState } from "react";
import { EnvelopeSimple } from "@phosphor-icons/react/EnvelopeSimple";
import { Plus } from "@phosphor-icons/react/Plus";
import { UserMinus } from "@phosphor-icons/react/UserMinus";
import { UsersThree } from "@phosphor-icons/react/UsersThree";
import { X } from "@phosphor-icons/react/X";
import { z } from "zod";
import { Invitation, TeamMember } from "@owneverything/contracts";
import { teamManifest } from "@owneverything/core/team-manifest";
import {
  formatDateTime,
  formatDay,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { Avatar } from "@owneverything/ui";
import { useHostContext } from "./context.ts";
import { HostingBillingLink } from "./shell/hosting-console.tsx";

type Member = z.infer<typeof TeamMember>;
type Invite = z.infer<typeof Invitation>;
const ROLES = [
  ["viewer", "Viewer"],
  ["editor", "Editor"],
  ["owner", "Owner"],
] as const;
const roleLabel = (role: string) =>
  ROLES.find(([value]) => value === role)?.[1] ?? role;
const ROLE_HELP =
  "Owners manage access. Editors create and edit work. Viewers have read-only access.";
const errorText = (e: unknown) =>
  e instanceof Error ? e.message : "Unable to save";

function Team(props: ModulePageProps) {
  const { actions } = props;
  if (!actions)
    return (
      <section className="module-page" aria-labelledby="team-title">
        <div className="page-heading">
          <div>
            <h1 id="team-title">Team</h1>
            <p>{ROLE_HELP}</p>
          </div>
        </div>
        <div className="empty-state">
          <UsersThree size={20} aria-hidden />
          <h2>This preview has no members</h2>
          <p>
            Sign in to a configured workspace to invite and manage your team.
          </p>
        </div>
      </section>
    );
  if (!actions.permissions.includes("team:manage"))
    return (
      <section className="module-page" aria-labelledby="team-title">
        {props.navigation?.render(
          <nav className="side-nav-group" aria-label="Team views">
            <a className="side-nav-item" href="/team" aria-current="page">
              <UsersThree size={16} aria-hidden />
              <span>Access administration</span>
            </a>
          </nav>,
        )}
        <div className="view-body">
          <div className="empty-state page-message">
            <UsersThree size={20} aria-hidden />
            <h1 id="team-title">Team access is for workspace owners</h1>
            <p>Only workspace owners can manage team access.</p>
          </div>
        </div>
      </section>
    );
  return <TeamAdmin {...props} actions={actions} />;
}

function TeamAdmin({
  actions,
  viewState,
  navigation,
  confirm,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [localView, setLocalView] = useState<unknown>("members");
  const view =
    (viewState ? viewState.value["view"] : localView) === "invitations"
      ? "invitations"
      : "members";
  const [members, setMembers] = useState<Member[] | null>(null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  // A new key per opening gives every visit a fresh form.
  const [inviteForm, setInviteForm] = useState(0);
  const [link, setLink] = useState<{ url: string; email: string } | null>(null);
  const [inviteError, setInviteError] = useState("");
  const inviteDialog = useRef<HTMLDialogElement>(null);
  // Seats are unlimited here; the plan itself lives on the hosting console.
  const hostingConsole = useHostContext().workspace.console;

  async function load() {
    const all = async (
      name: string,
      schema: typeof TeamMember | typeof Invitation,
    ) => {
      const rows: unknown[] = [];
      let after: string | undefined;
      for (;;) {
        const batch = z.array(schema).parse(
          await actions.execute(name, {
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        rows.push(...batch);
        if (batch.length < 100) return rows;
        after = batch.at(-1)!.id;
      }
    };
    const [m, i] = await Promise.all([
      all("team.member.list", TeamMember),
      all("team.invitation.list", Invitation),
    ]);
    setMembers(z.array(TeamMember).parse(m));
    setInvites(z.array(Invitation).parse(i));
  }
  useEffect(() => {
    void load().catch((e) => setError(errorText(e)));
  }, [actions]);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function changeRole(m: Member, role: string) {
    if (
      !(await confirm?.({
        title: `Make ${m.name} ${role === "viewer" ? "a" : "an"} ${roleLabel(role).toLowerCase()}?`,
        message: `${m.name} is signed out and must sign in again.`,
        confirmLabel: "Change role",
      }))
    )
      return;
    await run(async () => {
      await actions.execute(
        "team.member.update",
        { id: m.id, expectedVersion: m.version, role },
        crypto.randomUUID(),
      );
      setNotice("Role updated. The member must sign in again.");
    });
  }
  async function revokeMember(m: Member) {
    if (
      !(await confirm?.({
        title: `Revoke access for ${m.name}?`,
        message: `${m.name} is signed out and can no longer open this workspace. Their work stays as it is.`,
        confirmLabel: "Revoke access",
        tone: "danger",
      }))
    )
      return;
    await run(async () => {
      await actions.execute(
        "team.member.update",
        { id: m.id, expectedVersion: m.version, role: null },
        crypto.randomUUID(),
      );
      setNotice("Workspace access revoked.");
    });
  }
  async function revokeInvitation(i: Invite) {
    if (
      !(await confirm?.({
        title: `Revoke the invitation for ${i.email}?`,
        message: "The invitation link stops working. You can invite them again.",
        confirmLabel: "Revoke invitation",
        tone: "danger",
      }))
    )
      return;
    await run(async () => {
      await actions.execute(
        "team.invitation.revoke",
        { id: i.id, expectedVersion: i.version },
        crypto.randomUUID(),
      );
      setNotice("Invitation revoked.");
    });
  }
  async function invite(form: FormData) {
    setBusy(true);
    setInviteError("");
    setError("");
    setNotice("");
    try {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const token = Array.from(bytes, (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      await actions.execute(
        "team.invitation.create",
        { email: form.get("email"), role: form.get("role"), token },
        crypto.randomUUID(),
      );
      setLink({
        url: `${window.location.origin}/invite#${token}`,
        email: String(form.get("email")),
      });
      // The invitation exists; a failed reload belongs on the page, not in the form.
      await load().catch((e) => setError(errorText(e)));
    } catch (e) {
      setInviteError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const invitationState = (i: Invite) =>
    i.status === "pending" && i.expiresAt < new Date().toISOString()
      ? "expired"
      : i.status;
  const pendingInvites = invites.filter((i) => invitationState(i) === "pending").length;
  const item = (
    value: "members" | "invitations",
    label: string,
    Icon: typeof UsersThree,
    count: number | undefined,
  ) => (
    <button
      type="button"
      className="side-nav-item"
      aria-current={view === value ? "page" : undefined}
      onClick={() => {
        if (viewState) viewState.replace(value === "members" ? {} : { view: value });
        else setLocalView(value);
        navigation?.close();
      }}
    >
      <Icon size={16} aria-hidden />
      <span>{label}</span>
      {count ? <span className="side-nav-count">{count}</span> : null}
    </button>
  );
  const nav = (
    <nav className="side-nav-group" aria-label="Team views">
      <p className="side-nav-label">Access</p>
      {item("members", "Members", UsersThree, members?.length)}
      {item("invitations", "Invitations", EnvelopeSimple, pendingInvites)}
    </nav>
  );

  return (
    <section className="module-page team-page" aria-labelledby="team-title">
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="team-title">
            {view === "members" ? "Members" : "Invitations"}
          </h1>
          {members && (view === "members" || pendingInvites > 0) && (
            <span className="count">
              {view === "members" ? members.length : `${pendingInvites} pending`}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          {hostingConsole && (
            <HostingBillingLink
              consoleUrl={hostingConsole.url}
              className="button-link"
            />
          )}
          <button
            className="primary"
            onClick={() => {
              setLink(null);
              setInviteError("");
              setInviteForm((value) => value + 1);
              inviteDialog.current?.showModal();
            }}
          >
            <Plus size={14} weight="bold" aria-hidden />
            Invite teammate
          </button>
        </div>
      </header>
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
      <div className="view-body" aria-busy={busy}>
        {!members && !error && (
          <p role="status" className="module-status">
            Loading team…
          </p>
        )}
        {members && view === "members" && (
          <table className="list-table team-table" aria-label="Members">
            <thead>
              <tr>
                <th>Name</th>
                <th className="team-email">Email</th>
                <th>Role</th>
                <th className="actions-col">
                  <span className="sr-only">Revoke access</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id}>
                  <td className="team-name" title={m.name}>
                    <span className="team-member">
                      <Avatar name={m.name} />
                      <span>
                        {m.name}
                        <small>{m.email}</small>
                      </span>
                    </span>
                  </td>
                  <td className="muted team-email" title={m.email}>
                    {m.email}
                  </td>
                  <td>
                    <select
                      className="quiet"
                      aria-label={`Role for ${m.name}`}
                      value={m.role}
                      disabled={busy}
                      onChange={(e) => void changeRole(m, e.target.value)}
                    >
                      {ROLES.map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="actions-col">
                    <button
                      className="icon-button"
                      aria-label={`Revoke access for ${m.name}`}
                      title="Revoke access"
                      disabled={busy}
                      onClick={() => void revokeMember(m)}
                    >
                      <UserMinus size={16} aria-hidden />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {members && view === "invitations" && invites.length > 0 && (
          <table className="list-table team-table" aria-label="Invitations">
            <thead>
              <tr>
                <th>Email</th>
                <th className="team-invite-role col-secondary">Role</th>
                <th>Status</th>
                <th className="team-invite-expires col-secondary">Expires</th>
                <th className="actions-col">
                  <span className="sr-only">Revoke invitation</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {invites.map((i) => {
                const state = invitationState(i);
                return (
                  <tr key={i.id}>
                    <td className="team-invite-email" title={i.email}>
                      {i.email}
                      <small>
                        {roleLabel(i.role)} ·{" "}
                        {new Date(i.expiresAt) < new Date() ? "expired" : "expires"}{" "}
                        <time dateTime={i.expiresAt}>
                          {formatDay(new Date(i.expiresAt))}
                        </time>
                      </small>
                    </td>
                    <td className="muted team-invite-role col-secondary">{roleLabel(i.role)}</td>
                    <td>
                      <span
                        className={`badge${state === "pending" ? " accent" : state === "accepted" ? " success" : ""}`}
                      >
                        {state[0]!.toUpperCase() + state.slice(1)}
                      </span>
                    </td>
                    <td className="team-invite-expires col-secondary">
                      <time dateTime={i.expiresAt}>
                        {formatDateTime(i.expiresAt)}
                      </time>
                    </td>
                    <td className="actions-col">
                      {state === "pending" && (
                        <button
                          className="icon-button"
                          aria-label={`Revoke invitation for ${i.email}`}
                          title="Revoke invitation"
                          disabled={busy}
                          onClick={() => void revokeInvitation(i)}
                        >
                          <X size={16} aria-hidden />
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {members && view === "invitations" && invites.length === 0 && (
          <div className="empty-state">
            <EnvelopeSimple size={20} aria-hidden />
            <h2>No invitations yet</h2>
            <p>
              Invitation links you create are listed here with their status.
              Nothing is emailed: you share each link yourself.
            </p>
          </div>
        )}
      </div>
      <div className="view-footer">
        <span>
          {view === "members"
            ? ROLE_HELP
            : "An invitation link works for seven days and is shown only when it is created."}
        </span>
      </div>

      <Dialog
        ref={inviteDialog}
        aria-label="Invite teammate"
        aria-busy={busy}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
        // The link is a credential: it leaves the page when the dialog closes.
        onClose={() => {
          setLink(null);
          setInviteError("");
        }}
      >
        {link ? (
          <form method="dialog" key={inviteForm}>
            <h2>Invitation created</h2>
            <p>
              Copy this link and share it with {link.email}. No email has been
              sent. It expires in 7 days and is not shown again.
            </p>
            <fieldset className="record-fields">
              <label>
                Invitation link
                <input
                  readOnly
                  autoFocus
                  value={link.url}
                  onFocus={(e) => e.target.select()}
                />
              </label>
            </fieldset>
            <div className="dialog-actions">
              <button className="primary">Done</button>
            </div>
          </form>
        ) : (
          <form
            key={inviteForm}
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void invite(new FormData(e.currentTarget));
            }}
          >
            <h2>Invite teammate</h2>
            <fieldset className="record-fields">
              <label>
                Email
                <input name="email" type="email" required autoFocus />
              </label>
              <label>
                Role
                <select name="role" defaultValue="editor">
                  {ROLES.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
            <p>
              {ROLE_HELP} Creating the invitation gives you a link to share;
              no email is sent.
            </p>
            {inviteError && (
              <p className="notice danger" role="alert">
                {inviteError}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => inviteDialog.current?.close()}
              >
                Cancel
              </button>
              <button className="primary" disabled={busy}>
                Create invitation
              </button>
            </div>
          </form>
        )}
      </Dialog>
    </section>
  );
}

export const webModule: WebModule = {
  manifest: teamManifest,
  title: "Team",
  description: "Invitations, members, and workspace roles.",
  viewLabel: "Access administration",
  icon: UsersThree,
  component: Team,
  layout: "workspace",
};
