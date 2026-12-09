import "./team.css";
import { useEffect, useState } from "react";
import { UsersThree } from "@phosphor-icons/react/UsersThree";
import { z } from "zod";
import { Invitation, TeamMember } from "@owneverything/contracts";
import { teamManifest } from "@owneverything/core/team-manifest";
import type { ActionClient, ModulePageProps, WebModule } from "@owneverything/core/web";
function Team({ actions }: ModulePageProps) {
  return actions?.permissions.includes("team:manage") ? (
    <TeamAdmin actions={actions} />
  ) : (
    <section>
      <p className="eyebrow">Workspace</p>
      <h1>Team access</h1>
      <p>
        {actions
          ? "Only workspace owners can manage team access."
          : "Sign in to a configured workspace to invite and manage your team."}
      </p>
    </section>
  );
}
function TeamAdmin({ actions }: { actions: ActionClient }) {
  const [members, setMembers] = useState<z.infer<typeof TeamMember>[]>([]);
  const [invites, setInvites] = useState<z.infer<typeof Invitation>[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState("");
  const [notice, setNotice] = useState("");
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
    void load().catch((e) => setError(String(e)));
  }, [actions]);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to save");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="collab-page team-page">
      <h1>Team access</h1>
      <p className="team-lede">
        Owners manage access. Editors create and edit work. Viewers have
        read-only access.
      </p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <div className="collab-card">
        <h2>Invite a teammate</h2>
        <form
          className="collab-row"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(async () => {
              const bytes = crypto.getRandomValues(new Uint8Array(32));
              const token = Array.from(bytes, (b) =>
                b.toString(16).padStart(2, "0"),
              ).join("");
              await actions.execute(
                "team.invitation.create",
                { email: f.get("email"), role: f.get("role"), token },
                crypto.randomUUID(),
              );
              setLink(`${window.location.origin}/invite#${token}`);
            });
          }}
        >
          <label>
            Email
            <input name="email" type="email" required />
          </label>
          <label>
            Role
            <select name="role" aria-label="Role" defaultValue="editor">
              <option value="viewer">Viewer</option>
              <option value="editor">Editor</option>
              <option value="owner">Owner</option>
            </select>
          </label>
          <button className="primary" disabled={busy}>
            Create invitation
          </button>
        </form>
        {link && (
          <label>
            Invitation link · expires in 7 days
            <input
              aria-label="Invitation link"
              readOnly
              value={link}
              onFocus={(e) => e.target.select()}
            />
            <span>
              Copy and share this link with the invited person. No email has
              been sent.
            </span>
          </label>
        )}
      </div>
      <div className="collab-card">
        <h2>Members</h2>
        {members.map((m) => (
          <form
            className="collab-row"
            key={`${m.id}:${m.version}`}
            onSubmit={(e) => {
              e.preventDefault();
              const role = new FormData(e.currentTarget).get("role");
              void run(async () => {
                await actions.execute(
                  "team.member.update",
                  { id: m.id, expectedVersion: m.version, role },
                  crypto.randomUUID(),
                );
                setNotice("Role updated. The member must sign in again.");
              });
            }}
          >
            <div className="collab-grow">
              <strong>{m.name}</strong>
              <p>{m.email}</p>
            </div>
            <label>
              Role
              <select
                name="role"
                aria-label={`Role for ${m.name}`}
                defaultValue={m.role}
              >
                <option value="viewer">Viewer</option>
                <option value="editor">Editor</option>
                <option value="owner">Owner</option>
              </select>
            </label>
            <button disabled={busy}>Save role</button>
            <button
              className="danger"
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await actions.execute(
                    "team.member.update",
                    { id: m.id, expectedVersion: m.version, role: null },
                    crypto.randomUUID(),
                  );
                  setNotice("Workspace access revoked.");
                })
              }
            >
              Revoke access
            </button>
          </form>
        ))}
      </div>
      <div className="collab-card">
        <h2>Invitations</h2>
        {!invites.length && (
          <p className="empty-message">
            No invitations yet. Links you create above are listed here with
            their status.
          </p>
        )}
        {invites.map((i) => (
          <div className="collab-row" key={i.id}>
            <div className="collab-grow">
              <strong>{i.email}</strong>
              <p>
                {i.role} ·{" "}
                {i.status === "pending" &&
                i.expiresAt < new Date().toISOString()
                  ? "expired"
                  : i.status}{" "}
                · expires {new Date(i.expiresAt).toLocaleDateString()}
              </p>
            </div>
            {i.status === "pending" && (
              <button
                className="danger"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await actions.execute(
                      "team.invitation.revoke",
                      { id: i.id, expectedVersion: i.version },
                      crypto.randomUUID(),
                    );
                  })
                }
              >
                Revoke invitation
              </button>
            )}
          </div>
        ))}
      </div>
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
};
