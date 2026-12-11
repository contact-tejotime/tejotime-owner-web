"use client";

import { useCallback, useEffect, useState } from "react";
import { t, format } from "@/i18n";
import { mcFetch } from "./mc-api";
import { useVisibleInterval } from "./hooks";

/**
 * The count on the sidebar's MailCRM item: Unibox conversations where a lead replied and nobody
 * has looked yet, plus unread notifications. Read every minute while the tab is visible, and at
 * once when the Unibox or the notification centre reports a change. Shows "99+" past 99.
 */
export default function McNavBadge() {
  const [replies, setReplies] = useState(0);
  const [notes, setNotes] = useState(0);
  // State is set only in the promises' callbacks: this runs from an effect.
  const read = useCallback(() => {
    void mcFetch<{ count: number }>("unibox/notifications")
      .then((r) => setReplies(r.count))
      .catch(() => undefined);
    void mcFetch<{ unread: number }>("notifications/unread-count")
      .then((r) => setNotes(r.unread))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    read();
  }, [read]);
  useVisibleInterval(read, 60_000);

  useEffect(() => {
    const listen = (name: string, set: (n: number) => void) => {
      const on = (e: Event) => {
        const n = Number((e as CustomEvent<number>).detail);
        if (Number.isFinite(n)) set(n);
      };
      window.addEventListener(name, on);
      return () => window.removeEventListener(name, on);
    };
    const offReplies = listen("mailcrm:unibox-unread", setReplies);
    const offNotes = listen("mailcrm:notifications-unread", setNotes);
    return () => {
      offReplies();
      offNotes();
    };
  }, []);

  const count = replies + notes;
  if (count <= 0) return null;
  return (
    <span className="nav-badge" title={format(t.mailcrm.navBadgeTitle, { replies, notifications: notes })}>
      {count > 99 ? "99+" : count}
    </span>
  );
}
