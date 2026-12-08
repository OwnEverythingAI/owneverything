import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { ActionClient } from "@owneverything/core/web";
import { type Space, type Run } from "./web-shared.ts";
export function Sharing({
  space,
  actions,
  busy,
  run,
  changed,
}: {
  space: Space;
  actions: ActionClient;
  busy: boolean;
  run: Run;
  changed: () => Promise<unknown>;
}) {
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  async function share(userId: string, role: "viewer" | "editor" | null) {
    const input = {
      id: space.id,
      expectedVersion: space.version,
      userId,
      role,
    };
    const fingerprint = JSON.stringify(input);
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, key: crypto.randomUUID() };
    await actions.execute("documents.space.share", input, pending.current.key);
    await changed();
    pending.current = null;
  }
  const [members, setMembers] = useState<{ id: string; name: string }[]>([]),
    [grants, setGrants] = useState<{ userId: string; role: string }[]>([]),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void (async () => {
      const people: { id: string; name: string }[] = [];
      let after: string | undefined;
      for (;;) {
        const batch = z
          .array(z.object({ id: z.string(), name: z.string() }))
          .parse(
            await actions.execute("workspace.member.list", {
              limit: 100,
              ...(after ? { after } : {}),
            }),
          );
        people.push(...batch);
        if (batch.length < 100) break;
        after = batch.at(-1)!.id;
      }
      const g = z
        .array(z.object({ userId: z.string(), role: z.string() }))
        .parse(
          await actions.execute("documents.space.members", { id: space.id }),
        );
      if (active) {
        setMembers(people);
        setGrants(g);
      }
    })().catch((e) => {
      if (active) setError(String(e));
    });
    return () => {
      active = false;
    };
  }, [space.id, space.version, actions]);
  return (
    <section className="document-sharing">
      <h3>Manage private space members</h3>
      {error && <p role="alert">{error}</p>}
      <form
        className="document-form-row"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void run(async () => {
            await share(
              String(f.get("userId")),
              f.get("role") === "editor" ? "editor" : "viewer",
            );
          });
        }}
      >
        <label>
          Member
          <select aria-label="Member" name="userId" required>
            {members
              .filter((m) => m.id !== space.ownerId)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          Space role
          <select aria-label="Space role" name="role">
            <option value="viewer">Read only</option>
            <option value="editor">Can edit</option>
          </select>
        </label>
        <button disabled={busy || members.length < 2}>Grant access</button>
      </form>
      <p className="record-caption">
        Workspace viewers remain read-only even with an editor grant.
      </p>
      {grants.map((g) => (
        <div className="document-grant-row" key={g.userId}>
          <span className="document-grant-name">
            {members.find((m) => m.id === g.userId)?.name ?? "Former member"} ·{" "}
            {g.role}
          </span>
          <button
            className="danger"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await share(g.userId, null);
              })
            }
          >
            Remove space access
          </button>
        </div>
      ))}
    </section>
  );
}
