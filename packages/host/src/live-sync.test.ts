import { test } from "node:test";
import assert from "node:assert/strict";
import { BADGE_REFRESH_EVENT } from "@owneverything/core/web";
import {
  LIVE_INVALIDATION_EVENT,
  createLiveSyncController,
  createWorkspaceQueryClient,
  type EventSourceLike,
  type InvalidationHint,
} from "./live-sync.ts";

class FakeTarget {
  readonly #listeners = new Map<string, Set<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: { type: string }): boolean {
    const set = this.#listeners.get(event.type);
    if (set) {
      for (const listener of [...set]) {
        listener(event);
      }
    }
    return true;
  }

  listenerCount(type: string): number {
    return this.#listeners.get(type)?.size ?? 0;
  }
}

class FakeEventSource extends FakeTarget implements EventSourceLike {
  readonly url: string;
  closed = false;

  constructor(url: string) {
    super();
    this.url = url;
  }

  close(): void {
    this.closed = true;
  }
}

class FakeDocument extends FakeTarget {
  visibilityState: DocumentVisibilityState = "visible";
}

class FakeWindow extends FakeTarget {
  readonly dispatched: Event[] = [];

  override dispatchEvent(event: Event): boolean {
    this.dispatched.push(event);
    return super.dispatchEvent(event);
  }
}

test("createWorkspaceQueryClient configures expected cache defaults", () => {
  const client = createWorkspaceQueryClient();
  const defaults = client.getDefaultOptions().queries;
  assert.equal(defaults?.staleTime, 30_000);
  assert.equal(defaults?.retry, 1);
  assert.equal(defaults?.refetchOnWindowFocus, false);
});

test("useLiveSync controller gates EventSource on enabled and visibility, and catches up on return", async () => {
  const queryClient = createWorkspaceQueryClient();
  const invalidated: string[] = [];
  const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
  queryClient.invalidateQueries = ((filters?: unknown) => {
    invalidated.push(filters ? "filtered" : "all");
    return origInvalidate(filters as Parameters<typeof origInvalidate>[0]);
  }) as typeof queryClient.invalidateQueries;

  const doc = new FakeDocument();
  const win = new FakeWindow();
  const sources: FakeEventSource[] = [];

  // Disabled -> opens nothing.
  const noopDispose = createLiveSyncController(
    { enabled: false, queryClient },
    {
      document: doc,
      window: win,
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
    },
  );
  assert.equal(sources.length, 0);
  noopDispose();

  // Hidden initially -> does not open until visible.
  doc.visibilityState = "hidden";
  let reconnectCount = 0;
  const dispose = createLiveSyncController(
    {
      enabled: true,
      queryClient,
      onReconnect: () => {
        reconnectCount += 1;
      },
    },
    {
      document: doc,
      window: win,
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
    },
  );
  assert.equal(sources.length, 0);

  // Transition hidden -> visible opens stream and catches up.
  doc.visibilityState = "visible";
  doc.dispatchEvent({ type: "visibilitychange" });
  assert.equal(sources.length, 1);
  assert.equal(sources[0]!.url, "/api/events");
  assert.equal(reconnectCount, 1);
  assert.deepEqual(invalidated, ["all"]);
  assert.ok(win.dispatched.some((e) => e.type === BADGE_REFRESH_EVENT));

  // Transition visible -> hidden closes stream immediately.
  doc.visibilityState = "hidden";
  doc.dispatchEvent({ type: "visibilitychange" });
  assert.equal(sources[0]!.closed, true);

  // Returning to visible opens a fresh stream and invalidates.
  win.dispatched.length = 0;
  invalidated.length = 0;
  doc.visibilityState = "visible";
  doc.dispatchEvent({ type: "visibilitychange" });
  assert.equal(sources.length, 2);
  assert.equal(sources[1]!.closed, false);
  assert.equal(reconnectCount, 2);
  assert.deepEqual(invalidated, ["all"]);
  assert.ok(win.dispatched.some((e) => e.type === BADGE_REFRESH_EVENT));

  dispose();
  assert.equal(sources[1]!.closed, true);
  assert.equal(doc.listenerCount("visibilitychange"), 0);
  assert.equal(win.listenerCount("pointerdown"), 0);
});

