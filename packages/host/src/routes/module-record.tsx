import { useCallback, useMemo, useState } from "react";
import {
  Link,
  notFound,
  useParams,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { RecordReference } from "@owneverything/contracts";
import type { RecordNavigation } from "@owneverything/core/web";
import {
  filterEnabledModules,
  findModule as findEnabledModule,
  useHostContext,
  type HostRouteContext,
  type WebHost,
} from "../context.ts";
import { useRecordDraftGuard } from "../records/draft-guard.tsx";
import { ExternalLinksSection } from "../records/external-links-section.tsx";
import { readRecordLocation } from "../records/location.ts";
import {
  RecordErrorBoundary,
  RecordSectionError,
  useRecordNavigation,
} from "../records/workspace-records.tsx";
import { useEmbedRenderer } from "../embeds/embed-renderer.tsx";
import { useRecordMentionAdapter } from "../records/mention-adapter.tsx";
import { useConfirmation } from "../shell/workspace-confirmations.tsx";
import { useActionClient } from "../use-action-client.ts";

export interface ModuleRecordParams {
  module: string;
  recordType: string;
  recordId: string;
}

export function resolveModuleRecord(
  host: WebHost,
  params: ModuleRecordParams,
  enabledApps?: readonly string[],
) {
  const module = findEnabledModule(host, params.module, enabledApps);
  if (!module) throw notFound();
  const contribution = module.records?.find(
    (record) => record.type === params.recordType && record.fullPage !== false,
  );
  if (!contribution) throw notFound();
  const parsed = RecordReference.safeParse({
    module: params.module,
    type: params.recordType,
    id: params.recordId,
  });
  if (!parsed.success) throw notFound();
  return { module, contribution, reference: parsed.data };
}

/** Mount at `/$module/$recordType/$recordId`: `createFileRoute("/$module_/$recordType/$recordId")({ ...moduleRecordRoute })`. */
export const moduleRecordRoute = {
  beforeLoad: ({
    params,
    context,
  }: {
    params: { module: string; recordType: string; recordId: string };
    context: HostRouteContext;
  }) => {
    resolveModuleRecord(context.host, params, context.workspace.enabledApps);
  },
  head: ({
    params,
    match,
  }: {
    params: { module: string; recordType: string; recordId: string };
    match: { context: HostRouteContext };
  }) => {
    const resolved = resolveModuleRecord(
      match.context.host,
      params,
      match.context.workspace.enabledApps,
    );
    return {
      meta: [
        {
          title: `${resolved.contribution.title} · ${resolved.module.title} · OwnEverything`,
        },
      ],
    };
  },
  component: ModuleRecordPage,
};

function ModuleRecordPage() {
  const {
    module = "",
    recordType = "",
    recordId = "",
  } = useParams({ strict: false });
  const { host, workspace } = useHostContext();
  const resolved = resolveModuleRecord(
    host,
    { module, recordType, recordId },
    workspace.enabledApps,
  );
  const actions = useActionClient();
  const parentRecords = useRecordNavigation();
  const confirm = useConfirmation();
  const router = useRouter();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const draft = useRecordDraftGuard(pathname, { scope: "pathname" });
  // Set by the record's own view when it has nothing to show. The sections
  // other modules add are then left out, so nothing describes a missing record.
  const [unavailablePath, setUnavailablePath] = useState<string>();
  const unavailable = unavailablePath === pathname;
  const reportUnavailable = useCallback(
    (value = true) => setUnavailablePath(value ? pathname : undefined),
    [pathname],
  );
  const [localRevision, setLocalRevision] = useState(0);
  const changed = useCallback(() => {
    setLocalRevision((value) => value + 1);
    parentRecords?.changed();
  }, [parentRecords]);
  const records = useMemo<RecordNavigation>(
    () => ({
      open: (reference: RecordReference) => parentRecords?.open(reference),
      openFullPage: (reference: RecordReference) =>
        parentRecords?.openFullPage?.(reference),
      close: () => {
        if (
          readRecordLocation(router.state.location.search).state !== "closed" &&
          parentRecords
        ) {
          parentRecords.close();
          return;
        }
        void router.navigate({ to: "/$module", params: { module } });
      },
      revision: (parentRecords?.revision ?? 0) + localRevision,
    }),
    [parentRecords, localRevision, router, module],
  );
  const embedRenderer = useEmbedRenderer(records);
  const recordMentions = useRecordMentionAdapter(records);
  const enabledModules = useMemo(
    () => filterEnabledModules(host.modules, workspace.enabledApps),
    [host.modules, workspace.enabledApps],
  );
  const sections = enabledModules.flatMap((entry) =>
    (entry.recordSections ?? [])
      .filter(
        (section) =>
          section.target.module === resolved.reference.module &&
          section.target.type === resolved.reference.type,
      )
      .map((section) => ({ key: entry.manifest.name, ...section })),
  );
  const timelineContributions = useMemo(
    () =>
      actions
        ? enabledModules.flatMap((entry) =>
            (entry.recordTimeline ?? []).filter(
              (contribution) =>
                contribution.target.module === resolved.reference.module &&
                (!contribution.target.type ||
                  contribution.target.type === resolved.reference.type) &&
                (!contribution.permission ||
                  actions.permissions.includes(contribution.permission)),
            ),
          )
        : [],
    [enabledModules, resolved.reference, actions],
  );
  const Page = resolved.contribution.component;

  return (
    <section className="module-page record-page">
      {draft.confirmation}
      <div
        className="workspace-full-record-body"
        inert={Boolean(draft.confirmation)}
      >
        <RecordErrorBoundary
          key={pathname}
          fallback={
            <div className="empty-state page-message" role="alert">
              <h1>This record could not be shown</h1>
              <p>Go back and try opening it again.</p>
              <Link
                to="/$module"
                params={{ module: resolved.module.manifest.name }}
                className="button-link"
              >
                Return to {resolved.module.title}
              </Link>
            </div>
          }
        >
          <Page
            reference={resolved.reference}
            presentation="full"
            {...(actions ? { actions } : {})}
            records={records}
            onChanged={changed}
            onUnavailable={reportUnavailable}
            draft={draft.guard}
            {...(confirm ? { confirm } : {})}
            timelineContributions={timelineContributions}
            embedRenderer={embedRenderer}
            recordMentions={recordMentions}
          />
        </RecordErrorBoundary>
        {!unavailable && (
          <ExternalLinksSection
            module={resolved.reference.module}
            recordType={resolved.reference.type}
            recordId={resolved.reference.id}
            actions={actions}
            revision={records.revision}
            presentation="full"
          />
        )}
        {!unavailable &&
          sections.map(({ key, title, component: Section }) => (
            <section
              key={key}
              className="workspace-record-section"
              aria-label={title}
            >
              <h2>{title}</h2>
              <RecordErrorBoundary
                key={`${key}:${pathname}`}
                fallback={<RecordSectionError />}
              >
                <Section
                  reference={resolved.reference}
                  presentation="full"
                  {...(actions ? { actions } : {})}
                  records={records}
                  onChanged={changed}
                  {...(confirm ? { confirm } : {})}
                  embedRenderer={embedRenderer}
                  recordMentions={recordMentions}
                />
              </RecordErrorBoundary>
            </section>
          ))}
      </div>
    </section>
  );
}
