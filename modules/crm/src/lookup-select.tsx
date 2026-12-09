import { useEffect, useRef, useState } from "react";
import { errorText, type ActionClient } from "@owneverything/core/web";
import {
  readPermission,
  recordName,
  schemas,
  searchSchemas,
  type Entity,
} from "./web-data.ts";

type Option = { id: string; name: string };
/** Bounded server lookup: selected records resolve even outside the loaded page. */
export function LookupSelect({
  actions,
  entity,
  value,
  onChange,
  label,
  name,
  required = false,
}: {
  actions: ActionClient;
  entity: Extract<Entity, "company" | "contact">;
  value: string;
  onChange(value: string): void;
  label: string;
  name: string;
  required?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<Option[]>([]);
  const [selected, setSelected] = useState<Option | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const epoch = useRef(0);
  const allowed = actions.permissions.includes(readPermission[entity]);
  useEffect(() => {
    let cancelled = false;
    setSelected(null);
    if (!value || !allowed) return;
    void actions
      .execute(`crm.${entity}.get`, { id: value })
      .then((result) => {
        const record = schemas[entity].parse(result);
        if (!cancelled)
          setSelected({ id: record.id, name: recordName(record) });
      })
      .catch(() => {
        /* Keep the existing ID without inventing a name. */
      });
    return () => {
      cancelled = true;
    };
  }, [actions, entity, value, allowed]);
  useEffect(() => {
    const current = ++epoch.current;
    setOptions([]);
    setCursor(null);
    setError("");
    setLoading(allowed);
    if (!allowed) return;
    const timer = setTimeout(
      () => {
        void actions
          .execute(`crm.${entity}.search`, { query, limit: 50 })
          .then((result) => {
            const page = searchSchemas[entity].parse(result);
            if (current === epoch.current) {
              setOptions(
                page.rows.map((record) => ({
                  id: record.id,
                  name: recordName(record),
                })),
              );
              setCursor(page.nextCursor);
            }
          })
          .catch((cause) => {
            if (current === epoch.current) setError(errorText(cause));
          })
          .finally(() => {
            if (current === epoch.current) setLoading(false);
          });
      },
      query ? 150 : 0,
    );
    return () => {
      clearTimeout(timer);
      epoch.current++;
    };
  }, [actions, entity, query, allowed]);
  async function more() {
    if (!cursor || loading) return;
    const current = epoch.current;
    setLoading(true);
    setError("");
    try {
      const page = searchSchemas[entity].parse(
        await actions.execute(`crm.${entity}.search`, {
          query,
          after: cursor,
          limit: 50,
        }),
      );
      if (current === epoch.current) {
        setOptions((old) => [
          ...old,
          ...page.rows
            .filter((record) => !old.some((item) => item.id === record.id))
            .map((record) => ({ id: record.id, name: recordName(record) })),
        ]);
        setCursor(page.nextCursor);
      }
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause));
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }
  return (
    <div className="crm-lookup">
      <label>
        {label}
        <select
          aria-label={label}
          name={name}
          value={value}
          required={required}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">
            {required ? `Choose a ${entity}` : `No ${entity}`}
          </option>
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
          {value && !options.some((option) => option.id === value) && (
            <option value={value}>{selected?.name ?? value}</option>
          )}
        </select>
      </label>
      {allowed ? (
        <details>
          <summary>Find another {entity}</summary>
          <input
            aria-label={`Find ${entity}`}
            value={query}
            placeholder={`Search ${entity === "company" ? "companies" : "contacts"}…`}
            maxLength={200}
            onChange={(event) => setQuery(event.target.value)}
          />
          {loading && <small role="status">Loading {entity} options…</small>}
          {!loading && !options.length && !error && (
            <small>No matching records.</small>
          )}
          {cursor && (
            <button
              type="button"
              disabled={loading}
              aria-label={`Load more ${entity === "company" ? "companies" : "contacts"}`}
              onClick={() => void more()}
            >
              Load more
            </button>
          )}
        </details>
      ) : (
        <small>
          Your role cannot list {entity === "company" ? "companies" : "contacts"}.
        </small>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
    </div>
  );
}
