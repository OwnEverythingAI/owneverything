import { sql } from "drizzle-orm";
import type { z } from "zod";
import type { MessageReaction } from "@owneverything/contracts";

/** Reply count for a selected `messaging_messages` row. */
export const replies =
  sql<number>`(select count(*) from messaging_messages reply where reply.organization_id = messaging_messages.organization_id and reply.channel_id = messaging_messages.channel_id and reply.parent_id = messaging_messages.id)`.mapWith(
    Number,
  );
/** Reader-relative reaction summary for a selected message, ordered by first use. */
export const reactionSummary = (readerId: string) =>
  sql<
    z.infer<typeof MessageReaction>[]
  >`coalesce((select json_agg(json_build_object('emoji', r.emoji, 'count', r.count, 'mine', r.mine) order by r.first, r.emoji) from (select reaction.emoji, count(*)::int as count, bool_or(reaction.user_id = ${readerId}) as mine, min(reaction.created_at) as first from messaging_reactions reaction where reaction.organization_id = messaging_messages.organization_id and reaction.message_id = messaging_messages.id group by reaction.emoji) r), '[]'::json)`;
