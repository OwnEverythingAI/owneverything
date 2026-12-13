import {
  MemoryEntry,
  MemoryThread,
  StudioMemoryRefSnapshot,
  type StudioDraftRecord,
  type StudioMemoryRefInput,
} from "@owneverything/contracts";
import type { ActionContext, ActionRegistry } from "@owneverything/core";

export const REDACTED_MEMORY_REF_TITLE = "Restricted memory reference";

export async function resolveMemorySnapshots(
  actions: Pick<ActionRegistry, "invoke">,
  ctx: ActionContext,
  refs: readonly StudioMemoryRefInput[],
): Promise<StudioMemoryRefSnapshot[]> {
  if (refs.length === 0) return [];

  const deduped: StudioMemoryRefInput[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(ref);
  }

  const capturedAt = new Date().toISOString();
  const snapshots: StudioMemoryRefSnapshot[] = [];

  for (const ref of deduped) {
    if (ref.kind === "entry") {
      const entry = MemoryEntry.parse(
        await actions.invoke("memory.entry.get", { id: ref.id }, ctx),
      );
      snapshots.push(
        StudioMemoryRefSnapshot.parse({
          kind: "entry",
          id: entry.id,
          title: entry.title.slice(0, 200),
          excerpt: entry.body.slice(0, 600),
          version: entry.version,
          capturedAt,
        }),
      );
    } else {
      const thread = MemoryThread.parse(
        await actions.invoke("memory.brief.get", { id: ref.id }, ctx),
      );
      snapshots.push(
        StudioMemoryRefSnapshot.parse({
          kind: "brief",
          id: thread.id,
          title: (thread.brief?.title ?? "Reviewed brief").slice(0, 200),
          excerpt: "",
          version: thread.version,
          capturedAt,
        }),
      );
    }
  }

  return snapshots;
}

export async function redactUnauthorizedMemoryRefs(
  actions: Pick<ActionRegistry, "invoke">,
  ctx: ActionContext,
  drafts: readonly StudioDraftRecord[],
): Promise<StudioDraftRecord[]> {
  if (drafts.length === 0) return [];
  if (!drafts.some((draft) => draft.memoryRefs.length > 0)) {
    return [...drafts];
  }

  const hasMemoryRead = ctx.permissions.includes("memory:read");
  const accessCache = new Map<string, boolean>();

  const canAccessRef = async (ref: StudioMemoryRefSnapshot): Promise<boolean> => {
    if (!hasMemoryRead) return false;
    const key = `${ref.kind}:${ref.id}`;
    const cached = accessCache.get(key);
    if (cached !== undefined) return cached;

    let allowed = false;
    try {
      if (ref.kind === "entry") {
        await actions.invoke("memory.entry.get", { id: ref.id }, ctx);
      } else {
        await actions.invoke("memory.brief.get", { id: ref.id }, ctx);
      }
      allowed = true;
    } catch {
      allowed = false;
    }
    accessCache.set(key, allowed);
    return allowed;
  };

  const result: StudioDraftRecord[] = [];
  for (const draft of drafts) {
    if (draft.memoryRefs.length === 0) {
      result.push(draft);
      continue;
    }
    let changed = false;
    const nextRefs: StudioMemoryRefSnapshot[] = [];
    for (const ref of draft.memoryRefs) {
      if (await canAccessRef(ref)) {
        nextRefs.push(ref);
      } else {
        changed = true;
        nextRefs.push({
          ...ref,
          title: REDACTED_MEMORY_REF_TITLE,
          excerpt: "",
        });
      }
    }
    result.push(changed ? { ...draft, memoryRefs: nextRefs } : draft);
  }
  return result;
}
