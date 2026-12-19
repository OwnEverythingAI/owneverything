import type { ComponentPropsWithRef, ComponentType, ReactNode } from "react";
import {
  PendingApprovalOutcome,
  type PluginManifest,
  type RecordReference,
  type WorkspaceSearchPage,
} from "@owneverything/contracts";

export type { RecordReference } from "@owneverything/contracts";
export {
  extractOrganizationalDomain,
  isApexDomainWithRoots,
} from "../email/domain-policy.ts";

/** Implemented by the host. A reference never grants access to a record. */
export interface RecordNavigation {
  open(reference: RecordReference): void;
  /** Navigate to the module-native full-page detail route `/$module/$recordType/$recordId`. */
  openFullPage?(reference: RecordReference): void;
  close(): void;
  /** Changes after a contribution reports a successful mutation. */
  readonly revision: number;
}

export interface WebRecordTimelineItem {
  readonly id: string;
  readonly module: string;
  readonly sourceType: string;
  readonly timestamp: string;
  readonly title: string;
  readonly summary?: string;
  readonly actorLabel?: string;
  readonly badge?: string;
  readonly recordRef?: RecordReference;
}

export interface WebRecordTimelineContribution {
  readonly id: string;
  readonly title: string;
  readonly target: { readonly module: string; readonly type?: string };
  readonly permission?: string;
  load(context: {
    readonly actions: ActionClient;
    readonly reference: RecordReference;
  }): Promise<readonly WebRecordTimelineItem[]>;
}

export interface RecordPageProps {
  reference: RecordReference;
  actions?: ActionClient;
  records: RecordNavigation;
  /** Presentation mode: `"peek"` in the side-peek drawer, `"full"` on `/$module/$recordType/$recordId`. */
  presentation?: "peek" | "full";
  /** Call after a successful mutation so underlying lists can refresh. */
  onChanged(): void;
  /**
   * Call when the record cannot be shown (it does not exist, or the member
   * cannot read it: `isUnavailable(cause)` on the failed load). The host then
   * leaves out the sections other modules add to the record. Pass `false` if
   * it loads after all.
   */
  onUnavailable?(unavailable?: boolean): void;
  /** Optional host presentation for unsaved edits and in-flight writes. */
  draft?: RecordDraftGuard;
  /** Absent outside the shell. Without it a destructive action does not run. */
  confirm?: ConfirmAction;
  /** Cross-module timeline contributions matching this record and caller permissions. */
  timelineContributions?: readonly WebRecordTimelineContribution[];
  /** Host-owned embed renderer for rich text blocks (ADR 0069). */
  readonly embedRenderer?: EmbedRenderer | undefined;
  /** Host-owned cross-record mention provider for rich text chips (ADR 0069). */
  readonly recordMentions?: RecordMentionProvider | undefined;
}

export interface ConfirmationRequest {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Presentation hint: `danger` marks a destructive confirmation. */
  tone?: "danger";
}
/**
 * Host-owned presentation; a choice never replaces server authorization. A
 * page that is given no `confirm` does not run the destructive action:
 * `if (!(await confirm?.(request))) return;`.
 */
export type ConfirmAction = (request: ConfirmationRequest) => Promise<boolean>;

export interface RecordDraftGuard {
  /** Report the whole current editor state; successful saves clear dirty only. */
  report(state: { dirty: boolean; pending: boolean }): void;
  /** Use before local reloads or other operations that replace the draft. */
  confirmDiscard(): Promise<boolean>;
}

/** A module-owned view rendered inside the host-owned panel. */
export interface WebRecordContribution {
  readonly type: string;
  readonly title: string;
  readonly component: ComponentType<RecordPageProps>;
  /**
   * Whether this record type supports `/$module/$recordType/$recordId` full-page routes.
   * Defaults to `true`. Set `false` to keep panel-only.
   */
  readonly fullPage?: boolean;
  /** Optional lightweight metadata lookup used by cross-record mention chips (ADR 0069). */
  readonly resolve?:
    | ((context: {
        readonly reference: RecordReference;
        readonly actions: ActionClient;
      }) => Promise<{
        readonly title: string;
        readonly status?: string | undefined;
        readonly subtitle?: string | undefined;
      } | null>)
    | undefined;
}

export interface WebEmbedRenderProps {
  readonly module: string;
  readonly viewKey: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly actions: ActionClient;
  readonly records?: RecordNavigation | undefined;
  readonly compact?: boolean | undefined;
}

export interface WebEmbedPickerProps {
  readonly actions: ActionClient;
  readonly initialConfig?: Readonly<Record<string, unknown>> | undefined;
  onConfirm(config: Readonly<Record<string, unknown>>, summaryLabel?: string): void;
  onCancel(): void;
}

