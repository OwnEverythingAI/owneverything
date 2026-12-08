import { RecordReference } from "@owneverything/contracts";

export type WorkspaceSearch = Record<string, unknown>;
const keys = ["recordModule", "recordType", "recordId", "recordView"] as const;

/** Preserve module-owned search fields; only the host's reserved fields change. */
export function withRecord(
  search: WorkspaceSearch,
  reference: RecordReference | null,
  expanded = false,
): WorkspaceSearch {
  const next = { ...search };
  for (const key of keys) delete next[key];
  if (!reference) return next;
  const checked = RecordReference.parse(reference);
  return {
    ...next,
    recordModule: checked.module,
    recordType: checked.type,
    recordId: checked.id,
    ...(expanded ? { recordView: "full" } : {}),
  };
}

export function readRecordLocation(
  search: WorkspaceSearch,
):
  | { state: "closed" }
  | { state: "invalid" }
  | { state: "open"; reference: RecordReference; expanded: boolean } {
  if (!keys.some((key) => search[key] !== undefined))
    return { state: "closed" };
  const result = RecordReference.safeParse({
    module: search.recordModule,
    type: search.recordType,
    id: search.recordId,
  });
  if (
    !result.success ||
    (search.recordView !== undefined && search.recordView !== "full")
  )
    return { state: "invalid" };
  return {
    state: "open",
    reference: result.data,
    expanded: search.recordView === "full",
  };
}
