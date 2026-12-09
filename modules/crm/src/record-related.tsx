import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { RecordLinkPage } from "@owneverything/contracts";
import { errorText, type ActionClient, type RecordPageProps } from "@owneverything/core/web";
import { sentenceCase } from "./web-data.ts";

type Subject = { type: "company" | "contact" | "deal"; id: string };
type Link = z.infer<typeof RecordLinkPage>["rows"][number];
const Named = z.array(
  z.object({ id: z.string(), status: z.string().optional() }).catchall(z.unknown()),
);
const label: Record<string, string> = {
  "support/ticket": "Ticket",
  "projects/task": "Task",
  "projects/project": "Project",
  "documents/document": "Document",
  "inbox/thread": "Email",
};

/** Records linked from CRM, plus other modules' records that point at a company. */
export function RecordRelated({
  actions,
  subject,
  companyId,
  records,
  revision,
  onChanged,
  heading: Heading = "h4",
}: {
  actions: ActionClient;
  subject: Subject;
  companyId: string | null;
  records: RecordPageProps["records"];
  revision: number;
  onChanged(): void;
  /** One level below the section it sits in: `h3` on the record's own page. */
  heading?: "h3" | "h4";
}) {
  const [links, setLinks] = useState<Link[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const epoch = useRef(0);
  const canRead = actions.permissions.includes("activity:read");
  async function load(after?: string) {
    const current = after ? epoch.current : ++epoch.current;
    try {
      const page = RecordLinkPage.parse(
        await actions.execute("crm.link.list", { subject, limit: 25, ...(after ? { after } : {}) }),
      );
      if (current !== epoch.current) return;
      setError("");
      setLinks((previous) => (after ? [...previous, ...page.rows] : page.rows));
      setCursor(page.nextCursor);
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause));
    }
  }
  useEffect(() => {
    if (canRead) void load();
  }, [actions, subject.id, revision, reload]);
  const changed = () => {
    setReload((n) => n + 1);
    onChanged();
  };
  return (
    <div className="crm-related">
      {subject.type === "deal" && <CreateFromDeal actions={actions} dealId={subject.id} companyId={companyId} onCreated={changed} />}
      <section className="crm-related-records" aria-label="Linked records">
        <Heading>
          Linked from CRM <span className="count">{links.length}{cursor ? "+" : ""}</span>
        </Heading>
        {!canRead && <p className="record-caption">You do not have access to CRM links.</p>}
        {error && <p role="alert" className="form-error">{error}</p>}
        {links.map((link) => (
          <div className="crm-related-row" key={link.id}>
            {link.access === "visible" ? (
              <button className="crm-related-link" onClick={() => records.open(link.target)}>
                {link.title}
              </button>
            ) : (
              <span className="crm-restricted">
                {link.access === "restricted" ? "Restricted record" : "Unavailable record"}
              </span>
            )}
            <small>
              {label[`${link.target.module}/${link.target.type}`] ?? link.target.type}
              {link.status ? ` · ${link.status.replace(/_/g, " ")}` : ""}
            </small>
          </div>
        ))}
        {canRead && !links.length && !error && <p className="record-caption">Nothing linked yet.</p>}
        {cursor && (
          <button aria-label="Load more links" onClick={() => void load(cursor)}>
            Load more
          </button>
        )}
      </section>
      {subject.type === "company" && (
        <>
          <ModuleList
            title="Support tickets"
            permission="support:read"
            actions={actions}
            action="support.ticket.list"
            input={{ companyId: subject.id, limit: 25 }}
            name={(row) => String(row["subject"])}
            open={(row) => records.open({ module: "support", type: "ticket", id: row.id })}
            revision={revision}
            heading={Heading}
          />
          <ModuleList
            title="Projects"
            permission="project:read"
            actions={actions}
            action="projects.project.list"
            input={{ companyId: subject.id, limit: 25 }}
            name={(row) => String(row["name"])}
            open={(row) => records.open({ module: "projects", type: "project", id: row.id })}
            revision={revision}
            heading={Heading}
          />
        </>
      )}
    </div>
  );
}

function ModuleList({
  title,
  permission,
  actions,
  action,
  input,
  name,
  open,
  revision,
  heading: Heading,
}: {
  title: string;
  permission: string;
  actions: ActionClient;
  action: string;
  input: unknown;
  name(row: z.infer<typeof Named>[number]): string;
  open(row: z.infer<typeof Named>[number]): void;
  revision: number;
  heading: "h3" | "h4";
}) {
  const [rows, setRows] = useState<z.infer<typeof Named>>([]);
  const [error, setError] = useState("");
  const allowed = actions.permissions.includes(permission);
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    void actions
      .execute(action, input)
      .then((value) => !cancelled && setRows(Named.parse(value)))
      .catch((cause) => !cancelled && setError(errorText(cause)));
    return () => {
      cancelled = true;
    };
  }, [actions, action, JSON.stringify(input), revision]);
  // Without the module's read permission the section is omitted, not hinted at.
  if (!allowed) return null;
  return (
    <section className="crm-related-records" aria-label={title}>
      <Heading>
        {title} <span className="count">{rows.length}</span>
      </Heading>
      {error && <p className="record-caption">{title} are unavailable.</p>}
      {rows.map((row) => (
        <button className="crm-related-row" key={row.id} onClick={() => open(row)}>
          <span>{name(row)}</span>
          <small>{row.status && sentenceCase(row.status)}</small>
        </button>
      ))}
      {!rows.length && !error && <p className="record-caption">None linked to this company.</p>}
    </section>
  );
}

