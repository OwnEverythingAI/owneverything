import { useEffect, useState } from "react";
import { z } from "zod";
import type { ActionClient } from "@owneverything/core/web";

const Members = z.array(z.object({ id: z.string(), name: z.string() }));
/** The first 100 current members, for owner and assignee pickers. Needs member:read. */
export function useMembers(actions: ActionClient | undefined) {
  const [members, setMembers] = useState<z.infer<typeof Members>>([]);
  useEffect(() => {
    if (!actions?.permissions.includes("member:read")) return;
    let cancelled = false;
    void actions
      .execute("workspace.member.list", { limit: 100 })
      .then((value) => !cancelled && setMembers(Members.parse(value)))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions]);
  return members;
}
