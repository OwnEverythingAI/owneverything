import { z } from "zod";
import {
  MessagingMember,
  ChannelSummary,
  MessageView,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
export type Conversation = z.infer<typeof ChannelSummary>;
export type Message = z.infer<typeof MessageView>;
export type Person = z.infer<typeof MessagingMember>;
export const errorText = (e: unknown) =>
  e instanceof Error ? e.message : "Unable to complete this action";
export async function directory(actions: ActionClient) {
  const all: Person[] = [];
  for (;;) {
    const after = all.at(-1)?.id;
    const batch = z.array(MessagingMember).parse(
      await actions.execute("workspace.member.list", {
        limit: 100,
        ...(after ? { after } : {}),
      }),
    );
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}
export function mergeMessages(old: Message[], fresh: Message[]) {
  return [...new Map([...old, ...fresh].map((m) => [m.id, m])).values()].sort(
    (a, b) => a.sequence - b.sequence,
  );
}
