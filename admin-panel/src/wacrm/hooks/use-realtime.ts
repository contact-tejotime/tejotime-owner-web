"use client";

import { useCallback, useState } from "react";
import type { Message, Conversation } from "@wacrm/types";
import { useWacrmEvent, useWacrmEvents } from "@wacrm/realtime/provider";

/**
 * The CRM's useRealtime, unchanged for its callers, now fed by WACRM's poller
 * (realtime/provider.tsx) instead of a Supabase channel. `isConnected` is the poller's health: it
 * drops on a failed or truncated poll and comes back on the next good one, which is what makes the
 * inbox's reconnect resync reload its lists.
 */

interface RealtimeEvent<T> {
  eventType: "INSERT" | "UPDATE" | "DELETE";
  new: T;
  old: Partial<T>;
}

interface UseRealtimeOptions {
  channelName: string;
  onMessageEvent?: (event: RealtimeEvent<Message>) => void;
  onConversationEvent?: (event: RealtimeEvent<Conversation>) => void;
  enabled?: boolean;
}

export function useRealtime({ onMessageEvent, onConversationEvent, enabled = true }: UseRealtimeOptions) {
  const { connected } = useWacrmEvents();
  const [stopped, setStopped] = useState(false);
  const active = enabled && !stopped;
  useWacrmEvent<Message>("message", onMessageEvent, active && !!onMessageEvent);
  useWacrmEvent<Conversation>("conversation", onConversationEvent, active && !!onConversationEvent);

  const unsubscribe = useCallback(() => setStopped(true), []);
  return { isConnected: active && connected, unsubscribe };
}
