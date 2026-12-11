import NotificationsView from "@/components/mailcrm/NotificationsView";
import { NOTIFICATION_TABS, type NotificationsTab } from "@/components/mailcrm/notification-utils";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { Mailbox, NotificationConfig, NotificationList } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/** MailCRM → Notifications: everything that happened, newest first, and the e-mail preferences (?tab=). */
export default async function NotificationsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const sp = await searchParams;
  const tab: NotificationsTab = (NOTIFICATION_TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as NotificationsTab) : "all";
  const [list, config, events, mailboxes] = await Promise.all([
    getMailcrm<NotificationList>(`notifications?limit=50${tab === "unread" ? "&unreadOnly=true" : ""}`),
    getMailcrm<NotificationConfig>("notifications/config"),
    getMailcrm<{ events: string[] }>("settings/webhooks/events"),
    getMailcrm<Mailbox[]>("mailboxes"),
  ]);
  if (!list.ok) return <McUnavailable read={list} />;
  if (!config.ok) return <McUnavailable read={config} />;
  return (
    <NotificationsView
      initial={list.data}
      tab={tab}
      config={config.data}
      events={events.ok ? events.data.events : []}
      mailboxes={mailboxes.ok ? mailboxes.data : []}
    />
  );
}
