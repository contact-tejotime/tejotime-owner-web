"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { t, format } from "@/i18n";

/**
 * Run `fn` every `ms` while the tab is visible, and once more as soon as it becomes visible again.
 * A hidden tab makes no calls, so a panel left open in the background costs the backend nothing.
 */
export function useVisibleInterval(fn: () => void, ms: number, enabled = true) {
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer === null) timer = setInterval(() => fnRef.current(), ms);
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else {
        fnRef.current();
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ms, enabled]);
}

/** "just now", "5m ago", "3h ago", "2d ago"; a time in the future reads "in 5 min". */
export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return t.mailcrm.common.never;
  const diff = now - new Date(iso).getTime();
  const c = t.mailcrm.common;
  if (diff < 0) {
    const mins = Math.ceil(-diff / 60_000);
    return mins < 60 ? format(c.inMinutes, { n: mins }) : format(c.inHours, { n: Math.round(mins / 60) });
  }
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return c.justNow;
  if (mins < 60) return format(c.minutesAgo, { n: mins });
  if (mins < 60 * 24) return format(c.hoursAgo, { n: Math.floor(mins / 60) });
  return format(c.daysAgo, { n: Math.floor(mins / (60 * 24)) });
}

const noSubscribe = () => () => undefined;

/**
 * False while the server renders and the browser hydrates, true after. Text that depends on the
 * browser's time zone or clock waits for it: the server can't know the owner's zone, and HTML
 * that differs from the first browser render makes React throw it away.
 */
export function useInBrowser(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

/** A date and time in the browser's time zone, written like the rest of the panel: "4 Mar 2026, 1:18 pm". */
export function dateTime(iso: string | null | undefined): string {
  if (!iso) return t.mailcrm.common.never;
  return new Date(iso).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const LAST_TEST_TO = "mailcrm.lastTestTo";

/** The last address a test email went to, offered again next time. */
export function rememberedTestTo(): string {
  try {
    return localStorage.getItem(LAST_TEST_TO) ?? "";
  } catch {
    return "";
  }
}
export function rememberTestTo(to: string) {
  try {
    localStorage.setItem(LAST_TEST_TO, to);
  } catch {
    /* private mode: nothing to remember */
  }
}
