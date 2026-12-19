import "./billing.css";
import { ArrowLeft } from "@phosphor-icons/react/ArrowLeft";
import { CurrencyDollar } from "@phosphor-icons/react/CurrencyDollar";
import { LinkSimple } from "@phosphor-icons/react/LinkSimple";
import { PaperPlaneTilt } from "@phosphor-icons/react/PaperPlaneTilt";
import { Plus } from "@phosphor-icons/react/Plus";
import { Prohibit } from "@phosphor-icons/react/Prohibit";
import { Receipt } from "@phosphor-icons/react/Receipt";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  BillingInvoiceDetailView,
  BillingInvoicePage,
  BillingInvoiceStatus,
  BillingInvoiceSummaryView,
  BillingPaymentMethod,
  BillingUnappliedPaymentPage,
  BillingUnappliedPaymentView,
  CompanyRecord,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  formatDay,
  parsePendingApprovalOutcome,
  type ActionClient,
  type ModulePageProps,
  type PendingApprovalOutcomeDescriptor,
  type WebModule,
} from "@owneverything/core/web";
import {
  currencyFractionDigits,
  formatMinorUnits,
  parseMajorUnitsToMinor,
} from "./currency.ts";
import { manifest } from "./index.ts";

type InvoiceSummary = z.infer<typeof BillingInvoiceSummaryView>;
type InvoiceDetail = z.infer<typeof BillingInvoiceDetailView>;
type InvoiceStatus = z.infer<typeof BillingInvoiceStatus>;
type PaymentMethod = z.infer<typeof BillingPaymentMethod>;
type UnappliedPayment = z.infer<typeof BillingUnappliedPaymentView>;

const UNAPPLIED_REASON_LABELS: Record<UnappliedPayment["reason"], string> = {
  invoice_not_found: "Invoice not found",
  invoice_void: "Invoice voided",
  invoice_paid: "Already paid",
  invoice_draft: "Invoice still draft",
  currency_mismatch: "Currency mismatch",
  amount_exceeds_balance: "Overpayment",
  external_ref_mismatch: "Reference mismatch",
};

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const PAGE_SIZE = 50;

const BillingViewState = z.object({
  status: BillingInvoiceStatus.optional().catch(undefined),
  invoiceId: z.uuid().optional().catch(undefined),
});

const STATUS_LABELS: Record<InvoiceStatus, string> = {
  draft: "Draft",
  sent: "Sent",
  partially_paid: "Partially paid",
  paid: "Paid",
  void: "Void",
};

const STATUS_BADGE_CLASS: Record<InvoiceStatus, string> = {
  draft: "badge",
  sent: "badge info",
  partially_paid: "badge warning",
  paid: "badge success",
  void: "badge",
};

function formatMoney(amountMinor: number, currency: string): string {
  return formatMinorUnits(amountMinor, currency);
}

