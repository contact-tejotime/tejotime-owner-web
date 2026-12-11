import NotificationsView from "@/components/mailcrm/NotificationsView";
import { NOTIFICATION_TABS, type NotificationsTab } from "@/components/mailcrm/notification-utils";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { NotificationList } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/**
 * MailCRM → Notifications: everything that happened, newest first (?tab=unread for the unread ones).
 * The e-mail preferences are not shown (owner, 2026-12-11), so their settings are not read here.
 */
export default async function NotificationsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const sp = await searchParams;
  const tab: NotificationsTab = (NOTIFICATION_TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as NotificationsTab) : "all";
  const list = await getMailcrm<NotificationList>(`notifications?limit=50${tab === "unread" ? "&unreadOnly=true" : ""}`);
  if (!list.ok) return <McUnavailable read={list} />;
  return <NotificationsView initial={list.data} tab={tab} />;
}
