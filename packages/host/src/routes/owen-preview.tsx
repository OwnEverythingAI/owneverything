import { useEffect, useState } from "react";
import {
  DataTable,
  Owen,
  type DataTableColumn,
  type OwenState,
} from "@owneverything/ui";
import { PREVIEW_SLOW_KEY } from "../action-client.ts";
import "./owen-preview.css";

/**
 * A sample page for looking at Owen in the real shell. Local data loads at
 * once, so the waiting states never stay on a product screen; this page holds
 * each one still. Mount at `/owen`: `createFileRoute("/owen")({ ...owenPreviewRoute })`.
 */
export const owenPreviewRoute = {
  head: () => ({ meta: [{ title: "Owen preview · OwnEverything" }] }),
  component: OwenPreview,
};

interface StateSample {
  state: OwenState;
  name: string;
  use: string;
  /** Plays once and comes to rest, so the page offers to play it again. */
  once?: boolean;
}

const STATES: readonly StateSample[] = [
  { state: "idle", name: "Blink", use: "Keeping watch. Nothing is pending." },
  { state: "spin", name: "Spin", use: "The default wait. Table rows and panels." },
  { state: "scan", name: "Scan", use: "Looking something up. Search and duplicate checks." },
  { state: "pulse", name: "Pulse", use: "An agent run in progress." },
  { state: "progress", name: "Progress", use: "Known length. Imports and exports." },
  { state: "wink", name: "Wink", use: "Done. Plays once after a save.", once: true },
  { state: "asleep", name: "Asleep", use: "Empty lists and paused agents." },
  { state: "startled", name: "Startled", use: "Something failed. Plays once.", once: true },
];

interface SampleRow {
  id: string;
  name: string;
  status: string;
  updated: string;
}

const COLUMNS: readonly DataTableColumn<SampleRow>[] = [
  { id: "name", header: "Name", accessorFn: (row) => row.name },
  { id: "status", header: "Status", accessorFn: (row) => row.status },
  { id: "updated", header: "Updated", accessorFn: (row) => row.updated },
];

function OwenPreview() {
  const [progress, setProgress] = useState(65);
  // Changing a key remounts that Owen, which restarts a play-once animation.
  const [plays, setPlays] = useState<Record<string, number>>({});
  const replay = (id: string) =>
    setPlays((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
  // Read after mount: the server render has no browser storage to ask.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    try {
      setSlow(Number(window.localStorage.getItem(PREVIEW_SLOW_KEY) ?? 0) > 0);
    } catch {
      /* Storage is unavailable; the switch stays off. */
    }
  }, []);
  const toggleSlow = (on: boolean) => {
    setSlow(on);
    try {
      if (on) window.localStorage.setItem(PREVIEW_SLOW_KEY, "2000");
      else window.localStorage.removeItem(PREVIEW_SLOW_KEY);
    } catch {
      /* Storage is unavailable; nothing to save. */
    }
  };

  return (
    <section className="module-page" aria-labelledby="owen-title">
      <div className="page-heading">
        <div>
          <h1 id="owen-title">Owen preview</h1>
          <p>
            A sample page, not a product screen. It holds each of Owen's states
            still so you can look at them. Nothing here loads or saves.
          </p>
        </div>
      </div>

      <label className="owen-preview-slow">
        <input
          type="checkbox"
          checked={slow}
          onChange={(event) => toggleSlow(event.target.checked)}
        />
        <span>
          <strong>Slow loading in this browser</strong>
          <small>
            Adds two seconds to every request, so Owen stays on screen while
            real pages load. Turn it off when you are done looking.
          </small>
        </span>
      </label>

      <h2 className="owen-preview-heading">States</h2>
      <ul className="owen-preview-states">
        {STATES.map((sample) => (
          <li key={sample.state}>
            <div className="owen-preview-stage">
              <Owen
                key={plays[sample.state] ?? 0}
                state={sample.state}
                size={72}
                progress={progress / 100}
                label={`Owen: ${sample.name.toLowerCase()}`}
              />
            </div>
            <strong>{sample.name}</strong>
            <p>{sample.use}</p>
            {sample.once && (
              <button type="button" onClick={() => replay(sample.state)}>
                Play again
              </button>
            )}
            {sample.state === "progress" && (
              <label>
                Progress
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={progress}
                  onChange={(event) => setProgress(Number(event.target.value))}
                />
              </label>
            )}
          </li>
        ))}
      </ul>

      <h2 className="owen-preview-heading">In the app</h2>
      <div className="owen-preview-uses">
        <figure>
          <figcaption>Table, loading rows</figcaption>
          <div className="owen-preview-table">
            <DataTable
              ariaLabel="Sample table that is still loading"
              data={[]}
              columns={COLUMNS}
              getRowId={(row) => row.id}
              loading
            />
          </div>
        </figure>

        <figure>
          <figcaption>Approvals, nothing waiting</figcaption>
          <div className="owen-preview-box">
            <div className="empty-state">
              <Owen size={40} />
              <strong>Nothing is waiting for you</strong>
              <p>Owen is keeping watch.</p>
            </div>
          </div>
        </figure>

        <figure>
          <figcaption>Empty list</figcaption>
          <div className="owen-preview-box">
            <div className="empty-state">
              <Owen state="asleep" size={40} />
              <strong>No tickets yet</strong>
              <p>New tickets will appear here.</p>
            </div>
          </div>
        </figure>

        <figure>
          <figcaption>Page, first paint</figcaption>
          <div className="owen-preview-box">
            <div className="empty-state">
              <Owen size={40} />
              <p>Loading…</p>
            </div>
          </div>
        </figure>

        <figure>
          <figcaption>Failed to load</figcaption>
          <div className="owen-preview-box">
            <Owen key={plays["failed"] ?? 0} state="startled" size={24} />
            <span>Couldn't load approvals</span>
            <button type="button" onClick={() => replay("failed")}>
              Play again
            </button>
          </div>
        </figure>

        <figure>
          <figcaption>Agent run status</figcaption>
          <div className="owen-preview-box">
            <span className="badge accent">
              <Owen state="pulse" size={14} />
              Running
            </span>
            <span className="badge">
              <Owen state="asleep" size={14} />
              Paused
            </span>
            <span className="badge success">
              <Owen key={plays["done"] ?? 0} state="wink" size={14} />
              Done
            </span>
            <button type="button" onClick={() => replay("done")}>
              Play again
            </button>
          </div>
        </figure>
      </div>
    </section>
  );
}
