import { useMemo } from "react";
import { notFound, useParams } from "@tanstack/react-router";
import { useActionClient } from "../use-action-client.ts";
import { useViewState } from "../use-view-state.ts";
import { useModuleNavigation } from "../shell/workspace-shell.tsx";
import { useRecordNavigation } from "../records/workspace-records.tsx";
import { useEmbedRenderer } from "../embeds/embed-renderer.tsx";
import { useRecordMentionAdapter } from "../records/mention-adapter.tsx";
import { useConfirmation } from "../shell/workspace-confirmations.tsx";
import { EmailSetup } from "../email-setup.tsx";
import { WorkspaceDialog } from "../shell/workspace-dialog.tsx";
import type { CustomModuleSummary } from "@owneverything/contracts";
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
  customModules?: readonly CustomModuleSummary[],
) {
  const module = findEnabledModule(host, name, enabledApps, customModules);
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
    findModule(
      context.host,
      params.module,
      context.workspace.enabledApps,
      context.workspace.customModules,
    );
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
        title: `${findModule(match.context.host, params.module, match.context.workspace.enabledApps, match.context.workspace.customModules).title} · OwnEverything`,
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
  const activeModule = useMemo(
    () =>
      findModule(
        host,
        module,
        workspace.enabledApps,
        workspace.customModules,
      ),
    [host, module, workspace.enabledApps, workspace.customModules],
  );
  const Page = activeModule.component;
  return (
    <Page
      key={module}
      Dialog={WorkspaceDialog}
      {...(confirm ? { confirm } : {})}
      viewState={viewState}
      {...(actions ? { actions } : {})}
      {...(navigation ? { navigation } : {})}
      {...(records ? { records } : {})}
      embedRenderer={embedRenderer}
      recordMentions={recordMentions}
      EmailSetup={EmailSetup}
    />
  );
}
