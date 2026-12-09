import { useEffect, useState } from "react";
import { z } from "zod";
import type { ActionClient } from "@owneverything/core/web";
import type { Doc } from "./web-shared.ts";
const kinds = ["company", "project", "ticket"] as const;
type Options = Record<(typeof kinds)[number], { id: string; label: string }[]>;
export function Links({ doc, actions }: { doc?: Doc; actions: ActionClient }) {
  const [options, setOptions] = useState<Options>({
      company: [],
      project: [],
      ticket: [],
    }),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void (async () => {
      const values = await Promise.all(
        kinds.map(async (kind) => {
          const all: { id: string; label: string }[] = [];
          let after: string | undefined;
          for (;;) {
            const batch = z
              .array(z.object({ id: z.string(), label: z.string() }))
              .parse(
                await actions.execute("documents.link.list", {
                  kind,
                  limit: 100,
                  ...(after ? { after } : {}),
                }),
              );
            all.push(...batch);
            if (batch.length < 100) return all;
            after = batch.at(-1)!.id;
          }
        }),
      );
      if (active)
        setOptions({
          company: values[0]!,
          project: values[1]!,
          ticket: values[2]!,
        });
    })().catch((e) => {
      if (active) setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      active = false;
    };
  }, [actions]);
  return (
    <details>
      <summary>Business record links</summary>
      <p>
        Keep this document connected to the company, project, or support ticket
        it belongs to.
      </p>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {kinds.map((kind, index) => {
        const key = `${kind}Id` as const;
        return (
          <label key={kind}>
            {["Company", "Project", "Support ticket"][index]}
            <select
              aria-label={["Company", "Project", "Support ticket"][index]}
              name={key}
              defaultValue={doc?.[key] ?? ""}
            >
              <option value="">No link</option>
              {doc?.[key] && !options[kind].some((o) => o.id === doc[key]) && (
                <option value={doc[key]!}>Linked record unavailable</option>
              )}
              {options[kind].map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        );
      })}
    </details>
  );
}
