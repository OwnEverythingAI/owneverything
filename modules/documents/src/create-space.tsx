import { useRef } from "react";
import { DocumentSpace } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import type { Run, Space } from "./web-shared.ts";

export function CreateSpace({
  actions,
  busy,
  run,
  created,
  cancel,
}: {
  actions: ActionClient;
  busy: boolean;
  run: Run;
  created(space: Space): Promise<void>;
  cancel(): void;
}) {
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  return (
    <form
      className="document-create-space"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const form = new FormData(event.currentTarget);
        const input = {
          name: form.get("name"),
          visibility: form.get("visibility"),
        };
        const fingerprint = JSON.stringify(input);
        if (pending.current?.fingerprint !== fingerprint)
          pending.current = { fingerprint, key: crypto.randomUUID() };
        const key = pending.current.key;
        void run(async () => {
          const space = DocumentSpace.parse(
            await actions.execute("documents.space.create", input, key),
          );
          await created(space);
        });
      }}
    >
      <fieldset className="record-fields" disabled={busy}>
        <label>
          Space name
          <input name="name" required maxLength={120} autoFocus />
        </label>
        <label>
          Visibility
          <select name="visibility" aria-label="Visibility">
            <option value="workspace">Workspace · all members</option>
            <option value="private">Private · invited members</option>
          </select>
        </label>
        <p className="record-caption">
          Private spaces are visible only to their owner and invited members.
        </p>
      </fieldset>
      <div className="dialog-actions">
        <button type="button" className="quiet" disabled={busy} onClick={cancel}>
          Cancel
        </button>
        <button className="primary" aria-disabled={busy}>
          {busy ? "Creating…" : "Create space"}
        </button>
      </div>
    </form>
  );
}