function safePaymentHref(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function BillingPage(props: ModulePageProps) {
  if (props.actions) {
    return <LiveBilling {...props} actions={props.actions} />;
  }
  return (
    <section className="module-page billing-page" aria-labelledby="billing-title">
      <div className="page-heading">
        <div>
          <h1 id="billing-title">Billing</h1>
          <p>
            Invoices, minor-unit line items, hosted payment links, outbound
            invoice email, and payment tracking.
          </p>
        </div>
      </div>
      <div className="empty-state">
        <Receipt size={20} aria-hidden="true" />
        <h2>This preview contains no invoice data</h2>
        <p>Sign in to a workspace to create and send invoices.</p>
      </div>
    </section>
  );
}

interface DraftLineItem {
  key: string;
  description: string;
  quantity: string;
  unitAmountMajor: string;
}

function makeDraftLine(): DraftLineItem {
  return {
    key: crypto.randomUUID(),
    description: "",
    quantity: "1",
    unitAmountMajor: "0.00",
  };
}

function parseMajorToMinor(raw: string, currency: string): number | null {
  return parseMajorUnitsToMinor(raw, currency);
}

function LiveBilling({
  actions,
  confirm,
  viewState,
  navigation,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [localState, setLocalState] = useState<Record<string, unknown>>({});
  const [rows, setRows] = useState<InvoiceSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<InvoiceDetail | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [pendingApproval, setPendingApproval] =
    useState<PendingApprovalOutcomeDescriptor | null>(null);
  const [companies, setCompanies] = useState<{ id: string; name: string }[]>([]);
  const [unappliedPayments, setUnappliedPayments] = useState<UnappliedPayment[]>(
    [],
  );
  const [dialogMode, setDialogMode] = useState<
    | null
    | { kind: "create" }
    | { kind: "send"; invoice: InvoiceDetail }
    | { kind: "payment"; invoice: InvoiceDetail }
    | { kind: "resolve-unapplied"; payment: UnappliedPayment }
  >(null);
  const [dialogOpened, setDialogOpened] = useState(0);
  const [saving, setSaving] = useState(false);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const canWrite = actions.permissions.includes("billing:write");
  const canSend = actions.permissions.includes("billing:send");
  const canManage = actions.permissions.includes("billing:manage");
  const canReadCompanies = actions.permissions.includes("customer:read");

  const link = BillingViewState.parse(viewState?.value ?? localState);
  const activeStatus = link.status;
  const activeInvoiceId = link.invoiceId;

  function updateView(next: { status?: InvoiceStatus | undefined; invoiceId?: string | undefined }) {
    const merged = {
      status: next.status === undefined ? activeStatus : next.status,
      invoiceId: next.invoiceId === undefined ? activeInvoiceId : next.invoiceId,
    };
    const state: Record<string, unknown> = {};
    if (merged.status) state["status"] = merged.status;
    if (merged.invoiceId) state["invoiceId"] = merged.invoiceId;
    setLocalState(state);
    viewState?.replace(state);
  }

  const refresh = () => setRevision((v) => v + 1);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "billing") refresh();
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () =>
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
  }, []);

  useEffect(() => {
    if (!canReadCompanies) return;
    let cancelled = false;
    void actions
      .execute("crm.company.list", {})
      .then((value) => {
        if (!cancelled) {
          setCompanies(
            z
              .array(CompanyRecord)
              .parse(value)
              .map((c) => ({ id: c.id, name: c.name })),
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [actions, canReadCompanies]);

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    setError("");
    void actions
      .execute("billing.invoice.list", {
        limit: PAGE_SIZE,
        ...(activeStatus ? { status: activeStatus } : {}),
      })
      .then((value) => {
        if (cancelled) return;
        const page = BillingInvoicePage.parse(value);
        setRows(page.rows as InvoiceSummary[]);
        setNextCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, activeStatus, revision]);

  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("billing.unappliedPayment.list", {
        status: "open",
        limit: 25,
      })
      .then((value) => {
        if (cancelled) return;
        const page = BillingUnappliedPaymentPage.parse(value);
        setUnappliedPayments(page.rows as UnappliedPayment[]);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);

  useEffect(() => {
    if (!activeInvoiceId) {
      setSelected(null);
      setDetailError("");
      setPendingApproval(null);
      return;
    }
    let cancelled = false;
    setDetailBusy(true);
    setDetailError("");
    setPendingApproval(null);
    void actions
      .execute("billing.invoice.get", { id: activeInvoiceId })
      .then((value) => {
        if (!cancelled) setSelected(BillingInvoiceDetailView.parse(value));
      })
      .catch((cause) => {
        if (!cancelled) setDetailError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setDetailBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, activeInvoiceId, revision]);

  async function loadMore() {
    if (!nextCursor || busy) return;
    setBusy(true);
    setError("");
    try {
      const page = BillingInvoicePage.parse(
        await actions.execute("billing.invoice.list", {
          limit: PAGE_SIZE,
          cursor: nextCursor,
          ...(activeStatus ? { status: activeStatus } : {}),
        }),
      );
      setRows((prev) => [
        ...prev,
        ...(page.rows as InvoiceSummary[]).filter(
          (row) => !prev.some((existing) => existing.id === row.id),
        ),
      ]);
      setNextCursor(page.nextCursor);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  function openDialog(
    mode:
      | { kind: "create" }
      | { kind: "send"; invoice: InvoiceDetail }
      | { kind: "payment"; invoice: InvoiceDetail }
      | { kind: "resolve-unapplied"; payment: UnappliedPayment },
  ) {
    setDialogMode(mode);
    setDialogOpened((v) => v + 1);
    dialogRef.current?.showModal();
  }

  function closeDialog(saved: boolean) {
    dialogRef.current?.close();
    setDialogMode(null);
    if (saved) refresh();
  }

  async function handleCreatePaymentLink(invoice: InvoiceDetail) {
    if (saving) return;
    setSaving(true);
    setDetailError("");
    setPendingApproval(null);
    try {
      const result = await actions.execute(
        "billing.invoice.createPaymentLink",
        { id: invoice.id, expectedVersion: invoice.version },
        crypto.randomUUID(),
      );
      const pending = parsePendingApprovalOutcome(result);
      if (pending) {
        setPendingApproval(pending);
        return;
      }
      refresh();
    } catch (cause) {
      setDetailError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function handleVoid(invoice: InvoiceDetail) {
    if (saving) return;
    const confirmed = confirm
      ? await confirm({
          title: `Void ${invoice.invoiceNumber}?`,
          message:
            "Voiding permanently cancels this unpaid invoice and prevents further payments.",
          confirmLabel: "Void invoice",
          tone: "danger",
        })
      : true;
    if (!confirmed) return;
    setSaving(true);
    setDetailError("");
    setPendingApproval(null);
    try {
      const result = await actions.execute(
        "billing.invoice.void",
        { id: invoice.id, expectedVersion: invoice.version },
        crypto.randomUUID(),
      );
      const pending = parsePendingApprovalOutcome(result);
      if (pending) {
        setPendingApproval(pending);
        return;
      }
      refresh();
    } catch (cause) {
      setDetailError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  const companyName = (companyId: string) =>
    companies.find((c) => c.id === companyId)?.name ?? companyId.slice(0, 8);

  const nav = (
    <nav aria-label="Billing views">
      <div className="side-nav-group">
        <p className="side-nav-label">Invoices</p>
        {(
          [
            [undefined, "All invoices"],
            ["draft", "Draft"],
            ["sent", "Sent"],
            ["partially_paid", "Partially paid"],
            ["paid", "Paid"],
            ["void", "Void"],
          ] as const
        ).map(([statusValue, label]) => (
          <button
            key={label}
            type="button"
            className="side-nav-item"
            aria-current={activeStatus === statusValue ? "page" : undefined}
            onClick={() => {
              updateView({ status: statusValue, invoiceId: undefined });
              navigation?.close();
            }}
          >
            <Receipt size={16} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </div>
    </nav>
  );

  const paymentHref = selected ? safePaymentHref(selected.paymentLinkUrl) : null;

  return (
    <section
      className="module-page billing-page"
      aria-labelledby="billing-title"
    >
      {navigation ? navigation.render(nav) : nav}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="billing-title">
            {activeStatus ? `${STATUS_LABELS[activeStatus]} invoices` : "Billing"}
          </h1>
          <span className="count">
            {rows.length}
            {nextCursor ? "+" : ""}
          </span>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-busy={busy}
            onClick={() => busy || refresh()}
          >
            Refresh
          </button>
          {canWrite && (
            <button
              type="button"
              className="primary"
              onClick={() => openDialog({ kind: "create" })}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New invoice
            </button>
          )}
        </div>
      </header>
      <p className="view-description">
        Sequential invoices, integer minor-unit line items, hosted payment
        links, outbound invoice emails, and recorded payments.
      </p>

      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}

      {activeInvoiceId ? (
        <div className="billing-detail-panel">
          <div>
            <button
              type="button"
              className="quiet"
              onClick={() => updateView({ invoiceId: undefined })}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              Back to invoices
            </button>
          </div>
          {detailError && (
            <p className="notice danger" role="alert">
              {detailError}
            </p>
          )}
          {pendingApproval && (
            <div className="notice warn" role="status">
              <span>
                {pendingApproval.message}{" "}
                <a href={pendingApproval.approvalUrl}>Review in Approvals</a>
              </span>
            </div>
          )}
          {detailBusy && !selected && (
            <p role="status" className="module-status">
              Loading invoice…
            </p>
          )}
          {selected && (
            <>
              <div className="billing-detail-header">
                <div className="billing-detail-title">
                  <h2>{selected.invoiceNumber}</h2>
                  <span className={STATUS_BADGE_CLASS[selected.status]}>
                    {STATUS_LABELS[selected.status]}
                  </span>
                </div>
                <div className="billing-detail-actions">
                  {canSend &&
                    selected.status !== "paid" &&
                    selected.status !== "void" &&
                    selected.emailStatus !== "queued" &&
                    selected.emailStatus !== "sending" && (
                      <button
                        type="button"
                        className="primary"
                        disabled={saving}
                        onClick={() =>
                          openDialog({ kind: "send", invoice: selected })
                        }
                      >
                        <PaperPlaneTilt size={14} aria-hidden="true" />
                        {selected.status === "draft"
                          ? "Send invoice"
                          : "Resend email"}
                      </button>
                    )}
                  {canSend &&
                    (selected.status === "sent" ||
                      selected.status === "partially_paid") &&
                    selected.balanceDueMinor > 0 &&
                    selected.paymentLinkStatus !== "created" &&
                    selected.paymentLinkStatus !== "queued" && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={saving}
                        onClick={() => void handleCreatePaymentLink(selected)}
                      >
                        <LinkSimple size={14} aria-hidden="true" />
                        Create payment link
                      </button>
                    )}
                  {canManage &&
                    (selected.status === "sent" ||
                      selected.status === "partially_paid") &&
                    selected.balanceDueMinor > 0 && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={saving}
                        onClick={() =>
                          openDialog({ kind: "payment", invoice: selected })
                        }
                      >
                        <CurrencyDollar size={14} aria-hidden="true" />
                        Record payment
                      </button>
                    )}
                  {canManage &&
                    selected.status !== "paid" &&
                    selected.status !== "void" &&
                    selected.paidMinor === 0 && (
                      <button
                        type="button"
                        className="quiet danger"
                        disabled={saving}
                        onClick={() => void handleVoid(selected)}
                      >
                        <Prohibit size={14} aria-hidden="true" />
                        Void
                      </button>
                    )}
                </div>
              </div>

              <div className="billing-section">
                <dl className="record-properties">
                  <dt>Company</dt>
                  <dd>{companyName(selected.companyId)}</dd>
                  <dt>Recipient</dt>
                  <dd>
                    {selected.recipientEmail ?? (
                      <span className="muted">Not set</span>
                    )}
                  </dd>
                  <dt>Issue date</dt>
                  <dd>{formatDay(selected.issueDate)}</dd>
                  <dt>Due date</dt>
                  <dd>{formatDay(selected.dueDate)}</dd>
                  <dt>Total</dt>
                  <dd>{formatMoney(selected.totalMinor, selected.currency)}</dd>
                  <dt>Paid</dt>
                  <dd>{formatMoney(selected.paidMinor, selected.currency)}</dd>
                  <dt>Balance due</dt>
                  <dd>
                    <strong>
                      {formatMoney(selected.balanceDueMinor, selected.currency)}
                    </strong>
                  </dd>
                  <dt>Email status</dt>
                  <dd>{selected.emailStatus}</dd>
                  <dt>Payment link</dt>
                  <dd>
                    {paymentHref ? (
                      <a
                        className="billing-payment-link"
                        href={paymentHref}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {paymentHref}
                      </a>
                    ) : (
                      selected.paymentLinkStatus
                    )}
                  </dd>
                </dl>
                {selected.note && <p className="record-caption">{selected.note}</p>}
              </div>

              <div className="billing-section">
                <h3>Line items</h3>
                <table className="list-table">
                  <thead>
                    <tr>
                      <th>Description</th>
                      <th className="billing-amount">Qty</th>
                      <th className="billing-amount">Unit</th>
                      <th className="billing-amount">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.lineItems.map((item) => (
                      <tr key={item.id}>
                        <td>{item.description}</td>
                        <td className="billing-amount">{item.quantity}</td>
                        <td className="billing-amount">
                          {formatMoney(item.unitAmountMinor, selected.currency)}
                        </td>
                        <td className="billing-amount">
                          {formatMoney(item.lineTotalMinor, selected.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="billing-section">
                <h3>Payments</h3>
                {selected.payments.length === 0 ? (
                  <p className="muted">No payments recorded yet.</p>
                ) : (
                  <table className="list-table">
                    <thead>
                      <tr>
                        <th>Received</th>
                        <th>Method</th>
                        <th>Reference</th>
                        <th className="billing-amount">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selected.payments.map((payment) => (
                        <tr key={payment.id}>
                          <td>{formatDateTime(payment.receivedAt)}</td>
                          <td>{payment.method}</td>
                          <td>{payment.externalRef ?? "—"}</td>
                          <td className="billing-amount">
                            {formatMoney(payment.amountMinor, payment.currency)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          {unappliedPayments.length > 0 && (
            <section
              className="billing-section"
              aria-labelledby="billing-unapplied-title"
            >
              <p className="notice warning" role="status" id="billing-unapplied-title">
                {unappliedPayments.length} unapplied inbound{" "}
                {unappliedPayments.length === 1 ? "payment" : "payments"}{" "}
                requiring reconciliation (refund or manual resolution).
              </p>
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Received</th>
                    <th>Reason</th>
                    <th>External ref</th>
                    <th className="billing-amount">Amount</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {unappliedPayments.map((payment) => (
                    <tr key={payment.id}>
                      <td>{formatDateTime(payment.receivedAt)}</td>
                      <td>
                        <span className="badge warning">
                          {UNAPPLIED_REASON_LABELS[payment.reason]}
                        </span>
                      </td>
                      <td>{payment.externalRef}</td>
                      <td className="billing-amount">
                        {formatMoney(payment.amountMinor, payment.currency)}
                      </td>
                      <td>
                        <div className="toolbar-actions">
                          {payment.invoiceId && (
                            <button
                              type="button"
                              className="quiet"
                              onClick={() =>
                                updateView({ invoiceId: payment.invoiceId ?? undefined })
                              }
                            >
                              View invoice
                            </button>
                          )}
                          {canManage && (
                            <button
                              type="button"
                              className="quiet"
                              disabled={saving}
                              onClick={() =>
                                openDialog({ kind: "resolve-unapplied", payment })
                              }
                            >
                              Resolve
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          <div className="view-body" aria-busy={busy}>
            {rows.length > 0 && (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Invoice</th>
                    <th>Status</th>
                    <th className="col-secondary">Company</th>
                    <th className="col-secondary">Due</th>
                    <th className="billing-amount">Total</th>
                    <th className="billing-amount">Balance due</th>
                    <th className="col-optional">Delivery</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <button
                          type="button"
                          className="record-link"
                          onClick={() => updateView({ invoiceId: row.id })}
                        >
                          {row.invoiceNumber}
                        </button>
                      </td>
                      <td>
                        <span className={STATUS_BADGE_CLASS[row.status]}>
                          {STATUS_LABELS[row.status]}
                        </span>
                      </td>
                      <td className="col-secondary">
                        {companyName(row.companyId)}
                      </td>
                      <td className="col-secondary">{formatDay(row.dueDate)}</td>
                      <td className="billing-amount">
                        {formatMoney(row.totalMinor, row.currency)}
                      </td>
                      <td className="billing-amount">
                        {formatMoney(row.balanceDueMinor, row.currency)}
                      </td>
                      <td className="col-optional">
                        {row.emailStatus !== "none"
                          ? `Email: ${row.emailStatus}`
                          : row.paymentLinkStatus !== "none"
                            ? `Link: ${row.paymentLinkStatus}`
                            : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!busy && rows.length === 0 && (
              <div className="empty-state">
                <Receipt size={20} aria-hidden="true" />
                <h2>No invoices yet</h2>
                <p>
                  {canWrite
                    ? "Create a draft invoice to start tracking billable line items and payments."
                    : "Invoices created by an editor or owner appear here."}
                </p>
              </div>
            )}
          </div>
          {nextCursor && (
            <div className="view-footer">
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => void loadMore()}
              >
                Load more
              </button>
            </div>
          )}
        </>
      )}

      <Dialog
        ref={dialogRef}
        className="billing-dialog"
        aria-label={
          dialogMode?.kind === "create"
            ? "New invoice"
            : dialogMode?.kind === "send"
              ? "Send invoice"
              : dialogMode?.kind === "resolve-unapplied"
                ? "Resolve unapplied payment"
                : "Record payment"
        }
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        {dialogMode?.kind === "create" && (
          <CreateInvoiceForm
            key={dialogOpened}
            actions={actions}
            companies={companies}
            busy={saving}
            setBusy={setSaving}
            onDone={closeDialog}
          />
        )}
        {dialogMode?.kind === "send" && (
          <SendInvoiceForm
            key={dialogOpened}
            actions={actions}
            invoice={dialogMode.invoice}
            busy={saving}
            setBusy={setSaving}
            onDone={closeDialog}
          />
        )}
        {dialogMode?.kind === "payment" && (
          <RecordPaymentForm
            key={dialogOpened}
            actions={actions}
            invoice={dialogMode.invoice}
            busy={saving}
            setBusy={setSaving}
            onDone={closeDialog}
          />
        )}
        {dialogMode?.kind === "resolve-unapplied" && (
          <ResolveUnappliedPaymentForm
            key={dialogOpened}
            actions={actions}
            payment={dialogMode.payment}
            busy={saving}
            setBusy={setSaving}
            onDone={closeDialog}
          />
        )}
      </Dialog>
    </section>
  );
}

function CreateInvoiceForm({
  actions,
  companies,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  companies: readonly { id: string; name: string }[];
  busy: boolean;
  setBusy(busy: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [companyId, setCompanyId] = useState(companies[0]?.id ?? "");
  const [currency, setCurrency] = useState("USD");
  const [recipientEmail, setRecipientEmail] = useState("");
  const [recipientName, setRecipientName] = useState("");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<DraftLineItem[]>([makeDraftLine()]);
  const [error, setError] = useState("");
  const [retryKey] = useState(() => crypto.randomUUID());

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const parsedItems = [];
    for (const line of lines) {
      const description = line.description.trim();
      const quantity = Number.parseInt(line.quantity, 10);
      const unitAmountMinor = parseMajorToMinor(line.unitAmountMajor, currency.trim().toUpperCase());
      if (
        !description ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1 ||
        unitAmountMinor === null
      ) {
        setError(
          "Every line item needs a description, positive integer quantity, and valid amount.",
        );
        return;
      }
      parsedItems.push({ description, quantity, unitAmountMinor });
    }
    setBusy(true);
    setError("");
    try {
      await actions.execute(
        "billing.invoice.create",
        {
          companyId: companyId.trim(),
          currency: currency.trim().toUpperCase(),
          ...(recipientEmail.trim()
            ? { recipientEmail: recipientEmail.trim() }
            : {}),
          ...(recipientName.trim()
            ? { recipientName: recipientName.trim() }
            : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
          lineItems: parsedItems,
        },
        retryKey,
      );
      onDone(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h2>New draft invoice</h2>
      <div className="record-fields">
        {companies.length > 0 ? (
          <label>
            Company
            <select
              value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}
              disabled={busy}
              required
            >
              {companies.map((company) => (
                <option key={company.id} value={company.id}>
                  {company.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            Company ID
            <input
              value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}
              placeholder="UUID"
              disabled={busy}
              required
            />
          </label>
        )}
        <div className="record-field-pair">
          <label>
            Currency
            <input
              value={currency}
              onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              maxLength={3}
              disabled={busy}
              required
            />
          </label>
          <label>
            Recipient email
            <input
              type="email"
              value={recipientEmail}
              onChange={(e) => setRecipientEmail(e.target.value)}
              placeholder="billing@customer.example"
              disabled={busy}
            />
          </label>
        </div>
        <label>
          Recipient name
          <input
            value={recipientName}
            onChange={(e) => setRecipientName(e.target.value)}
            disabled={busy}
          />
        </label>
        <div>
          <p className="side-nav-label">Line items</p>
          {lines.map((line, index) => (
            <div className="billing-line-item-row" key={line.key}>
              <label>
                Description
                <input
                  value={line.description}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((row) =>
                        row.key === line.key
                          ? { ...row, description: e.target.value }
                          : row,
                      ),
                    )
                  }
                  disabled={busy}
                  required
                />
              </label>
              <label>
                Qty
                <input
                  type="number"
                  min={1}
                  value={line.quantity}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((row) =>
                        row.key === line.key
                          ? { ...row, quantity: e.target.value }
                          : row,
                      ),
                    )
                  }
                  disabled={busy}
                  required
                />
              </label>
              <label>
                Unit price
                <input
                  value={line.unitAmountMajor}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((row) =>
                        row.key === line.key
                          ? { ...row, unitAmountMajor: e.target.value }
                          : row,
                      ),
                    )
                  }
                  disabled={busy}
                  required
                />
              </label>
              {lines.length > 1 && (
                <button
                  type="button"
                  className="quiet"
                  disabled={busy}
                  onClick={() =>
                    setLines((prev) => prev.filter((_, i) => i !== index))
                  }
                >
                  Remove
                </button>
              )}
            </div>
          ))}
          <button
            type="button"
            className="quiet"
            disabled={busy || lines.length >= 50}
            onClick={() => setLines((prev) => [...prev, makeDraftLine()])}
          >
            Add line item
          </button>
        </div>
        <label>
          Note
          <textarea
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy}
          />
        </label>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Creating…" : "Create draft"}
        </button>
      </div>
    </form>
  );
}

function SendInvoiceForm({
  actions,
  invoice,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  invoice: InvoiceDetail;
  busy: boolean;
  setBusy(busy: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [recipientEmail, setRecipientEmail] = useState(
    invoice.recipientEmail ?? "",
  );
  const [recipientName, setRecipientName] = useState(
    invoice.recipientName ?? "",
  );
  const [createPaymentLink, setCreatePaymentLink] = useState(true);
  const [error, setError] = useState("");
  const [pendingApproval, setPendingApproval] =
    useState<PendingApprovalOutcomeDescriptor | null>(null);
  const [retryKey] = useState(() => crypto.randomUUID());

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    setPendingApproval(null);
    try {
      const result = await actions.execute(
        "billing.invoice.send",
        {
          id: invoice.id,
          expectedVersion: invoice.version,
          recipientEmail: recipientEmail.trim(),
          ...(recipientName.trim()
            ? { recipientName: recipientName.trim() }
            : {}),
          createPaymentLink,
        },
        retryKey,
      );
      const pending = parsePendingApprovalOutcome(result);
      if (pending) {
        setPendingApproval(pending);
        return;
      }
      onDone(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h2>Send {invoice.invoiceNumber}</h2>
      <div className="record-fields">
        <label>
          Recipient email
          <input
            type="email"
            value={recipientEmail}
            onChange={(e) => setRecipientEmail(e.target.value)}
            disabled={busy}
            required
          />
        </label>
        <label>
          Recipient name
          <input
            value={recipientName}
            onChange={(e) => setRecipientName(e.target.value)}
            disabled={busy}
          />
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={createPaymentLink}
            onChange={(e) => setCreatePaymentLink(e.target.checked)}
            disabled={busy}
          />
          <span>Create hosted payment link if not yet generated</span>
        </label>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {pendingApproval && (
        <div className="notice warn" role="status">
          <span>
            {pendingApproval.message}{" "}
            <a href={pendingApproval.approvalUrl}>Review in Approvals</a>
          </span>
        </div>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Queuing…" : "Queue delivery"}
        </button>
      </div>
    </form>
  );
}

function RecordPaymentForm({
  actions,
  invoice,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  invoice: InvoiceDetail;
  busy: boolean;
  setBusy(busy: boolean): void;
  onDone(saved: boolean): void;
}) {
  const fractionDigits = currencyFractionDigits(invoice.currency);
  const [amountMajor, setAmountMajor] = useState(
    (invoice.balanceDueMinor / 10 ** fractionDigits).toFixed(fractionDigits),
  );
  const [method, setMethod] = useState<PaymentMethod>("manual");
  const [externalRef, setExternalRef] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [pendingApproval, setPendingApproval] =
    useState<PendingApprovalOutcomeDescriptor | null>(null);
  const [retryKey] = useState(() => crypto.randomUUID());

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const amountMinor = parseMajorToMinor(amountMajor, invoice.currency);
    if (amountMinor === null || amountMinor <= 0) {
      setError("Enter a positive payment amount.");
      return;
    }
    setBusy(true);
    setError("");
    setPendingApproval(null);
    try {
      const result = await actions.execute(
        "billing.invoice.recordPayment",
        {
          invoiceId: invoice.id,
          expectedVersion: invoice.version,
          amountMinor,
          currency: invoice.currency,
          method,
          ...(externalRef.trim() ? { externalRef: externalRef.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
        retryKey,
      );
      const pending = parsePendingApprovalOutcome(result);
      if (pending) {
        setPendingApproval(pending);
        return;
      }
      onDone(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h2>Record payment for {invoice.invoiceNumber}</h2>
      <div className="record-fields">
        <label>
          Amount ({invoice.currency})
          <input
            value={amountMajor}
            onChange={(e) => setAmountMajor(e.target.value)}
            disabled={busy}
            required
          />
        </label>
        <label>
          Method
          <select
            value={method}
            onChange={(e) => setMethod(e.target.value as PaymentMethod)}
            disabled={busy}
          >
            <option value="manual">Manual</option>
            <option value="card">Card</option>
            <option value="ach">ACH</option>
            <option value="wire">Wire</option>
            <option value="other">Other</option>
          </select>
        </label>
        <label>
          External reference
          <input
            value={externalRef}
            onChange={(e) => setExternalRef(e.target.value)}
            placeholder="Optional idempotency reference"
            disabled={busy}
          />
        </label>
        <label>
          Note
          <textarea
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy}
          />
        </label>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {pendingApproval && (
        <div className="notice warn" role="status">
          <span>
            {pendingApproval.message}{" "}
            <a href={pendingApproval.approvalUrl}>Review in Approvals</a>
          </span>
        </div>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Recording…" : "Record payment"}
        </button>
      </div>
    </form>
  );
}

function ResolveUnappliedPaymentForm({
  actions,
  payment,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  payment: UnappliedPayment;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onDone: (saved: boolean) => void;
}) {
  const [resolutionNote, setResolutionNote] = useState("");
  const [error, setError] = useState("");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmed = resolutionNote.trim();
    if (!trimmed) {
      setError("Enter a resolution note (for example, refund ID or manual credit).");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await actions.execute(
        "billing.unappliedPayment.resolve",
        { id: payment.id, resolutionNote: trimmed },
        crypto.randomUUID(),
      );
      onDone(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="dialog-form" onSubmit={(e) => void submit(e)}>
      <h2>Resolve unapplied payment</h2>
      <p>
        {formatMoney(payment.amountMinor, payment.currency)} ({payment.externalRef}) —{" "}
        {UNAPPLIED_REASON_LABELS[payment.reason]}.
      </p>
      <div className="form-fields">
        <label>
          Resolution note
          <textarea
            rows={3}
            required
            placeholder="e.g. Refunded via Stripe re_123 or credited to invoice INV-0042"
            value={resolutionNote}
            onChange={(e) => setResolutionNote(e.target.value)}
            disabled={busy}
          />
        </label>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Resolving…" : "Mark resolved"}
        </button>
      </div>
    </form>
  );
}

export const webModule: WebModule = {
  manifest,
  title: "Billing",
  description:
    "Invoices, minor-unit line items, hosted payment links, outbound invoice email, and payment tracking.",
  icon: Receipt,
  layout: "workspace",
  component: BillingPage,
};
