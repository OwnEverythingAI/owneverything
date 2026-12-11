import "./crm.css";
import {
  formatDay,
  type WebEmbedPickerProps,
  type WebEmbedRenderProps,
  type WebModule,
  type ModulePageProps,
  type RecordPageProps,
} from "@owneverything/core/web";
import { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  CrmCustomRecord,
  DealRecord,
  RecordId,
} from "@owneverything/contracts";
import { Users } from "@phosphor-icons/react/Users";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Plus } from "@phosphor-icons/react/Plus";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { crmSearch } from "./search-web.ts";
import { formatMinor } from "./money.ts";
import { manifest } from "./index.ts";
import { initialDeals } from "./demo-data.ts";
import { fallbackPipeline, stageTone } from "./use-pipeline.ts";
import { Owen } from "@owneverything/ui";

const LazyLiveCrmPage = lazy(() =>
  import("./live-web.tsx").then((m) => ({ default: m.LiveCrmPage })),
);
const LazyCrmRecordView = lazy(() =>
  import("./record-view.tsx").then((m) => ({ default: m.CrmRecordView })),
);
const LazyCrmHome = lazy(() =>
  import("./home-web.tsx").then((m) => ({ default: m.CrmHome })),
);
const LazyCrmRecordsEmbed = lazy(() =>
  import("./embed-views.tsx").then((m) => ({ default: m.CrmRecordsEmbed })),
);
const LazyCrmRecordsPicker = lazy(() =>
  import("./embed-views.tsx").then((m) => ({ default: m.CrmRecordsPicker })),
);
const LazyCrmListEmbed = lazy(() =>
  import("./embed-views.tsx").then((m) => ({ default: m.CrmListEmbed })),
);
const LazyCrmListPicker = lazy(() =>
  import("./embed-views.tsx").then((m) => ({ default: m.CrmListPicker })),
);

function CrmRecordsEmbedPage(props: WebEmbedRenderProps) {
  return (
    <Suspense fallback={<p role="status"><Owen state="spin" className="oe-owen-inline" />Loading CRM records…</p>}>
      <LazyCrmRecordsEmbed {...props} />
    </Suspense>
  );
}

function CrmRecordsPickerPage(props: WebEmbedPickerProps) {
  return (
    <Suspense fallback={<p role="status"><Owen state="spin" className="oe-owen-inline" />Loading CRM options…</p>}>
      <LazyCrmRecordsPicker {...props} />
    </Suspense>
  );
}

function CrmListEmbedPage(props: WebEmbedRenderProps) {
  return (
    <Suspense fallback={<p role="status"><Owen state="spin" className="oe-owen-inline" />Loading CRM list…</p>}>
      <LazyCrmListEmbed {...props} />
    </Suspense>
  );
}

function CrmListPickerPage(props: WebEmbedPickerProps) {
  return (
    <Suspense fallback={<p role="status"><Owen state="spin" className="oe-owen-inline" />Loading CRM list options…</p>}>
      <LazyCrmListPicker {...props} />
    </Suspense>
  );
}

