import { useRef, useState } from "react";
import { z } from "zod";
import { errorText, type ActionClient } from "@owneverything/core/web";
/** A conversation's triage status: its label and the badge tone that carries it. */
export const threadStatus = {
  open: { label: "Open", tone: "accent" },
  waiting: { label: "Waiting", tone: "warn" },
  resolved: { label: "Resolved", tone: "success" },
} as const;
export function useMutation(actions: ActionClient | undefined) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const retry = useRef<{ fingerprint: string; key: string } | null>(null);
  return {
    busy,
    error,
    setError,
    run: async (
      name: string,
      input: unknown,
      done?: (value: unknown) => void,
    ) => {
      if (!actions || busy) return;
      const fingerprint = JSON.stringify([name, input]);
      if (retry.current?.fingerprint !== fingerprint)
        retry.current = { fingerprint, key: crypto.randomUUID() };
      setBusy(true);
      setError("");
      try {
        const value = await actions.execute(name, input, retry.current.key);
        retry.current = null;
        done?.(value);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
  };
}
export const Option = z.object({ id: z.string(), name: z.string() });
export async function options(
  actions: ActionClient,
  name: string,
  permission: string,
) {
  if (!actions.permissions.includes(permission)) return [];
  let result: z.infer<typeof Option>[] = [];
  let after: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = z.array(Option).parse(
      await actions.execute(name, {
        limit: 100,
        ...(after ? { after } : {}),
      }),
    );
    result.push(...page);
    if (page.length < 100) break;
    after = page.at(-1)?.id;
  }
  return result;
}
