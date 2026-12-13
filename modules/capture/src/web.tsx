import "./capture.css";
import { ArrowClockwise } from "@phosphor-icons/react/ArrowClockwise";
import { ChartLineUp } from "@phosphor-icons/react/ChartLineUp";
import { FileText } from "@phosphor-icons/react/FileText";
import { Funnel } from "@phosphor-icons/react/Funnel";
import { ListBullets } from "@phosphor-icons/react/ListBullets";
import { Plus } from "@phosphor-icons/react/Plus";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  CaptureAttributionPage,
  CaptureFormRecord,
  CaptureSubmissionPage,
  type CaptureAttributionRecord,
  type CaptureSubmissionRecord,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";

type ViewKey = "forms" | "submissions" | "attributions";

const CaptureView = z.object({
  view: z.enum(["forms", "submissions", "attributions"]).catch("forms"),
});

const VIEW_META: Record<
  ViewKey,
  { label: string; title: string; icon: typeof Funnel; description: string }
> = {
  forms: {
    label: "Forms",
    title: "Capture forms",
    icon: FileText,
    description:
      "Public lead capture endpoints with double opt-in and CRM routing.",
  },
  submissions: {
    label: "Submissions",
    title: "Submissions",
    icon: ListBullets,
    description:
      "Durable lead submissions with verification status and CRM sync state.",
  },
  attributions: {
    label: "Attribution",
    title: "UTM attribution",
    icon: ChartLineUp,
    description: "First-touch and last-touch attribution per captured lead.",
  },
};

function CapturePage(props: ModulePageProps) {
  if (!props.actions) {
    return (
      <section className="module-page" aria-labelledby="capture-title">
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="capture-title">Capture</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <Funnel size={20} aria-hidden="true" />
            <h2>Sign in to manage capture forms</h2>
            <p>This preview contains no form or attribution data.</p>
          </div>
        </div>
      </section>
    );
  }
  return <LiveCapture {...props} actions={props.actions} />;
}

