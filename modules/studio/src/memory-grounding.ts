import { MemoryEntry, MemoryThread } from "@owneverything/contracts";
import type { ActionContext, ActionRegistry } from "@owneverything/core";
import {
  StudioMemoryRefSnapshot,
  type StudioMemoryRefInput,
} from "./contracts.ts";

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
          excerpt: (thread.brief?.problem ?? "").slice(0, 600),
          version: thread.version,
          capturedAt,
        }),
      );
    }
  }

  return snapshots;
}
