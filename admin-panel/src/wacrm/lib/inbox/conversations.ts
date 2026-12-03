import type { Conversation, Contact, Tag } from "@wacrm/types";

/**
 * WACRM: the API (`GET /conversations`, `/conversations/:id`, `/events`)
 * returns each conversation with its contact — the store — and that
 * contact's `tags` already flat. The CRM's Supabase select embedded the
 * `contact_tags(tags(*))` join instead; {@link normalizeConversation} still
 * flattens that shape if it ever appears, and otherwise keeps the tags.
 */

/** A conversation as the API (or the CRM's old select) returns it. */
type RawContact = Contact & { contact_tags?: { tags: Tag | null }[] };
type RawConversation = Omit<Conversation, "contact"> & {
  contact?: RawContact | null;
};

/**
 * Flatten the embedded `contact_tags(tags(*))` join into `contact.tags`.
 * Safe to call on any conversation row; a row with
 * no contact (e.g. a freshly-inserted conversation) passes through untouched.
 */
export function normalizeConversation(raw: RawConversation): Conversation {
  const rawContact = raw.contact;
  if (!rawContact) return raw as Conversation;

  const { contact_tags, ...contact } = rawContact;
  // Already flat (WACRM's API): keep the contact's own tags. Overwriting
  // them with an empty list would lose data the API sent.
  if (contact_tags === undefined) return { ...raw, contact } as Conversation;
  return {
    ...raw,
    contact: {
      ...contact,
      tags: contact_tags
        .map((ct) => ct.tags)
        .filter((t): t is Tag => t != null),
    },
  };
}

export function normalizeConversations(
  rows: RawConversation[],
): Conversation[] {
  return rows.map(normalizeConversation);
}

export interface ContactFilters {
  /** Exact company match, or null for no company filter. */
  company: string | null;
}

/**
 * Whether a conversation passes the contact-based Inbox filters (issue #272).
 * A null `company` is a no-op, so the default (no filters) always matches.
 * WACRM: the CRM's tag filter is gone (client, 2026-12-03: no tags).
 */
export function matchesContactFilters(
  conversation: Conversation,
  { company }: ContactFilters,
): boolean {
  if (company !== null && conversation.contact?.company?.trim() !== company) {
    return false;
  }

  return true;
}
