import { useEffect, useRef, useState } from "react";
import type { ActionClient } from "@owneverything/core/web";
import type { z } from "zod";
import {
  CrmView,
  dealFilters,
  errorText,
  readPermission,
  searchSchemas,
  type CrmRow,
  type CustomRecord,
} from "./web-data.ts";

export type AnyCrmTableRow = CrmRow | CustomRecord;

export function useCrmQuery(
  actions: ActionClient,
  view: Partial<z.infer<typeof CrmView>> &
    Pick<z.infer<typeof CrmView>, "entity" | "query">,
  revision: number,
) {
  const [rows, setRows] = useState<AnyCrmTableRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const epoch = useRef(0);
  const key = JSON.stringify({
    entity: view.entity,
    objectSlug: view.objectSlug,
    query: view.query,
    stage: view.stage,
    stageKey: view.stageKey,
    ownership: view.ownership,
    ownerId: view.ownerId,
    companyId: view.companyId,
    closeFrom: view.closeFrom,
    closeThrough: view.closeThrough,
    currency: view.currency,
    minValueMinor: view.minValueMinor,
    maxValueMinor: view.maxValueMinor,
    filter: view.filter,
    sort: view.sort,
  });

  const isCustom = view.entity === "custom_record";
  const isList = view.entity === "list";
  const canRead = isList
    ? false
    : isCustom
      ? actions.permissions.includes("customer:read")
      : actions.permissions.includes(readPermission[view.entity as "company" | "contact" | "deal"]);

  const sanitizedFilter =
    view.filter && view.filter.rules.length > 0
      ? {
          conjunction: view.filter.conjunction,
          rules: view.filter.rules.filter(
            (rule) =>
              rule.operator === "is_empty" ||
              rule.operator === "is_not_empty" ||
              (rule.value !== undefined &&
                rule.value !== null &&
                rule.value !== "" &&
                (!Array.isArray(rule.value) || rule.value.length > 0)),
          ),
        }
      : undefined;
  const activeFilter =
    sanitizedFilter && sanitizedFilter.rules.length > 0
      ? sanitizedFilter
      : undefined;

  const input = () => {
    if (isCustom) {
      return {
        objectSlug: view.objectSlug,
        query: view.query,
        ...(activeFilter ? { filter: activeFilter } : {}),
        ...(view.sort ? { sort: view.sort } : {}),
      };
    }
    if (view.entity === "deal") {
      return {
        query: view.query,
        ...dealFilters(view),
        ...(activeFilter ? { filter: activeFilter } : {}),
        ...(view.sort ? { sort: view.sort } : {}),
      };
    }
    return {
      query: view.query,
      ...(view.entity !== "company" && view.companyId
        ? { companyId: view.companyId }
        : {}),
      ...(activeFilter ? { filter: activeFilter } : {}),
      ...(view.sort ? { sort: view.sort } : {}),
    };
  };

  useEffect(() => {
    const current = ++epoch.current;
    setRows([]);
    setCursor(null);
    setNextOffset(null);
    setError("");
    setLoading(canRead);
    if (!canRead || (isCustom && !view.objectSlug)) {
      setLoading(false);
      return;
    }
    const actionName = isCustom
      ? "crm.record.list"
      : `crm.${view.entity}.search`;
    const timer = setTimeout(
      () => {
        void actions
          .execute(actionName, { ...input(), limit: 50 })
          .then((value) => {
            if (current !== epoch.current) return;
            if (isCustom) {
              const page = searchSchemas.custom_record.parse(value);
              setRows(page.rows);
              setNextOffset(page.nextOffset);
              setCursor(page.nextOffset !== null ? String(page.nextOffset) : null);
            } else {
              const page = searchSchemas[view.entity as "company" | "contact" | "deal"].parse(value);
              setRows(page.rows);
              const nextOff = page.nextOffset ?? null;
              setNextOffset(nextOff);
              setCursor(
                view.sort
                  ? nextOff !== null
                    ? String(nextOff)
                    : null
                  : page.nextCursor,
              );
            }
          })
          .catch((cause) => {
            if (current === epoch.current) setError(errorText(cause));
          })
          .finally(() => {
            if (current === epoch.current) setLoading(false);
          });
      },
      view.query ? 180 : 0,
    );
    return () => {
      clearTimeout(timer);
      epoch.current++;
    };
  }, [actions, key, revision, reload, canRead]);

  async function loadMore() {
    if ((!cursor && nextOffset === null) || loading || isList) return;
    const current = epoch.current;
    setLoading(true);
    setError("");
    try {
      if (isCustom) {
        const page = searchSchemas.custom_record.parse(
          await actions.execute("crm.record.list", {
            ...input(),
            offset: nextOffset ?? rows.length,
            limit: 50,
          }),
        );
        if (current === epoch.current) {
          setRows((previous) => [
            ...previous,
            ...page.rows.filter(
              (row) => !previous.some((existing) => existing.id === row.id),
            ),
          ]);
          setNextOffset(page.nextOffset);
          setCursor(page.nextOffset !== null ? String(page.nextOffset) : null);
        }
      } else {
        const entity = view.entity as "company" | "contact" | "deal";
        const pagination = view.sort
          ? { offset: nextOffset ?? rows.length }
          : cursor
            ? { after: cursor }
            : {};
        const page = searchSchemas[entity].parse(
          await actions.execute(`crm.${entity}.search`, {
            ...input(),
            ...pagination,
            limit: 50,
          }),
        );
        if (current === epoch.current) {
          setRows((previous) => [
            ...previous,
            ...page.rows.filter(
              (row) => !previous.some((existing) => existing.id === row.id),
            ),
          ]);
          const nextOff = page.nextOffset ?? null;
          setNextOffset(nextOff);
          setCursor(
            view.sort
              ? nextOff !== null
                ? String(nextOff)
                : null
              : page.nextCursor,
          );
        }
      }
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause));
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }

  return {
    rows,
    cursor,
    loading,
    error,
    canRead,
    loadMore,
    refresh: () => setReload((value) => value + 1),
  };
}