test("useLiveSync controller closes on idle timeout and reconnects on user activity", () => {
  const queryClient = createWorkspaceQueryClient();
  let invalidateAllCalls = 0;
  queryClient.invalidateQueries = (async () => {
    invalidateAllCalls += 1;
  }) as typeof queryClient.invalidateQueries;

  const doc = new FakeDocument();
  const win = new FakeWindow();
  const sources: FakeEventSource[] = [];
  let currentNow = 1_000;
  let nextTimerId = 1;
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let reconnects = 0;

  const dispose = createLiveSyncController(
    {
      enabled: true,
      queryClient,
      idleTimeoutMs: 60_000,
      onReconnect: () => {
        reconnects += 1;
      },
    },
    {
      document: doc,
      window: win,
      now: () => currentNow,
      setTimeout: (cb, ms) => {
        const id = nextTimerId++;
        timers.set(id, { cb, ms });
        return id as unknown as ReturnType<typeof globalThis.setTimeout>;
      },
      clearTimeout: (id) => {
        timers.delete(id as unknown as number);
      },
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
    },
  );

  assert.equal(sources.length, 1);
  assert.equal(timers.size, 1);

  // Activity within 10s throttle does not reset timer.
  currentNow = 5_000;
  const initialTimerId = [...timers.keys()][0]!;
  win.dispatchEvent(new Event("mousemove"));
  assert.equal(timers.has(initialTimerId), true);

  // Activity after 10s resets idle timer.
  currentNow = 15_000;
  win.dispatchEvent(new Event("keydown"));
  assert.equal(timers.has(initialTimerId), false);
  assert.equal(timers.size, 1);

  // Firing idle timer closes EventSource.
  const activeTimer = [...timers.values()][0]!;
  timers.clear();
  activeTimer.cb();
  assert.equal(sources[0]!.closed, true);

  // User resumes activity -> immediately reopens, invalidates, refreshes badges.
  currentNow = 90_000;
  win.dispatchEvent(new Event("pointerdown"));
  assert.equal(sources.length, 2);
  assert.equal(sources[1]!.closed, false);
  assert.equal(reconnects, 1);
  assert.equal(invalidateAllCalls, 1);
  assert.ok(win.dispatched.some((e) => e.type === BADGE_REFRESH_EVENT));

  dispose();
  assert.equal(sources[1]!.closed, true);
  assert.equal(timers.size, 0);
});

test("useLiveSync controller invalidates matching module queries and dispatches window events on invalidation", async () => {
  const queryClient = createWorkspaceQueryClient();
  let crmFetches = 0;
  let projectsFetches = 0;
  queryClient.setQueryDefaults(["crm", "pulse"], {
    queryFn: () => {
      crmFetches += 1;
      return { openCount: crmFetches };
    },
  });
  queryClient.setQueryDefaults(["projects", "tasks"], {
    queryFn: () => {
      projectsFetches += 1;
      return { count: projectsFetches };
    },
  });
  await queryClient.fetchQuery({ queryKey: ["crm", "pulse"] });
  await queryClient.fetchQuery({ queryKey: ["projects", "tasks"] });
  assert.equal(crmFetches, 1);
  assert.equal(projectsFetches, 1);

  const doc = new FakeDocument();
  const win = new FakeWindow();
  const sources: FakeEventSource[] = [];
  const receivedHints: InvalidationHint[] = [];

  const dispose = createLiveSyncController(
    {
      enabled: true,
      queryClient,
      onInvalidation: (hint) => receivedHints.push(hint),
    },
    {
      document: doc,
      window: win,
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
    },
  );

  // Malformed payload is ignored safely.
  sources[0]!.dispatchEvent({ type: "invalidation", data: "{not-json" } as never);
  sources[0]!.dispatchEvent({
    type: "invalidation",
    data: JSON.stringify({ module: 123 }),
  } as never);
  assert.equal(receivedHints.length, 0);

  // Valid invalidation hint for "crm" invalidates only ["crm", ...], not ["projects", ...].
  const hint: InvalidationHint = {
    organizationId: "org-1",
    module: "crm",
    entity: "deal",
    id: "deal-1",
    kind: "updated",
  };
  sources[0]!.dispatchEvent({
    type: "invalidation",
    data: JSON.stringify(hint),
  } as never);

  // Let tanstack query mark invalidated queries and refetch active queries if observed,
  // and verify cache invalidation state directly.
  assert.equal(queryClient.getQueryState(["crm", "pulse"])?.isInvalidated, true);
  assert.equal(
    queryClient.getQueryState(["projects", "tasks"])?.isInvalidated,
    false,
  );
  assert.deepEqual(receivedHints, [hint]);

  const liveEvent = win.dispatched.find(
    (e) => e.type === LIVE_INVALIDATION_EVENT,
  ) as CustomEvent<InvalidationHint> | undefined;
  assert.ok(liveEvent);
  assert.deepEqual(liveEvent.detail, hint);
  assert.ok(win.dispatched.some((e) => e.type === BADGE_REFRESH_EVENT));

  dispose();
});