function LiveCapture({
  actions,
  viewState,
  navigation,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [localView, setLocalView] = useState<Record<string, unknown>>({});
  const [forms, setForms] = useState<CaptureFormRecord[] | null>(null);
  const [submissions, setSubmissions] = useState<CaptureSubmissionRecord[]>([]);
  const [attributions, setAttributions] = useState<CaptureAttributionRecord[]>(
    [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<{
    form: CaptureFormRecord | null;
    opened: number;
  }>({ form: null, opened: 0 });
  const [saving, setSaving] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const canWrite = actions.permissions.includes("capture:write");
  const parsedView = CaptureView.parse(viewState?.value ?? localView);
  const view = parsedView.view;
  const meta = VIEW_META[view];

  function selectView(next: ViewKey) {
    const state = next === "forms" ? {} : { view: next };
    setLocalView(state);
    viewState?.replace(state);
    navigation?.close();
  }

  useEffect(() => {
    let cancelled = false;
    setError("");
    setBusy(true);
    const load = async () => {
      try {
        if (view === "forms") {
          const res = await actions.execute("capture.form.list", {
            limit: 100,
          });
          if (!cancelled) setForms(z.array(CaptureFormRecord).parse(res));
        } else if (view === "submissions") {
          const res = await actions.execute("capture.submission.list", {
            limit: 50,
          });
          if (!cancelled) {
            setSubmissions(CaptureSubmissionPage.parse(res).rows);
          }
        } else {
          const res = await actions.execute("capture.attribution.list", {
            limit: 50,
          });
          if (!cancelled) {
            setAttributions(CaptureAttributionPage.parse(res).rows);
          }
        }
      } catch (err) {
        if (!cancelled) setError(errorText(err));
      } finally {
        if (!cancelled) setBusy(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [actions, view, revision]);

  function openFormDialog(form: CaptureFormRecord | null) {
    setEditing((prev) => ({ form, opened: prev.opened + 1 }));
    dialogRef.current?.showModal();
  }

  async function retrySync(submissionId: string) {
    setError("");
    try {
      await actions.execute(
        "capture.submission.retryCrmSync",
        { id: submissionId },
        crypto.randomUUID(),
      );
      setRevision((r) => r + 1);
    } catch (err) {
      setError(errorText(err));
    }
  }

  const nav = (
    <nav aria-label="Capture views">
      <div className="side-nav-group">
        <p className="side-nav-label">Capture</p>
        {(["forms", "submissions", "attributions"] as const).map((key) => {
          const item = VIEW_META[key];
          const Icon = item.icon;
          return (
            <button
              key={key}
              type="button"
              className="side-nav-item"
              aria-current={view === key ? "page" : undefined}
              onClick={() => selectView(key)}
            >
              <Icon size={16} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );

  return (
    <section className="module-page capture-page" aria-labelledby="capture-title">
      {navigation ? navigation.render(nav) : nav}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="capture-title">{meta.title}</h1>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={busy}
            onClick={() => busy || setRevision((r) => r + 1)}
          >
            Refresh
          </button>
          {view === "forms" && canWrite && (
            <button
              type="button"
              className="primary"
              onClick={() => openFormDialog(null)}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New form
            </button>
          )}
        </div>
      </header>
      <p className="view-description">{meta.description}</p>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="view-body" aria-busy={busy}>
        {view === "forms" && forms && (
          <>
            {forms.length === 0 ? (
              <div className="empty-state">
                <FileText size={20} aria-hidden="true" />
                <h2>No capture forms yet</h2>
                <p>Create a form to accept public submissions at /p/f/&lt;slug&gt;.</p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Form</th>
                    <th>Public path</th>
                    <th>Status</th>
                    <th>Double opt-in</th>
                    <th>Deal</th>
                  </tr>
                </thead>
                <tbody>
                  {forms.map((form) => (
                    <tr key={form.id}>
                      <td>
                        {canWrite ? (
                          <button
                            type="button"
                            className="record-link"
                            onClick={() => openFormDialog(form)}
                          >
                            {form.name}
                          </button>
                        ) : (
                          form.name
                        )}
                      </td>
                      <td className="capture-slug">
                        <code>/p/f/{form.slug}</code>
                      </td>
                      <td>
                        <span
                          className={`badge${form.status === "active" ? " success" : ""}`}
                        >
                          {form.status}
                        </span>
                      </td>
                      <td>{form.doubleOptInRequired ? "Required" : "Off"}</td>
                      <td>{form.createDeal ? "Yes" : "No"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {view === "submissions" && (
          <>
            {submissions.length === 0 && !busy ? (
              <div className="empty-state">
                <ListBullets size={20} aria-hidden="true" />
                <h2>No submissions yet</h2>
                <p>Submissions will appear here as leads arrive.</p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Form</th>
                    <th>Status</th>
                    <th>CRM sync</th>
                    <th>Received</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {submissions.map((sub) => (
                    <tr key={sub.id}>
                      <td>{sub.emailNormalized}</td>
                      <td>
                        <code>{sub.formSlug}</code>
                      </td>
                      <td>
                        <span className="badge">{sub.status}</span>
                      </td>
                      <td>
                        <span className="badge">{sub.crmSyncStatus}</span>
                      </td>
                      <td>
                        <time dateTime={sub.receivedAt}>
                          {formatDateTime(sub.receivedAt)}
                        </time>
                      </td>
                      <td>
                        {canWrite &&
                          (sub.status === "received" ||
                            sub.status === "confirmed") &&
                          sub.crmSyncStatus !== "synced" && (
                            <button
                              type="button"
                              className="quiet"
                              onClick={() => void retrySync(sub.id)}
                            >
                              <ArrowClockwise size={14} aria-hidden="true" />
                              Retry CRM sync
                            </button>
                          )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {view === "attributions" && (
          <>
            {attributions.length === 0 && !busy ? (
              <div className="empty-state">
                <ChartLineUp size={20} aria-hidden="true" />
                <h2>No attribution records yet</h2>
                <p>Confirmed or direct submissions record first and last touch.</p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Source / Medium</th>
                    <th>Campaign</th>
                    <th>Touch</th>
                    <th>Occurred</th>
                  </tr>
                </thead>
                <tbody>
                  {attributions.map((attr) => (
                    <tr key={attr.id}>
                      <td>{attr.emailNormalized}</td>
                      <td>
                        {[attr.utmSource, attr.utmMedium]
                          .filter(Boolean)
                          .join(" / ") || "direct"}
                      </td>
                      <td>{attr.utmCampaign ?? "—"}</td>
                      <td>
                        {attr.isFirstTouch && (
                          <span className="badge">First touch</span>
                        )}{" "}
                        {attr.isLastTouch && (
                          <span className="badge">Last touch</span>
                        )}
                      </td>
                      <td>
                        <time dateTime={attr.occurredAt}>
                          {formatDateTime(attr.occurredAt)}
                        </time>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>

      <Dialog
        ref={dialogRef}
        aria-label={editing.form ? "Edit capture form" : "New capture form"}
        className="capture-dialog"
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        <CaptureFormEditor
          key={editing.opened}
          actions={actions}
          form={editing.form}
          busy={saving}
          setBusy={setSaving}
          onDone={(saved) => {
            dialogRef.current?.close();
            if (saved) setRevision((r) => r + 1);
          }}
        />
      </Dialog>
    </section>
  );
}

function CaptureFormEditor({
  actions,
  form,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  form: CaptureFormRecord | null;
  busy: boolean;
  setBusy(value: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());

  return (
    <form
      className="capture-form-grid"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const fd = new FormData(e.currentTarget);
        const name = String(fd.get("name") ?? "").trim();
        const slug = String(fd.get("slug") ?? "").trim();
        const description = String(fd.get("description") ?? "").trim() || null;
        const status = String(fd.get("status") ?? "active") as
          | "active"
          | "paused"
          | "archived";
        const doubleOptInRequired = fd.get("doubleOptInRequired") === "on";
        const confirmationFrom =
          String(fd.get("confirmationFrom") ?? "").trim() || null;
        const createDeal = fd.get("createDeal") === "on";
        const redirectUrl = String(fd.get("redirectUrl") ?? "").trim() || null;
        const successMessage =
          String(fd.get("successMessage") ?? "").trim() || null;

        setBusy(true);
        setError("");
        try {
          if (form) {
            await actions.execute(
              "capture.form.update",
              {
                id: form.id,
                expectedVersion: form.version,
                slug,
                name,
                description,
                status,
                doubleOptInRequired,
                confirmationFrom,
                createDeal,
                redirectUrl,
                successMessage,
              },
              retryKey,
            );
          } else {
            await actions.execute(
              "capture.form.create",
              {
                slug,
                name,
                description,
                status,
                doubleOptInRequired,
                confirmationFrom,
                createDeal,
                redirectUrl,
                successMessage,
              },
              retryKey,
            );
          }
          onDone(true);
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>{form ? `Edit ${form.name}` : "New capture form"}</h2>
      <div className="capture-form-row">
        <div>
          <label htmlFor="cf-name">Name</label>
          <input
            id="cf-name"
            name="name"
            defaultValue={form?.name ?? ""}
            required
          />
        </div>
        <div>
          <label htmlFor="cf-slug">Slug</label>
          <input
            id="cf-slug"
            name="slug"
            defaultValue={form?.slug ?? ""}
            placeholder="contact-us"
            required
          />
        </div>
      </div>
      <div>
        <label htmlFor="cf-desc">Description</label>
        <input
          id="cf-desc"
          name="description"
          defaultValue={form?.description ?? ""}
        />
      </div>
      <div className="capture-form-row">
        <div>
          <label htmlFor="cf-status">Status</label>
          <select
            id="cf-status"
            name="status"
            defaultValue={form?.status ?? "active"}
          >
            <option value="active">Active</option>
            <option value="paused">Paused</option>
            <option value="archived">Archived</option>
          </select>
        </div>
        <div>
          <label htmlFor="cf-from">Confirmation sender email</label>
          <input
            id="cf-from"
            name="confirmationFrom"
            type="email"
            defaultValue={form?.confirmationFrom ?? ""}
            placeholder="noreply@example.com"
          />
        </div>
      </div>
      <div>
        <label htmlFor="cf-redirect">Redirect URL (allowlisted HTTPS)</label>
        <input
          id="cf-redirect"
          name="redirectUrl"
          type="url"
          defaultValue={form?.redirectUrl ?? ""}
        />
      </div>
      <div>
        <label htmlFor="cf-msg">Success message</label>
        <input
          id="cf-msg"
          name="successMessage"
          defaultValue={form?.successMessage ?? ""}
        />
      </div>
      <label className="capture-check">
        <input
          type="checkbox"
          name="doubleOptInRequired"
          defaultChecked={form?.doubleOptInRequired ?? true}
        />
        Require double opt-in confirmation
      </label>
      <label className="capture-check">
        <input
          type="checkbox"
          name="createDeal"
          defaultChecked={form?.createDeal ?? false}
        />
        Create CRM deal automatically
      </label>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="toolbar-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

export const webModule: WebModule = {
  manifest,
  title: "Capture",
  description:
    "Public lead capture forms, double opt-in verification, and UTM attribution.",
  icon: Funnel,
  viewLabel: "Capture views",
  layout: "workspace",
  component: CapturePage,
};
