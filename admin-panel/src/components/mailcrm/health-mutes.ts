"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";

/**
 * The Health checks the owner muted, kept in this browser (Quickly's localStorage mute list). The
 * Health page and the dot on its tab read the same list, and a change in one updates the other at
 * once (and other tabs through the storage event).
 */

const KEY = "mailcrm.health.muted.v1";
const listeners = new Set<() => void>();
/** The list when this browser keeps no storage (private mode): it lasts until the page reloads. */
let memory = "[]";

function read(): string {
  try {
    return window.localStorage.getItem(KEY) ?? memory;
  } catch {
    return memory;
  }
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

function write(ids: string[]) {
  memory = JSON.stringify(ids);
  try {
    window.localStorage.setItem(KEY, memory);
  } catch {
    // No storage: `memory` holds the list.
  }
  for (const fn of listeners) fn();
}

function parse(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function useHealthMutes(): { muted: ReadonlySet<string>; toggle: (id: string) => void; unmuteAll: () => void } {
  const raw = useSyncExternalStore(subscribe, read, () => "[]");
  const muted = useMemo(() => new Set(parse(raw)), [raw]);
  const toggle = useCallback((id: string) => {
    const now = parse(read());
    write(now.includes(id) ? now.filter((x) => x !== id) : [...now, id]);
  }, []);
  const unmuteAll = useCallback(() => write([]), []);
  return { muted, toggle, unmuteAll };
}