/** A module-owned live view embeddable inside other modules (ADR 0069). */
export interface WebEmbedContribution {
  /** Slug identifier unique within this module, e.g. "issues", "records", "list". */
  readonly viewKey: string;
  readonly title: string;
  readonly description?: string | undefined;
  /** Required permission to pick or render this embed; must appear in manifest.permissions. */
  readonly permission: string;
  /** Optional validator/normalizer for untrusted Markdown directive config objects. */
  readonly validateConfig?:
    | ((raw: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>)
    | undefined;
  readonly component: ComponentType<WebEmbedRenderProps>;
  readonly pickerComponent?: ComponentType<WebEmbedPickerProps> | undefined;
}

export interface WebEmbedDescriptor {
  readonly module: string;
  readonly viewKey: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly hasPicker: boolean;
}

export interface EmbedRenderer {
  listAvailable(): readonly WebEmbedDescriptor[];
  render(input: {
    module: string;
    viewKey: string;
    config: Readonly<Record<string, unknown>>;
    compact?: boolean | undefined;
  }): ReactNode;
  renderPicker?(input: {
    module: string;
    viewKey: string;
    initialConfig?: Readonly<Record<string, unknown>> | undefined;
    onConfirm: (config: Readonly<Record<string, unknown>>, summaryLabel?: string) => void;
    onCancel: () => void;
  }): ReactNode;
}

export interface RecordMentionItem {
  readonly reference: RecordReference;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly status?: string | undefined;
  readonly moduleTitle: string;
  readonly typeTitle: string;
  readonly href: string;
}

export interface RecordMentionProvider {
  search(query: string, signal?: AbortSignal): Promise<readonly RecordMentionItem[]>;
  resolve?(reference: RecordReference): Promise<RecordMentionItem | null>;
  open(reference: RecordReference, options?: { fullPage?: boolean }): void;
}

/**
 * A module-owned section rendered below another module's record view in the
 * host panel (ADR 0049), such as linked pull requests on a task. It loads its
 * own data through authorized actions and never reads the target's state. The
 * target module need not be installed; the section then never appears.
 */
export interface WebRecordSection {
  readonly target: { readonly module: string; readonly type: string };
  readonly title: string;
  readonly component: ComponentType<RecordPageProps>;
}

/** One native module can provide the persistent workspace composer. */
export interface WebComposerContribution {
  readonly title: string;
  readonly placeholder: string;
  readonly permission: string;
  submit(input: {
    body: string;
    idempotencyKey: string;
    actions: ActionClient;
  }): Promise<RecordReference>;
}

/** Module-owned server search behind the ordinary authorized action client. */
export interface WebSearchContribution {
  readonly key: string;
  readonly title: string;
  readonly permission: string;
  search(input: {
    query: string;
    limit: number;
    cursor?: string;
    actions: ActionClient;
  }): Promise<WorkspaceSearchPage>;
}

/** Window event a contribution dispatches after a change that affects rail counts. */
export const BADGE_REFRESH_EVENT = "owneverything:badge-refresh";

export interface WebBadgeContribution {
  /** Names what is counted for assistive technology, for example "unread notifications". */
  readonly label: string;
  /** The count loads only for principals holding this declared permission. */
  readonly permission: string;
  count(actions: ActionClient): Promise<{ value: number; more: boolean }>;
}

/** Host-supplied transport. The server resolves identity and enforces permissions. */
export interface ActionClient {
  readonly permissions: readonly string[];
  /**
   * Runs an action. A refusal rejects with an `Error` whose message can be
   * shown as it is and whose `status` is the HTTP status of the server's
   * answer: test it with `isUnavailable`, not by reading the message.
   */
  execute(
    name: string,
    input: unknown,
    idempotencyKey?: string,
  ): Promise<unknown>;
}
/** One provider inbox chosen in the email setup card (ADR 0089). */
export interface EmailSetupMailbox {
  /** The workspace email connection the inbox belongs to. */
  readonly connectionId: string;
  readonly provider: string;
  /** The provider's own identifier of the inbox. */
  readonly inboxId: string;
  /** The inbox's address, lower-cased. */
  readonly address: string;
  /** True for a member who supplied the connected account's key themselves. */
  readonly connectedByYou: boolean;
  /**
   * True once the connection has a webhook signing secret, so mail and
   * delivery feedback have somewhere to arrive. A use that depends on
   * receiving does not wire itself before that.
   */
  readonly webhookReady: boolean;
}

/** One thing a person can see is true, or do something about, for a use. */
export interface EmailCapabilityCheck {
  /** `dns` and `webhook` also feed the card's status pills. */
  readonly id: string;
  readonly label: string;
  readonly state: "ok" | "pending" | "failed";
  readonly detail?: string;
  /** A one-click fix shown beside the check, such as verifying DNS. */
  readonly action?: { readonly label: string; run(): Promise<void> };
}

export interface EmailCapabilityState {
  /**
   * `on`: this mailbox is wired for the use. `off`: it can be. `blocked`: it
   * cannot be for this person or mailbox, and `detail` says why.
   */
  readonly state: "on" | "off" | "blocked";
  /** One sentence a person can act on. */
  readonly detail?: string;
  readonly checks?: readonly EmailCapabilityCheck[];
}

/**
 * One use a module offers for a connected mailbox, shown as a checkbox in the
 * host's email setup card (ADR 0089): sending sequences from it, receiving
 * its replies. The module owns the wiring and calls only its own actions and
 * core's; the host owns the card, so no module reaches into another.
 */
export interface WebEmailCapability {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** The capability is offered only to principals holding this permission. */
  readonly permission: string;
  /** Checked when the card opens for a mailbox that is not yet wired. */
  readonly defaultSelected?: boolean;
  /** Lower values are set up first; ties keep composition order. Defaults to 0. */
  readonly order?: number;
  /** Reads what is true now. Changes nothing. */
  status(
    actions: ActionClient,
    mailbox: EmailSetupMailbox,
  ): Promise<EmailCapabilityState>;
  /**
   * Wires the mailbox for this use. It finds what already exists and creates
   * only what is missing, so running it again is safe. It rejects with an
   * `Error` whose message can be shown as it is.
   */
  enable(
    actions: ActionClient,
    mailbox: EmailSetupMailbox,
    options: { confirm?: ConfirmAction },
  ): Promise<void>;
}

/** Props of the host's email setup card. */
export interface EmailSetupProps {
  /** The capability `id` this page is about; it is listed first. */
  readonly focus?: string;
  /** Called after anything the card did changed what the page shows. */
  onChanged?(): void;
}

export interface ModulePageProps {
  confirm?: ConfirmAction;
  /** Host presentation for transient forms; defaults to a native dialog elsewhere. */
  Dialog?: ComponentType<ComponentPropsWithRef<"dialog">> | "dialog";
  actions?: ActionClient;
  records?: RecordNavigation;
  /** Public, module-namespaced link context. Never store secrets or record data. */
  viewState?: {
    readonly value: Readonly<Record<string, unknown>>;
    replace(value: Readonly<Record<string, unknown>>): void;
  };
  /** Host-owned navigation slot. Rendering here preserves the page's React state. */
  navigation?: {
    render: (content: ReactNode) => ReactNode;
    close: () => void;
  };
  /** Host-owned embed renderer for rich text blocks (ADR 0069). */
  readonly embedRenderer?: EmbedRenderer | undefined;
  /** Host-owned cross-record mention provider for rich text chips (ADR 0069). */
  readonly recordMentions?: RecordMentionProvider | undefined;
  /**
   * The host's email setup card (ADR 0089): connect a mail provider once,
   * choose a mailbox and wire it for every use the installed modules offer.
   * A page with mail to set up renders it inline. Absent outside the shell.
   */
  readonly EmailSetup?: ComponentType<EmailSetupProps> | undefined;
}

export interface WebCommandContext {
  actions: ActionClient;
  records: RecordNavigation;
  navigate(to: string): void;
}

/** Module-contributed command surfaced in the host command palette. */
export interface WebCommandContribution {
  readonly id: string;
  readonly title: string;
  readonly section?: "create" | "navigation" | "action";
  readonly keywords?: string;
  /**
   * One key that runs the command without opening the palette. It works on
   * this module's pages and on pages outside any app, such as Home. On another
   * module's page the key is that module's to use.
   */
  readonly shortcut?: string;
  readonly permission?: string;
  run(context: WebCommandContext): void | Promise<void>;
}

/** Build-time web contribution. The manifest name owns the /<name> route. */
export interface WebModule {
  readonly manifest: PluginManifest;
  readonly title: string;
  readonly description: string;
  readonly component: ComponentType<ModulePageProps>;
  readonly records?: readonly WebRecordContribution[];
  /** Sections this module adds to other modules' record panels. */
  readonly recordSections?: readonly WebRecordSection[];
  /** Cross-module timeline feeds this module contributes to other modules' records. */
  readonly recordTimeline?: readonly WebRecordTimelineContribution[];
  readonly composer?: WebComposerContribution;
  readonly search?: readonly WebSearchContribution[];
  readonly commands?: readonly WebCommandContribution[];
  /** Optional actionable Home surface, loaded only in authenticated workspaces. */
  readonly home?: {
    readonly title: string;
    readonly component: ComponentType<ModulePageProps>;
    /** Lower values come first; ties keep composition order. Defaults to 0. */
    readonly order?: number;
  };
  /**
   * Optional count shown on this module's rail icon (ADR 0054), such as
   * unread notifications. The host loads it through the action client while
   * the page is visible, on focus, on navigation and when a contribution
   * dispatches `BADGE_REFRESH_EVENT` on `window`. It is never a permission.
   */
  readonly badge?: WebBadgeContribution;
  readonly icon?: ComponentType<{ size?: number }>;
  readonly viewLabel?: string;
  /** Full-height workspace with module-owned contextual navigation. */
  readonly layout?: "workspace";
  /** Live embeddable views contributed by this module (ADR 0069). */
  readonly embedViews?: readonly WebEmbedContribution[] | undefined;
  /** Uses this module offers for a connected mailbox (ADR 0089). */
  readonly emailCapabilities?: readonly WebEmailCapability[] | undefined;
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;
/**
 * What to show when an action or a load fails: the error's own message, or
 * one sentence when it carries none.
 */
export function errorText(cause: unknown): string {
  return cause instanceof Error && cause.message
    ? cause.message
    : "Something went wrong. Try again.";
}

/**
 * Whether an action failed because what it asked for is not there for this
 * member: the record does not exist (404) or the member may not read it (403).
 * A record view that gets this answer calls `onUnavailable()`. Any other
 * failure, such as a lost connection, says nothing about the record.
 */
export function isUnavailable(cause: unknown): boolean {
  const status =
    typeof cause === "object" && cause !== null && "status" in cause
      ? cause.status
      : undefined;
  return status === 404 || status === 403;
}

/**
 * A calendar day as short text: `Nov 7`, or `Nov 7, 2027` outside the current
 * year. Pass a day (`YYYY-MM-DD`) to show that day as written, or a `Date` to
 * show the day a moment falls on in the viewer's time zone. The date part of
 * an ISO timestamp is its UTC day, so for a moment pass `new Date(timestamp)`.
 * Fixed English month names keep server and browser renders identical.
 * Unparseable input is returned unchanged.
 */
export function formatDay(value: string | Date, now: Date = new Date()): string {
  if (value instanceof Date) {
    const localMonth = MONTHS[value.getMonth()];
    if (!localMonth) return String(value);
    const text = `${localMonth} ${value.getDate()}`;
    return value.getFullYear() === now.getFullYear()
      ? text
      : `${text}, ${value.getFullYear()}`;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  if (!match || !month) return value;
  const day = Number(match[3]);
  const year = Number(match[1]);
  return year === now.getUTCFullYear()
    ? `${month} ${day}`
    : `${month} ${day}, ${year}`;
}

/**
 * A timestamp as short text in the viewer's time zone: `Nov 7, 4:28 PM`, or
 * `Nov 7, 2027, 4:28 PM` outside the current year. Use it for values rendered
 * in the browser after load; a server render would use the server's zone.
 * Unparseable input is returned unchanged.
 */
export function formatDateTime(
  value: string | number | Date,
  now: Date = new Date(),
): string {
  const date = value instanceof Date ? value : new Date(value);
  const month = MONTHS[date.getMonth()];
  if (Number.isNaN(date.getTime()) || !month) return String(value);
  const hours = date.getHours();
  const time = `${hours % 12 || 12}:${String(date.getMinutes()).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
  const day = `${month} ${date.getDate()}`;
  return date.getFullYear() === now.getFullYear()
    ? `${day}, ${time}`
    : `${day}, ${date.getFullYear()}, ${time}`;
}

export interface PendingApprovalOutcomeDescriptor {
  readonly status: "pending_approval";
  readonly approvalId: string;
  readonly approvalUrl: string;
  readonly autoRunsAt?: string;
  readonly message: string;
}

export function isPendingApprovalOutcome(
  value: unknown,
): value is PendingApprovalOutcome {
  return PendingApprovalOutcome.safeParse(value).success;
}

export function parsePendingApprovalOutcome(
  value: unknown,
): PendingApprovalOutcomeDescriptor | null {
  const parsed = PendingApprovalOutcome.safeParse(value);
  if (!parsed.success) return null;
  const { approvalId, autoRunsAt } = parsed.data;
  const approvalUrl = `/approvals?id=${approvalId}`;
  const message = autoRunsAt
    ? `Held for review — scheduled to auto-run at ${formatDateTime(autoRunsAt)} unless vetoed.`
    : "Submitted for approval. An owner or approver must review this request before it runs.";
  return {
    status: "pending_approval",
    approvalId,
    approvalUrl,
    ...(autoRunsAt !== undefined ? { autoRunsAt } : {}),
    message,
  };
}

export function formatPendingApprovalNotice(
  descriptor: PendingApprovalOutcomeDescriptor,
): string {
  return `${descriptor.message} Review in Approvals: ${descriptor.approvalUrl}`;
}
