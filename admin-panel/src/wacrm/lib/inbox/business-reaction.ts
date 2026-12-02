import type { MessageReaction } from "@wacrm/types";
import { wacrmFetch } from "@wacrm/data/client";

export interface ReactionGroup {
  emoji: string;
  count: number;
  byBusiness: boolean;
}

export function businessReactionOn(
  reactions: readonly MessageReaction[] | undefined,
  messageId: string,
): MessageReaction | undefined {
  return reactions?.find(
    (r) => r.message_id === messageId && r.actor_type === "agent",
  );
}

export function groupReactions(
  reactions: readonly MessageReaction[],
): ReactionGroup[] {
  const groups = new Map<string, ReactionGroup>();
  for (const r of reactions) {
    const byBusiness = r.actor_type === "agent";
    const existing = groups.get(r.emoji);
    if (existing) {
      existing.count += 1;
      existing.byBusiness = existing.byBusiness || byBusiness;
    } else {
      groups.set(r.emoji, { emoji: r.emoji, count: 1, byBusiness });
    }
  }
  return [...groups.values()];
}

export function withBusinessReaction(
  reactions: readonly MessageReaction[],
  change: {
    messageId: string;
    conversationId: string;
    userId: string;
    emoji: string;
    now: Date;
  },
): MessageReaction[] {
  const current = businessReactionOn(reactions, change.messageId);
  const others = reactions.filter(
    (r) => !(r.message_id === change.messageId && r.actor_type === "agent"),
  );
  if (change.emoji === "") return others;

  const replacement: MessageReaction =
    current && current.actor_id === change.userId
      ? { ...current, emoji: change.emoji }
      : {
          id: `temp-${change.now.getTime()}`,
          message_id: change.messageId,
          conversation_id: change.conversationId,
          actor_type: "agent",
          actor_id: change.userId,
          emoji: change.emoji,
          created_at: change.now.toISOString(),
        };
  return [...others, replacement];
}

/**
 * WACRM: the business's reaction goes through `POST /react`, which sends it to WhatsApp and records
 * it (one per message; an empty emoji takes it back). Same `{ message } | null` answer as before.
 */
export async function removeBusinessReaction(messageId: string): Promise<{ message: string } | null> {
  const { error } = await wacrmFetch("/react", { method: "POST", body: { message_id: messageId, emoji: "" } });
  return error;
}

export async function setBusinessReaction(
  target: { messageId: string; conversationId: string },
  emoji: string,
): Promise<{ message: string } | null> {
  const { error } = await wacrmFetch("/react", { method: "POST", body: { message_id: target.messageId, emoji } });
  return error;
}
