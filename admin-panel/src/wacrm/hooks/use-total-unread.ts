"use client";

import { useWacrmEvents } from "@wacrm/realtime/provider";

/**
 * How many conversations have unread messages (the sidebar's Inbox dot). The CRM counted them
 * itself from Realtime events; WACRM's poll carries the server's own count instead, so it cannot
 * drift from what the inbox shows.
 */
export function useTotalUnread(): number {
  return useWacrmEvents().totals.unreadConversations;
}
