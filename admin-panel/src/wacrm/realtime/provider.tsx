"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { wacrmFetch } from "@wacrm/data/client";
import { ChangeTracker, nextPollDelay, SERVER_OVERLAP_MS, type RowChange, type VersionedRow } from "./dedupe";

/**
 * WACRM's live updates (docs/wacrm.md §Live updates): ONE poller per tab, in place of the CRM's
 * Supabase Realtime channels. It asks `GET /admin/wacrm/events?since=<cursor>` every 2 s while the
 * tab is visible (15 s hidden, backing off on errors) and hands each changed row to whoever
 * subscribed, as the INSERT / UPDATE / DELETE events the CRM's code expects (realtime/dedupe.ts).
 *
 * The CRM's hooks keep their signatures on top of this (useRealtime, usePresence, useTotalUnread,
 * useUnreadNotifications, the thread's reaction feed), so SSE or sockets could replace the poller
 * later without touching a screen.
 *
 * `connected` drops to false when a poll fails or the server says too much changed to send
 * (`truncated`), and comes back on the next good poll: the inbox's reconnect resync then reloads its
 * lists, exactly as it did after a lost websocket.
 */

export type EventKind = "message" | "conversation" | "reaction" | "notification" | "presence";

export interface WacrmTotals {
  unreadConversations: number;
  unreadNotifications: number;
}

interface EventsResponse {
  cursor: string;
  conversations: VersionedRow[];
  messages: VersionedRow[];
  reactions: VersionedRow[];
  notifications: VersionedRow[];
  presence: (Omit<VersionedRow, "id"> & { user_id: string })[];
  totals: WacrmTotals;
  truncated: boolean;
}

type Handler = (change: RowChange<VersionedRow>) => void;

interface EventsContextValue {
  subscribe: (kind: EventKind, handler: Handler) => () => void;
  connected: boolean;
  totals: WacrmTotals;
  /** The open conversation, whose reactions the poll should include. */
  setFocusConversation: (id: string | null) => void;
  /** Poll now rather than at the next tick (after this tab wrote something). */
  pollNow: () => void;
}

const EventsContext = createContext<EventsContextValue | null>(null);

export function WacrmEventsProvider({ children }: { children: ReactNode }) {
  const handlers = useRef(new Map<EventKind, Set<Handler>>());
  const tracker = useRef(new ChangeTracker());
  const focus = useRef<string | null>(null);
  const wake = useRef<() => void>(() => {});
  const [connected, setConnected] = useState(true);
  const [totals, setTotals] = useState<WacrmTotals>({ unreadConversations: 0, unreadNotifications: 0 });

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cursor: string | null = null;
    let errors = 0;
    let inFlight = false;
    let again = false;

    const emit = (kind: EventKind, rows: VersionedRow[], windowStart: number) => {
      // Always run the tracker, subscribed or not: a screen that mounts later must not be handed
      // a version the poller already moved past.
      const changes = tracker.current.changes(kind, rows, windowStart);
      const subs = handlers.current.get(kind);
      if (!subs?.size) return;
      for (const change of changes) for (const h of subs) h(change);
    };

    const schedule = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(poll, nextPollDelay(document.visibilityState === "visible", errors));
    };

    const poll = async () => {
      if (stopped) return;
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      const since = cursor;
      const { data, error } = await wacrmFetch<EventsResponse>("/events", {
        query: { since: since ?? undefined, conversationId: since ? (focus.current ?? undefined) : undefined },
      });
      inFlight = false;
      if (stopped) return;
      if (error) {
        errors++;
        setConnected(false);
      } else {
        errors = 0;
        setTotals((prev) =>
          prev.unreadConversations === data.totals.unreadConversations &&
          prev.unreadNotifications === data.totals.unreadNotifications
            ? prev
            : data.totals,
        );
        if (since) {
          const windowStart = Date.parse(since) - SERVER_OVERLAP_MS;
          emit("conversation", data.conversations, windowStart);
          emit("message", data.messages, windowStart);
          emit("reaction", data.reactions, windowStart);
          emit("notification", data.notifications, windowStart);
          emit(
            "presence",
            data.presence.map((p) => ({ ...p, id: p.user_id })),
            windowStart,
          );
        }
        cursor = data.cursor;
        // Too much changed to deliver: a moment "disconnected" makes the screens reload their lists.
        setConnected(!data.truncated);
      }
      if (again) {
        again = false;
        void poll();
        return;
      }
      schedule();
    };

    wake.current = () => {
      if (timer) clearTimeout(timer);
      void poll();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") wake.current();
      else schedule();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void poll();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const subscribe = useCallback((kind: EventKind, handler: Handler) => {
    let set = handlers.current.get(kind);
    if (!set) {
      set = new Set();
      handlers.current.set(kind, set);
    }
    const subs = set;
    subs.add(handler);
    return () => {
      subs.delete(handler);
    };
  }, []);

  const setFocusConversation = useCallback((id: string | null) => {
    focus.current = id;
  }, []);

  const pollNow = useCallback(() => wake.current(), []);

  const value = useMemo(
    () => ({ subscribe, connected, totals, setFocusConversation, pollNow }),
    [subscribe, connected, totals, setFocusConversation, pollNow],
  );
  return <EventsContext.Provider value={value}>{children}</EventsContext.Provider>;
}

const NOOP_CONTEXT: EventsContextValue = {
  subscribe: () => () => {},
  connected: false,
  totals: { unreadConversations: 0, unreadNotifications: 0 },
  setFocusConversation: () => {},
  pollNow: () => {},
};

export function useWacrmEvents(): EventsContextValue {
  return useContext(EventsContext) ?? NOOP_CONTEXT;
}

/**
 * Subscribe to one kind of change. The handler is read through a ref, so a parent re-rendering with
 * a fresh closure never re-subscribes (the CRM's useRealtime did the same).
 */
export function useWacrmEvent<T>(kind: EventKind, handler: ((change: RowChange<T>) => void) | undefined, enabled = true) {
  const { subscribe } = useWacrmEvents();
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => {
    if (!enabled) return;
    return subscribe(kind, (change) => ref.current?.(change as unknown as RowChange<T>));
  }, [kind, enabled, subscribe]);
}
