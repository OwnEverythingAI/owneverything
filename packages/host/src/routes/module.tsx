import { notFound, useParams } from "@tanstack/react-router";
import { useActionClient } from "../use-action-client.ts";
import { useViewState } from "../use-view-state.ts";
import { useModuleNavigation } from "../shell/workspace-shell.tsx";
import { useRecordNavigation } from "../records/workspace-records.tsx";
import { useEmbedRenderer } from "../embeds/embed-renderer.tsx";
import { useRecordMentionAdapter } from "../records/mention-adapter.tsx";
import { useConfirmation } from "../shell/workspace-confirmations.tsx";
import { WorkspaceDialog } from "../shell/workspace-dialog.tsx";
import {
  findModule as findEnabledModule,
  useHostContext,
  type HostRouteContext,
  type WebHost,
} from "../context.ts";

function findModule(
  host: WebHost,
  name: string,
  enabledApps?: readonly string[],
) {
  const module = findEnabledModule(host, name, enabledApps);
  if (!module) throw notFound();
  return module;
}

/** Mount at `/$module`: `createFileRoute("/$module")({ ...moduleRoute })`. */
export const moduleRoute = {
  beforeLoad: ({
    params,
    context,
  }: {
    params: { module: string };
    context: HostRouteContext;
  }) => {
    findModule(context.host, params.module, context.workspace.enabledApps);
  },
  head: ({
    params,
    match,
  }: {
    params: { module: string };
    match: { context: HostRouteContext };
  }) => ({
    meta: [
      {
        title: `${findModule(match.context.host, params.module, match.context.workspace.enabledApps).title} · OwnEverything`,
      },
    ],
  }),
  component: ModulePage,
};

function ModulePage() {
  const confirm = useConfirmation();
  const navigation = useModuleNavigation();
  const records = useRecordNavigation();
  const { module = "" } = useParams({ strict: false });
  const viewState = useViewState(module);
  const { host, workspace } = useHostContext();
  const actions = useActionClient();
  const embedRenderer = useEmbedRenderer(records);
  const recordMentions = useRecordMentionAdapter(records);
  const Page = findModule(host, module, workspace.enabledApps).component;
  return (
    <Page
      Dialog={WorkspaceDialog}
      {...(confirm ? { confirm } : {})}
      viewState={viewState}
      {...(actions ? { actions } : {})}
      {...(navigation ? { navigation } : {})}
      {...(records ? { records } : {})}
      embedRenderer={embedRenderer}
      recordMentions={recordMentions}
    />
  );
}
