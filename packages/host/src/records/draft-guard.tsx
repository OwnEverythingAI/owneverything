import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import type { RecordDraftGuard } from "@owneverything/core/web";
import { readRecordLocation, type WorkspaceSearch } from "./location.ts";

function identity(search: WorkspaceSearch) {
  const target = readRecordLocation(search);
  return target.state === "open"
    ? JSON.stringify(target.reference)
    : target.state;
}

/** Keeps draft content in its module; the host only knows whether it can leave. */
export function useRecordDraftGuard(
  recordKey: string,
  options?: { scope?: "search" | "pathname" },
) {
  const scope = options?.scope ?? "search";
  const activeKey = useRef(recordKey);
  activeKey.current = recordKey;
  const state = useRef({ key: recordKey, dirty: false, pending: false });
  const [notice, setNotice] = useState<"discard" | "pending" | null>(null);
  const [pending, setPending] = useState(false);
  const confirmation = useRef<{
    resolve(value: boolean): void;
  } | null>(null);
  // A dismissal requested during a save waits for its result instead of being
  // dropped. It continues only when the save leaves no draft behind; a failed
  // save keeps the editor and its error in place.
  const deferred = useRef<{ resolve(value: boolean): void } | null>(null);
  const settle = useCallback((value: boolean) => {
    const waiting = deferred.current;
    deferred.current = null;
    waiting?.resolve(value);
  }, []);
  const confirmDiscard = useCallback(async () => {
    if (activeKey.current !== recordKey) return false;
    const current = state.current;
    if (current.key !== recordKey) return true;
    if (confirmation.current || deferred.current) return false;
    if (current.pending) {
      setNotice("pending");
      const saved = await new Promise<boolean>((resolve) => {
        deferred.current = { resolve };
      });
      return saved && activeKey.current === recordKey;
    }
    if (!current.dirty) return true;
    let resolve!: (value: boolean) => void;
    const promise = new Promise<boolean>((done) => {
      resolve = done;
    });
    confirmation.current = { resolve };
    setNotice("discard");
    return promise;
  }, [recordKey]);
  const guard = useMemo<RecordDraftGuard>(
    () => ({
      report(next) {
        if (activeKey.current !== recordKey) return;
        state.current = { key: recordKey, ...next };
        setPending(next.pending);
        if (!next.pending) {
          setNotice((old) => (old === "pending" ? null : old));
          settle(!next.dirty);
        }
      },
      confirmDiscard,
    }),
    [recordKey, confirmDiscard, settle],
  );
  useEffect(() => {
    setNotice(null);
    setPending(false);
    return () => {
      confirmation.current?.resolve(false);
      confirmation.current = null;
      settle(false);
    };
  }, [recordKey, settle]);
  useBlocker({
    shouldBlockFn: async ({ current, next }) => {
      const leavesRecord =
        scope === "pathname"
          ? current.pathname !== next.pathname
          : current.pathname !== next.pathname ||
            identity(current.search) !== identity(next.search);
      return leavesRecord ? !(await confirmDiscard()) : false;
    },
    enableBeforeUnload: () =>
      state.current.key === activeKey.current &&
      (state.current.dirty || state.current.pending),
  });
  function choose(discard: boolean) {
    if (discard && state.current.pending) return;
    if (discard) state.current.dirty = false;
    setNotice(null);
    const waiting = confirmation.current;
    confirmation.current = null;
    waiting?.resolve(discard);
  }
  function stay() {
    setNotice(null);
    settle(false);
  }
  return {
    guard,
    confirmDiscard,
    confirmation: notice && (
      <section
        className="record-draft-notice"
        role="alert"
        aria-label="Unsaved record changes"
      >
        {notice === "pending" ? (
          <>
            <p>
              A change is still being saved. This continues once it is saved;
              if saving fails, your changes stay here.
            </p>
            <div>
              <button type="button" autoFocus onClick={stay}>
                Stay here
              </button>
            </div>
          </>
        ) : (
          <>
            <p>You have unsaved changes in this panel.</p>
            <div>
              <button type="button" autoFocus onClick={() => choose(false)}>
                Keep editing
              </button>
              <button
                className="danger"
                type="button"
                disabled={pending}
                onClick={() => choose(true)}
              >
                Discard changes
              </button>
            </div>
          </>
        )}
      </section>
    ),
  };
}
