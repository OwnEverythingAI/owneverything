import { useRef, useState } from "react";
import { z } from "zod";
import { AgentIdentity, AgentIdentityPage } from "@owneverything/contracts";
import { errorText, type ActionClient } from "@owneverything/core/web";
/** Keep the same receipt key when retrying the same failed request. */
export function useMutation(actions: ActionClient) {
  const attempt = useRef<{
    fingerprint: string;
    key: string;
  } | null>(null);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function execute(
    name: string,
    input: unknown,
    accept: (output: unknown) => void,
  ) {
    if (lock.current) return;
    lock.current = true;
    const fingerprint = JSON.stringify({ name, input });
    if (attempt.current?.fingerprint !== fingerprint)
      attempt.current = { fingerprint, key: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      accept(await actions.execute(name, input, attempt.current.key));
      attempt.current = null;
    } catch (error) {
      setError(errorText(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { busy, error, execute };
}
/** Every registered agent. This list pages by cursor, not by the last ID. */
export async function listAgents(actions: ActionClient) {
  const rows: z.infer<typeof AgentIdentity>[] = [];
  let after: string | null | undefined;
  do {
    const page = AgentIdentityPage.parse(
      await actions.execute("workspace.agent.list", {
        limit: 100,
        ...(after ? { after } : {}),
      }),
    );
    rows.push(...page.rows);
    after = page.nextAfter;
  } while (after);
  return rows;
}
export async function listAll<
  T extends {
    id: string;
  },
>(actions: ActionClient, name: string, schema: z.ZodType<T>): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const after = rows.at(-1)?.id;
    const batch = z.array(schema).parse(
      await actions.execute(name, {
        limit: 100,
        ...(after ? { after } : {}),
      }),
    );
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}
