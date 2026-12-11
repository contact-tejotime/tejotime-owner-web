"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { t, format } from "@/i18n";
import { mcFetch } from "./mc-api";
import { useVisibleInterval } from "./hooks";
import { buildChecks, overallStatus, type CheckStatus } from "./health-checks";
import { useHealthMutes } from "./health-mutes";
import type { HealthPayload } from "./types";

/**
 * MailCRM's section tabs. Each section is its own route under /mailcrm, so a tab is a link and the
 * browser's back button moves between sections. Analytics is the module's home (/mailcrm). There is
 * no Mailboxes tab: the one mailbox is in Settings → Mailbox (owner, 2026-12-11).
 * Notifications shows the unread count; Health shows a dot in the colour of its worst check that
 * is not muted (Quickly's sidebar dot), read every five minutes while the tab is visible. The tabs
 * also register this browser's address as a known IP (see useKnownIpHeartbeat).
 */
const TABS: { href: string; exact?: boolean; label: () => string; extra?: "unread" | "health" }[] = [
  { href: "/mailcrm", exact: true, label: () => t.mailcrm.tabs.analytics },
  { href: "/mailcrm/campaigns", label: () => t.mailcrm.tabs.campaigns },
  { href: "/mailcrm/leads", label: () => t.mailcrm.tabs.leads },
  { href: "/mailcrm/inbox", label: () => t.mailcrm.tabs.unibox },
  { href: "/mailcrm/schedule", label: () => t.mailcrm.tabs.schedule },
  { href: "/mailcrm/notifications", label: () => t.mailcrm.tabs.notifications, extra: "unread" },
  { href: "/mailcrm/settings", label: () => t.mailcrm.tabs.settings },
  { href: "/mailcrm/health", label: () => t.mailcrm.tabs.health, extra: "health" },
];

export default function McTabs() {
  const pathname = usePathname();
  const unread = useUnreadNotifications();
  const health = useHealthStatus();
  useKnownIpHeartbeat();
  return (
    <nav className="tab-nav mc-tabs" aria-label={t.mailcrm.tabs.label}>
      {TABS.map((tab) => {
        const active = tab.exact ? pathname === tab.href : pathname === tab.href || pathname.startsWith(`${tab.href}/`);
        return (
          <Link key={tab.href} href={tab.href} className={`tab-link ${active ? "active" : ""}`} aria-current={active ? "page" : undefined}>
            {tab.label()}
            {tab.extra === "unread" && unread > 0 && (
              <span className="mc-tab-count" title={format(t.mailcrm.notifications.unreadTitle, { n: unread })}>
                {unread > 99 ? "99+" : unread}
              </span>
            )}
            {tab.extra === "health" && health && (
              <span className={`mc-health-dot is-${health} is-small`} role="img" aria-label={t.mailcrm.health.dotTitle[health]} title={t.mailcrm.health.dotTitle[health]} />
            )}
          </Link>
        );
      })}
    </nav>
  );
}

const HEARTBEAT_KEY = "mailcrm.ipHeartbeatAt";
const HEARTBEAT_GAP_MS = 15 * 60_000;

/** Registers the caller's address unless this tab did so in the last 15 minutes. */
function knownIpHeartbeat() {
  let last = 0;
  try {
    last = Number(sessionStorage.getItem(HEARTBEAT_KEY)) || 0;
  } catch {
    // Storage blocked: beat anyway; the backend upsert is cheap.
  }
  if (Date.now() - last < HEARTBEAT_GAP_MS) return;
  try {
    sessionStorage.setItem(HEARTBEAT_KEY, String(Date.now()));
  } catch {
    // As above.
  }
  void mcFetch("settings/known-ips/heartbeat", { method: "POST" }).catch(() => {
    try {
      sessionStorage.removeItem(HEARTBEAT_KEY);
    } catch {
      // As above.
    }
  });
}

/**
 * Quickly's heartbeat on app load: this browser's address becomes a known IP for 7 days, so the
 * owner's own opens and clicks are not counted. Sent when MailCRM opens, and again when the tab
 * comes back into view, at most every 15 minutes per tab, so a new network is picked up too.
 */
function useKnownIpHeartbeat() {
  useEffect(() => {
    knownIpHeartbeat();
  }, []);
  useVisibleInterval(knownIpHeartbeat, HEARTBEAT_GAP_MS);
}

/** Unread notifications: read every minute, and at once when the notification centre changes it. */
function useUnreadNotifications(): number {
  const [unread, setUnread] = useState(0);
  const read = useCallback(() => {
    void mcFetch<{ unread: number }>("notifications/unread-count")
      .then((r) => setUnread(r.unread))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    read();
  }, [read]);
  useVisibleInterval(read, 60_000);
  useEffect(() => {
    const on = (e: Event) => {
      const n = Number((e as CustomEvent<number>).detail);
      if (Number.isFinite(n)) setUnread(n);
    };
    window.addEventListener("mailcrm:notifications-unread", on);
    return () => window.removeEventListener("mailcrm:notifications-unread", on);
  }, []);
  return unread;
}

/** The worst Health check that is not muted, or null before the first answer. */
function useHealthStatus(): CheckStatus | null {
  const { muted } = useHealthMutes();
  const [data, setData] = useState<HealthPayload | null>(null);
  const read = useCallback(() => {
    void mcFetch<HealthPayload>("health")
      .then(setData)
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    read();
  }, [read]);
  useVisibleInterval(read, 5 * 60_000);
  const checks = useMemo(() => (data ? buildChecks(data) : null), [data]);
  return checks ? overallStatus(checks, muted) : null;
}
