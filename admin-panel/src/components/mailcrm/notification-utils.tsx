import type { ReactNode } from "react";
import { t } from "@/i18n";
import type { McNotification, NotificationCategory } from "./types";

/**
 * Notification helpers shared by the notification centre and its preferences: the event groups,
 * each event's label and icon, where a notification leads, and the light markdown of a message.
 */

/** The backend's groups (notifications.service.ts), in the order the preferences list them. */
export const NOTIFICATION_GROUPS: Record<NotificationCategory, readonly string[]> = {
  email: ["email.sent", "email.opened", "email.clicked", "email.bounced"],
  lead: [
    "lead.replied",
    "lead.unsubscribed",
    "lead.status_changed",
    "lead.interested",
    "lead.not_interested",
    "lead.out_of_office",
    "lead.wrong_person",
    "lead.auto_reply",
    "lead.verification_changed",
  ],
  system: ["daily_limit", "rate_limit", "token_expired", "inbox.send_failing", "feature.error"],
};

export const CATEGORY_ORDER: NotificationCategory[] = ["email", "lead", "system"];

/** The page's tabs, kept in ?tab= (here, not in the client component, so the server page can read it). */
export const NOTIFICATION_TABS = ["all", "unread", "preferences"] as const;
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
 * mailbox on the Mailboxes page. A feature error opens that feature's settings section (the title
 * names it: "Feature error — Email Verification"), not the top of Settings. Null when there is
 * nothing better than the list itself.
 */
export function notificationHref(
  n: Pick<McNotification, "event" | "leadId" | "campaignId" | "mailboxId"> & { title?: string },
): string | null {
  if (n.leadId) return `/mailcrm/leads/${n.leadId}`;
  if (n.campaignId) return `/mailcrm/campaigns/${n.campaignId}`;
  if (n.mailboxId) return `/mailcrm/mailboxes?mailbox=${n.mailboxId}`;
  if (n.event.startsWith("email.")) return "/mailcrm";
  if (["daily_limit", "rate_limit", "token_expired", "inbox.send_failing"].includes(n.event)) return "/mailcrm/mailboxes";
  if (n.event === "feature.error") return `/mailcrm/settings?section=${/email verification/i.test(n.title ?? "") ? "verification" : "ai"}`;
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
