import { useMemo } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { RecordReference } from "@owneverything/contracts";
import type {
  ActionClient,
  RecordMentionItem,
  RecordMentionProvider,
  RecordNavigation,
  WebModule,
} from "@owneverything/core/web";
import { filterEnabledModules, useHostContext } from "../context.ts";
import { checkedSearchPage, searchProviders } from "../search/providers.ts";
import { useActionClient } from "../use-action-client.ts";

export function canonicalRecordHref(reference: RecordReference): string {
  if (reference.module === "documents" && reference.type === "document") {
    return `/documents?documentId=${encodeURIComponent(reference.id)}`;
  }
  return `/${reference.module}?recordModule=${encodeURIComponent(reference.module)}&recordType=${encodeURIComponent(reference.type)}&recordId=${encodeURIComponent(reference.id)}`;
}

export interface BuildRecordMentionAdapterOptions {
  readonly modules: readonly WebModule[];
  readonly enabledApps?: readonly string[] | undefined;
  readonly actions?: ActionClient | undefined;
  readonly records?: RecordNavigation | undefined;
  readonly queryClient: QueryClient;
}

export function buildRecordMentionAdapter({
  modules,
  enabledApps,
  actions,
  records,
  queryClient,
}: BuildRecordMentionAdapterOptions): RecordMentionProvider {
  const enabledModules = enabledApps
    ? filterEnabledModules(modules, enabledApps)
    : [...modules];

  return {
    async search(query, signal) {
      if (signal?.aborted || !actions) return [];
      const trimmed = query.trim();
      const isEmpty = trimmed.length === 0;
      const limit = isEmpty ? 6 : 8;
      const providers = searchProviders(
        enabledModules,
        actions.permissions,
      ).filter((provider) =>
        isEmpty ? provider.module.manifest.name !== "documents" : true,
      );

      if (!providers.length) return [];

      const batches = await Promise.all(
        providers.map(async (provider): Promise<RecordMentionItem[]> => {
          if (signal?.aborted) return [];
          try {
            const raw = await provider.contribution.search({
              query: trimmed,
              limit,
              actions,
            });
            if (signal?.aborted) return [];
            const page = checkedSearchPage(provider, raw, limit);
            return page.rows.map((row) => ({
              reference: row.reference,
              title: row.title,
              ...(row.description ? { subtitle: row.description } : {}),
              moduleTitle: provider.module.title,
              typeTitle: provider.contribution.title,
              href: canonicalRecordHref(row.reference),
            }));
          } catch {
            return [];
          }
        }),
      );

      if (signal?.aborted) return [];
      const seen = new Set<string>();
      const items: RecordMentionItem[] = [];
      for (const batch of batches) {
        for (const item of batch) {
          const key = `${item.reference.module}:${item.reference.type}:${item.reference.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(item);
        }
      }
      return items;
    },

    async resolve(reference) {
      const parsed = RecordReference.safeParse(reference);
      if (!parsed.success || !actions) return null;
      const ref = parsed.data;
      const mod = enabledModules.find(
        (entry) => entry.manifest.name === ref.module,
      );
      const recordContribution = mod?.records?.find(
        (record) => record.type === ref.type,
      );
      const resolveFn = recordContribution?.resolve;
      if (!mod || !recordContribution || !resolveFn) return null;

      try {
        return await queryClient.fetchQuery({
          queryKey: [ref.module, "record-mention", ref.type, ref.id],
          staleTime: 30_000,
          retry: false,
          queryFn: async (): Promise<RecordMentionItem | null> => {
            const resolved = await resolveFn({ reference: ref, actions });
            if (!resolved) return null;
            return {
              reference: ref,
              title: resolved.title,
              ...(resolved.status !== undefined
                ? { status: resolved.status }
                : {}),
              ...(resolved.subtitle !== undefined
                ? { subtitle: resolved.subtitle }
                : {}),
              moduleTitle: mod.title,
              typeTitle: recordContribution.title,
              href: canonicalRecordHref(ref),
            };
          },
        });
      } catch {
        return null;
      }
    },

    open(reference, options) {
      const parsed = RecordReference.safeParse(reference);
      if (!parsed.success) return;
      if (options?.fullPage && records?.openFullPage) {
        records.openFullPage(parsed.data);
        return;
      }
      records?.open(parsed.data);
    },
  };
}

export function useRecordMentionAdapter(
  records?: RecordNavigation,
): RecordMentionProvider {
  const { host, workspace } = useHostContext();
  const actions = useActionClient();
  const queryClient = useQueryClient();
  return useMemo(
    () =>
      buildRecordMentionAdapter({
        modules: host.modules,
        enabledApps: workspace.enabledApps,
        actions,
        records,
        queryClient,
      }),
    [host.modules, workspace.enabledApps, actions, records, queryClient],
  );
}