const CrmRecordsEmbedConfigSchema = z.object({
  entity: z.enum(["company", "contact", "deal"]).default("deal"),
  query: z.string().trim().max(100).optional(),
  stageKey: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

function validateCrmRecordsEmbedConfig(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const parsed = CrmRecordsEmbedConfigSchema.parse(raw);
  return {
    entity: parsed.entity,
    limit: parsed.limit,
    ...(parsed.query ? { query: parsed.query } : {}),
    ...(parsed.entity === "deal" && parsed.stageKey
      ? { stageKey: parsed.stageKey }
      : {}),
  };
}

const CrmListEmbedConfigSchema = z.object({
  listId: RecordId,
  layout: z.enum(["table", "kanban"]).default("table"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

function validateCrmListEmbedConfig(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const parsed = CrmListEmbedConfigSchema.parse(raw);
  return {
    listId: parsed.listId,
    layout: parsed.layout,
    limit: parsed.limit,
  };
}

function CrmRecordPage(props: RecordPageProps) {
  return (
    <Suspense fallback={<p className="module-status" role="status"><Owen state="spin" className="oe-owen-inline" />Loading record…</p>}>
      <LazyCrmRecordView {...props} />
    </Suspense>
  );
}

function CrmHomePage(props: ModulePageProps) {
  return (
    <Suspense fallback={<p className="module-status" role="status"><Owen state="spin" className="oe-owen-inline" />Loading CRM next steps…</p>}>
      <LazyCrmHome {...props} />
    </Suspense>
  );
}

const stages = ["Discovery", "Qualified", "Proposal", "Negotiation", "Won"];
function CrmPage(props: ModulePageProps) {
  return props.actions ? (
    <Suspense fallback={<p className="module-status crm-page-status" role="status"><Owen state="spin" className="oe-owen-inline" />Loading CRM…</p>}>
      <LazyLiveCrmPage {...props} actions={props.actions} />
    </Suspense>
  ) : (
    <DemoCrmPage {...props} />
  );
}
function DemoCrmPage({ Dialog = "dialog" }: ModulePageProps) {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [deals, setDeals] = useState(initialDeals);
  const [query, setQuery] = useState("");
  const [stage, setStage] = useState("All stages");
  const [selected, setSelected] = useState<
    (typeof initialDeals)[number] | null
  >(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = deals.filter(
    (d) =>
      `${d.name} ${d.company} ${d.owner}`
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (stage === "All stages" || d.stage === stage),
  );
  function open(deal: typeof selected) {
    setSelected(deal);
    dialog.current?.showModal();
  }
  return (
    <section className="module-page" aria-labelledby="crm-title">
      <div className="page-heading">
        <div>
          <div className="title-line">
            <h1 id="crm-title">Deals</h1>
            <span className="count">{deals.length}</span>
          </div>
          <p>Deals with their stage, owner, value and expected close.</p>
        </div>
        <div className="toolbar-actions">
          <button
            disabled={!ready}
            className="primary"
            onClick={() => open(null)}
          >
            <Plus size={14} weight="bold" aria-hidden="true" />
            New deal
          </button>
        </div>
      </div>
      <div className="crm-demo-toolbar">
        <label className="search crm-search">
          <MagnifyingGlass size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search deals"
            placeholder="Search deals…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select
          aria-label="Filter stage"
          className={`quiet${stage === "All stages" ? "" : " is-active"}`}
          value={stage}
          onChange={(e) => setStage(e.target.value)}
        >
          <option>All stages</option>
          {stages.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </div>
      <div className="table-scroll">
        <table className="list-table">
          <thead>
            <tr>
              <th>Deal</th>
              <th>Company</th>
              <th>Stage</th>
              <th>Owner</th>
              <th className="numeric">Value</th>
              <th>Close date</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((d) => (
              <tr key={d.id}>
                <td>
                  <button
                    disabled={!ready}
                    className="record-link"
                    onClick={() => open(d)}
                  >
                    {d.name}
                  </button>
                </td>
                <td className="muted">{d.company}</td>
                <td>
                  <span
                    className={`crm-stage crm-tone-${stageTone(fallbackPipeline, d.stage.toLowerCase())}`}
                  >
                    {d.stage}
                  </span>
                </td>
                <td>
                  <span className="crm-owner-cell">
                    <span className="avatar" aria-hidden="true">
                      {d.owner
                        .split(" ")
                        .map((n) => n[0])
                        .join("")}
                    </span>
                    {d.owner}
                  </span>
                </td>
                <td className="numeric">${d.amount.toLocaleString("en-US")}</td>
                <td>
                  <time dateTime={d.date}>{formatDay(d.date)}</time>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {visible.length === 0 && (
          <p className="module-empty">No deals match your search.</p>
        )}
      </div>
      <div className="table-footer">
        <span className="numeric">
          {visible.length} {visible.length === 1 ? "deal" : "deals"}
        </span>
        <span>Fictional demo data · Changes reset on refresh</span>
      </div>
      <Dialog ref={dialog} aria-labelledby="deal-dialog-title">
        <form
          key={selected?.id ?? "new"}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const deal = {
              id: selected?.id ?? Date.now(),
              name: String(f.get("name")).trim(),
              company: String(f.get("company")).trim(),
              stage: String(f.get("stage")),
              owner: String(f.get("owner")).trim(),
              amount: Number(f.get("amount")),
              date: String(f.get("date")),
            };
            if (!deal.name || !deal.company || !deal.owner) return;
            setDeals((ds) =>
              selected
                ? ds.map((d) => (d.id === selected.id ? deal : d))
                : [...ds, deal],
            );
            dialog.current?.close();
          }}
        >
          <h2 id="deal-dialog-title">{selected ? "Edit deal" : "New deal"}</h2>
          <p>Demo only. Changes reset on refresh.</p>
          <label>
            Deal name
            <input name="name" required defaultValue={selected?.name} />
          </label>
          <label>
            Company
            <input name="company" required defaultValue={selected?.company} />
          </label>
          <label>
            Owner
            <input
              name="owner"
              required
              defaultValue={selected?.owner ?? "Maya Chen"}
            />
          </label>
          <label>
            Stage
            <select name="stage" defaultValue={selected?.stage ?? "Discovery"}>
              {stages.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label>
            Value (USD)
            <input
              type="number"
              name="amount"
              required
              min="0"
              step="1"
              defaultValue={selected?.amount ?? 0}
            />
          </label>
          <label>
            Close date
            <input
              type="date"
              name="date"
              required
              defaultValue={selected?.date ?? "2026-11-12"}
            />
          </label>
          <div className="dialog-actions">
            <button
              className="quiet"
              disabled={!ready}
              type="button"
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button disabled={!ready} className="primary" type="submit">
              Save demo deal
            </button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}
export const webModule = {
  manifest,
  title: "CRM",
  description: "Keep customer relationships, contacts, and deals together.",
  component: CrmPage,
  icon: Users,
  viewLabel: "Deals",
  layout: "workspace",
  records: [
    {
      type: "company",
      title: "Company",
      component: CrmRecordPage,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("customer:read")) return null;
        const company = CompanyRecord.nullable().parse(
          await actions.execute("crm.company.get", { id: reference.id }),
        );
        if (!company) return null;
        const subtitle = [company.domain, company.industry]
          .filter(Boolean)
          .join(" · ");
        return {
          title: company.name,
          ...(company.sizeBand ? { status: company.sizeBand } : {}),
          ...(subtitle ? { subtitle } : {}),
        };
      },
    },
    {
      type: "contact",
      title: "Contact",
      component: CrmRecordPage,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("person:read")) return null;
        const contact = ContactRecord.nullable().parse(
          await actions.execute("crm.contact.get", { id: reference.id }),
        );
        if (!contact) return null;
        const subtitle = [contact.title, contact.email]
          .filter(Boolean)
          .join(" · ");
        return {
          title: contact.displayName,
          ...(subtitle ? { subtitle } : {}),
        };
      },
    },
    {
      type: "deal",
      title: "Deal",
      component: CrmRecordPage,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("deal:read")) return null;
        const deal = DealRecord.nullable().parse(
          await actions.execute("crm.deal.get", { id: reference.id }),
        );
        if (!deal) return null;
        return {
          title: deal.name,
          status: deal.stageKey,
          subtitle: formatMinor(deal.valueMinor, deal.currency),
        };
      },
    },
    {
      type: "custom-record",
      title: "Record",
      component: CrmRecordPage,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("customer:read")) return null;
        const record = CrmCustomRecord.nullable().parse(
          await actions.execute("crm.record.get", { id: reference.id }),
        );
        if (!record) return null;
        return {
          title: record.title,
          status: record.objectSlug,
        };
      },
    },
  ],
  embedViews: [
    {
      viewKey: "records",
      title: "CRM records",
      description: "Live filtered table of Companies, Contacts, or Deals.",
      permission: "customer:read",
      validateConfig: validateCrmRecordsEmbedConfig,
      component: CrmRecordsEmbedPage,
      pickerComponent: CrmRecordsPickerPage,
    },
    {
      viewKey: "list",
      title: "CRM list",
      description: "Live view of a CRM list as a table or board.",
      permission: "customer:read",
      validateConfig: validateCrmListEmbedConfig,
      component: CrmListEmbedPage,
      pickerComponent: CrmListPickerPage,
    },
  ],
  search: crmSearch,
  // After other modules' Home views unless a composition says otherwise.
  home: { title: "CRM next steps", component: CrmHomePage, order: 10 },
} satisfies WebModule;
