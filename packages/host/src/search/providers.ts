import { WorkspaceSearchPage } from "@owneverything/contracts";
import type { WebModule, WebSearchContribution } from "@owneverything/core/web";

export interface SearchProvider {
  id: string;
  module: WebModule;
  contribution: WebSearchContribution;
}
export function searchProviders(
  modules: readonly WebModule[],
  permissions: readonly string[],
): SearchProvider[] {
  return modules.flatMap((module) =>
    (module.search ?? [])
      .filter((contribution) => permissions.includes(contribution.permission))
      .map((contribution) => ({
        id: `${module.manifest.name}.${contribution.key}`,
        module,
        contribution,
      })),
  );
}
export function checkedSearchPage(
  provider: SearchProvider,
  value: unknown,
  limit: number,
) {
  const page = WorkspaceSearchPage.parse(value);
  if (page.rows.length > limit)
    throw new Error("Search provider exceeded its page limit");
  const identities = new Set<string>();
  for (const row of page.rows) {
    if (
      row.reference.module !== provider.module.manifest.name ||
      !provider.module.records?.some(
        (record) => record.type === row.reference.type,
      )
    )
      throw new Error("Search provider returned an unsupported record target");
    const key = JSON.stringify(row.reference);
    if (identities.has(key))
      throw new Error("Search provider returned a duplicate record");
    identities.add(key);
  }
  return page;
}