const Projects = z.array(z.object({ id: z.string(), name: z.string(), companyId: z.string().nullable() }));

/** Create a ticket or task through the public actions, linked to the deal atomically. */
function CreateFromDeal({
  actions,
  dealId,
  companyId,
  onCreated,
}: {
  actions: ActionClient;
  dealId: string;
  companyId: string | null;
  onCreated(): void;
}) {
  const [mode, setMode] = useState<"task" | "ticket" | null>(null);
  const [projects, setProjects] = useState<z.infer<typeof Projects>>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const canWrite = actions.permissions.includes("deal:write");
  const canTicket = canWrite && actions.permissions.includes("support:write");
  const canTask = canWrite && actions.permissions.includes("project:write") && actions.permissions.includes("project:read");
  useEffect(() => {
    if (mode !== "task") return;
    void Promise.all([
      companyId ? actions.execute("projects.project.list", { companyId, limit: 50 }) : Promise.resolve([]),
      actions.execute("projects.project.list", { limit: 50 }),
    ])
      .then(([mine, all]) => {
        const rows = [...Projects.parse(mine), ...Projects.parse(all)];
        setProjects(rows.filter((row, i) => rows.findIndex((r) => r.id === row.id) === i));
      })
      .catch((cause) => setError(errorText(cause)));
  }, [mode, companyId]);
  if (!canTicket && !canTask) return null;
  return (
    <section className="crm-create-from" aria-label="Create from deal">
      <div className="crm-entry-actions">
        {canTask && (
          <button aria-pressed={mode === "task"} onClick={() => setMode(mode === "task" ? null : "task")}>
            Create task
          </button>
        )}
        {canTicket && (
          <button aria-pressed={mode === "ticket"} onClick={() => setMode(mode === "ticket" ? null : "ticket")}>
            Create ticket
          </button>
        )}
      </div>
      {status && <p role="status" className="notice success">{status}</p>}
      {mode && (
        <form
          className="record-fields"
          aria-label={mode === "task" ? "New task from deal" : "New ticket from deal"}
          onSubmit={async (event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const text = (key: string) => String(data.get(key) ?? "").trim();
            const action = mode === "task" ? "crm.deal.createTask" : "crm.deal.createTicket";
            const input =
              mode === "task"
                ? {
                    dealId,
                    projectId: text("projectId"),
                    title: text("title"),
                    description: text("description"),
                    dueDate: text("dueDate") || null,
                  }
                : { dealId, subject: text("title"), description: text("description") };
            const fingerprint = JSON.stringify({ action, input });
            if (pending.current?.fingerprint !== fingerprint)
              pending.current = { fingerprint, key: crypto.randomUUID() };
            setSaving(true);
            setError("");
            try {
              await actions.execute(action, input, pending.current.key);
              pending.current = null;
              setStatus(`${mode === "task" ? "Task" : "Ticket"} created and linked to this deal.`);
              setMode(null);
              onCreated();
            } catch (cause) {
              setError(errorText(cause));
            } finally {
              setSaving(false);
            }
          }}
        >
          <p className="record-caption">
            {mode === "ticket"
              ? "The ticket is filed for this deal's company. Its text follows Support's access rules."
              : "The task's text follows the project's access rules."}
          </p>
          <fieldset disabled={saving}>
            {mode === "task" && (
              <label>
                Project
                <select name="projectId" required defaultValue="">
                  <option value="" disabled>
                    Choose a project…
                  </option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                      {project.companyId === companyId ? " · this company" : ""}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              {mode === "task" ? "Task title" : "Ticket subject"}
              <input name="title" required maxLength={200} autoFocus />
            </label>
            <label>
              Description
              <textarea name="description" rows={3} maxLength={mode === "task" ? 4000 : 10000} />
            </label>
            {mode === "task" && (
              <label>
                Due date
                <input type="date" name="dueDate" />
              </label>
            )}
          </fieldset>
          <div className="dialog-actions">
            <button className="quiet" type="button" onClick={() => setMode(null)}>
              Cancel
            </button>
            <button className="primary" disabled={saving}>
              {saving ? "Creating…" : mode === "task" ? "Create linked task" : "Create linked ticket"}
            </button>
            {error && <p role="alert" className="form-error">{error}</p>}
          </div>
        </form>
      )}
    </section>
  );
}
