import type { ReactNode } from "react";
import { t } from "@/i18n";
import type { McNotification, NotificationEventCount } from "./types";

/**
 * Notification helpers for the notification centre: the types it filters by, each event's label and
 * icon, where a notification leads, and the light markdown of a message.
 */

/**
 * The type pills, most-used first (owner, 2026-12-15: a campaign of 1,000 emails buried the replies
 * under the opens, so the page is split by what happened, each with its count). They replaced the
 * Email / Leads / System pills. "Email sent" is last: only notifications from before 2026-12-11 have it.
 */
export const EVENT_FILTER_ORDER = [
  "email.opened",
  "email.clicked",
  "lead.replied",
  "email.bounced",
  "lead.unsubscribed",
  "lead.interested",
  "lead.not_interested",
  "lead.out_of_office",
  "lead.auto_reply",
  "lead.wrong_person",
  "lead.status_changed",
  "lead.verification_changed",
  "token_expired",
  "inbox.send_failing",
  "daily_limit",
  "rate_limit",
  "feature.error",
  "email.sent",
];

/** The server's per-type counts in pill order; a type this list doesn't know goes last, so it still gets a pill. */
export function orderedEventCounts(byEvent: NotificationEventCount[]): NotificationEventCount[] {
  const rank = (e: string) => {
    const i = EVENT_FILTER_ORDER.indexOf(e);
    return i === -1 ? EVENT_FILTER_ORDER.length : i;
  };
  return [...byEvent].sort((a, b) => rank(a.event) - rank(b.event) || a.event.localeCompare(b.event));
}

/**
 * The page's tabs, kept in ?tab= (here, not in the client component, so the server page can read it).
 * Preferences, the e-mail copies, went on 2026-12-11 (owner): an old ?tab=preferences opens All.
 */
export const NOTIFICATION_TABS = ["all", "unread"] as const;
export type NotificationsTab = (typeof NOTIFICATION_TABS)[number];

const EVENT_ICONS: Record<string, string> = {
  "email.sent": "send",
  "email.opened": "eye",
  "email.clicked": "mousePointerClick",
  "email.bounced": "xCircle",
  "lead.replied": "reply",
  "lead.unsubscribed": "userX",
  "lead.status_changed": "user",
  "lead.interested": "sparkles",
  "lead.not_interested": "userX",
  "lead.out_of_office": "clock",
  "lead.wrong_person": "userX",
  "lead.auto_reply": "clock",
  "lead.verification_changed": "shieldCheck",
  daily_limit: "gauge",
  rate_limit: "gauge",
  token_expired: "key",
  "inbox.send_failing": "alertTriangle",
  "feature.error": "alertTriangle",
};

export function eventIcon(event: string): string {
  return EVENT_ICONS[event] ?? "mailOpen";
}

export function eventLabel(event: string): string {
  return (t.mailcrm.events as Record<string, string>)[event] ?? event;
}

/**
 * Where a notification leads (Quickly's order: the lead, the campaign, the mailbox, then by kind).
 * Fixes: Quickly sent a mailbox notification to a page that does not exist; here it opens that
 * mailbox in Settings → Mailbox. Null when there is nothing better than the list itself, as for a
 * feature error: the AI and email-verification settings it would open are off the panel since
 * 2026-12-11 (owner), and the notification itself says what failed.
 */
export function notificationHref(
  n: Pick<McNotification, "event" | "leadId" | "campaignId" | "mailboxId">,
): string | null {
  if (n.leadId) return `/mailcrm/leads/${n.leadId}`;
  if (n.campaignId) return `/mailcrm/campaigns/${n.campaignId}`;
  // The mailbox lives in Settings → Mailbox (it was the Mailboxes page until 2026-12-11).
  if (n.mailboxId) return `/mailcrm/settings?section=mailbox&mailbox=${n.mailboxId}`;
  if (n.event.startsWith("email.")) return "/mailcrm";
  if (["daily_limit", "rate_limit", "token_expired", "inbox.send_failing"].includes(n.event)) return "/mailcrm/settings?section=mailbox";
  return null;
}

/**
 * A message's **bold** and *italic*, as React elements; everything else stays plain text, so a
 * lead's name or a subject line can never become markup. (Quickly showed the asterisks.)
 */
export function lightMarkdown(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(m[1] !== undefined ? <strong key={m.index}>{m[1]}</strong> : <em key={m.index}>{m[2]}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Tell the sidebar badge the new unread count without waiting for its next poll. */
export function announceNotificationsUnread(unread: number) {
  window.dispatchEvent(new CustomEvent("mailcrm:notifications-unread", { detail: unread }));
}
