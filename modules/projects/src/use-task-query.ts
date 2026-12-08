import { useEffect, useRef, useState } from "react";
import {
  TaskSearchResult,
  type TaskQueryFilters,
  type TaskSearchRow,
  type TaskQueryCursor,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import type { z } from "zod";

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";

export function localDate(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Unable to load work";

export function useTaskQuery(
  actions: ActionClient,
  filters: z.infer<typeof TaskQueryFilters> & {
    dueFrom?: string;
    dueThrough?: string;
  },
  revision: number,
) {
  const [rows, setRows] = useState<z.infer<typeof TaskSearchRow>[]>([]);
  const [cursor, setCursor] = useState<z.infer<typeof TaskQueryCursor> | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [liveRevision, setLiveRevision] = useState(0);
  // The server cannot know the browser's local day. Keep hydration stable,
  // then resolve the date before issuing date-dependent queries.
  const [today, setToday] = useState("");
  const request = useRef(0);
  const canRead = actions.permissions.includes("project:read");
  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "projects") {
        setLiveRevision((value) => value + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);
  useEffect(() => {
    setToday(localDate());
    const timer = setInterval(() => setToday(localDate()), 60_000);
    const refreshDate = () => setToday(localDate());
    window.addEventListener("focus", refreshDate);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshDate);
    };
  }, []);
  useEffect(() => {
    const token = ++request.current;
    setRows([]);
    setCursor(null);
    setError("");
    setLoading(canRead);
    if (!canRead || !today) return;
    const timer = setTimeout(() => {
      void actions
        .execute("projects.task.search", { ...filters, today, limit: 50 })
        .then((result) => {
          if (request.current !== token) return;
          const page = TaskSearchResult.parse(result);
          setRows(page.rows);
          setCursor(page.nextCursor);
        })
        .catch((cause) => {
          if (request.current === token) setError(errorText(cause));
        })
        .finally(() => {
          if (request.current === token) setLoading(false);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      ++request.current;
    };
  }, [actions, canRead, filters, today, revision, liveRevision]);
  async function loadMore() {
    if (loading || !cursor) return;
    const token = request.current;
    setLoading(true);
    setError("");
    try {
      const result = await actions.execute("projects.task.search", {
        ...filters,
        today,
        cursor,
        limit: 50,
      });
      if (request.current !== token) return;
      const page = TaskSearchResult.parse(result);
      setRows((previous) => [
        ...previous,
        ...page.rows.filter(
          (row) => !previous.some((entry) => entry.id === row.id),
        ),
      ]);
      setCursor(page.nextCursor);
    } catch (cause) {
      if (request.current === token) setError(errorText(cause));
    } finally {
      if (request.current === token) setLoading(false);
    }
  }
  return {
    rows,
    loading,
    error,
    today,
    hasMore: Boolean(cursor),
    loadMore,
    canRead,
  };
}
