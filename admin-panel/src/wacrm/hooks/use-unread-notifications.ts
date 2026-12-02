"use client";

import { useWacrmEvents } from "@wacrm/realtime/provider";

/** This admin's unread notifications (the sidebar badge), from the server's count on each poll. */
export function useUnreadNotifications(): number {
  return useWacrmEvents().totals.unreadNotifications;
}
