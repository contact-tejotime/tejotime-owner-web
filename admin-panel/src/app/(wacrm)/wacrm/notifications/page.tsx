"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@wacrm/hooks/use-auth";
import { wacrmFetch } from "@wacrm/data/client";
import { useWacrmEvent } from "@wacrm/realtime/provider";
import type { Notification } from "@wacrm/types";

/** A notification as WACRM's API returns it: the actor's and the store's names come joined. */
type NotificationRow = Notification & {
  actor_name?: string | null;
  contact?: { id: string; name?: string | null; phone?: string | null } | null;
};
import { Bell, CheckCheck, Loader2, Sparkles, UserPlus } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { Button } from "@wacrm/components/ui/button";
import { cn } from "@wacrm/lib/utils";
import { toast } from "sonner";
import { useLocale, useTranslations } from "next-intl";
import { getDateLocale } from "@wacrm/i18n/date-locale";
import { notificationText } from "@wacrm/lib/notifications/notification-text";

// Icon per notification type. store_interested (0062): the AI auto-reply found a store interested.
const TYPE_ICON: Record<Notification["type"], typeof Bell> = {
  conversation_assigned: UserPlus,
  store_interested: Sparkles,
};

export default function NotificationsPage() {
  const t = useTranslations("Notifications");
  const dateLocale = getDateLocale(useLocale());
  const router = useRouter();
  const { accountId } = useAuth();
  const [notifications, setNotifications] = useState<Notification[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [actorNames, setActorNames] = useState<Record<string, string>>({});
  const [contactNames, setContactNames] = useState<Record<string, string>>({});
  const [markingAll, setMarkingAll] = useState(false);

  const load = useCallback(async () => {
    if (!accountId) return;
    // This admin's newest 100, with the actor's and the store's names joined.
    const { data, error: fetchErr } = await wacrmFetch<{ notifications: NotificationRow[] }>(
      "/notifications",
    );
    if (fetchErr) {
      setError(fetchErr.message);
      return;
    }
    const rows = data?.notifications ?? [];
    // The database stores English notification copy. Keep the structured
    // references so the UI can translate it while preserving people's names.
    setActorNames(
      Object.fromEntries(
        rows.flatMap((row) => (row.actor_user_id ? [[row.actor_user_id, row.actor_name?.trim() || ""]] : [])),
      ),
    );
    setContactNames(
      Object.fromEntries(
        rows.flatMap((row) =>
          row.contact_id && row.contact
            ? [[row.contact_id, row.contact.name?.trim() || row.contact.phone || ""]]
            : [],
        ),
      ),
    );
    setError(null);
    setNotifications(rows);
  }, [accountId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  // Live updates (WACRM's poll) — new assignments appear without a
  // refresh, and a "mark all read" fired from another tab/device stays in
  // sync here. The poll only carries this admin's own notifications.
  useWacrmEvent<Notification>(
    "notification",
    (change) => {
      if (change.eventType === "INSERT") {
        const row = change.new;
        setNotifications((prev) => {
          if (!prev) return [row];
          if (prev.some((n) => n.id === row.id)) return prev;
          return [row, ...prev];
        });
        void load();
      } else if (change.eventType === "UPDATE") {
        const row = change.new;
        setNotifications((prev) =>
          prev?.map((n) => (n.id === row.id ? { ...n, ...row } : n)) ??
          prev,
        );
      } else if (change.eventType === "DELETE") {
        const oldRow = change.old as Partial<Notification>;
        setNotifications(
          (prev) => prev?.filter((n) => n.id !== oldRow.id) ?? prev,
        );
      }
    },
    !!accountId,
  );

  const markRead = useCallback(
    async (id: string) => {
      // Optimistic — the row is already visually "read" by the time the
      // request lands, so the UI doesn't wait on the round-trip.
      setNotifications(
        (prev) =>
          prev?.map((n) =>
            n.id === id && !n.read_at
              ? { ...n, read_at: new Date().toISOString() }
              : n,
          ) ?? prev,
      );
      const { error: updateErr } = await wacrmFetch("/notifications/read", {
        method: "POST",
        body: { ids: [id] },
      });
      if (updateErr) {
        toast.error(t("markReadFailed"));
        load();
      }
    },
    [load, t],
  );

  const handleClick = useCallback(
    (n: Notification) => {
      if (!n.read_at) markRead(n.id);
      if (n.conversation_id) {
        router.push(`/wacrm/inbox?c=${n.conversation_id}`);
      }
    },
    [markRead, router],
  );

  const unreadIds = notifications?.filter((n) => !n.read_at).map((n) => n.id) ?? [];

  const markAllRead = useCallback(async () => {
    if (unreadIds.length === 0 || !accountId) return;
    setMarkingAll(true);
    const now = new Date().toISOString();
    setNotifications(
      (prev) => prev?.map((n) => (n.read_at ? n : { ...n, read_at: now })) ?? prev,
    );
    // No ids: every unread notification of this admin.
    const { error: updateErr } = await wacrmFetch("/notifications/read", {
      method: "POST",
      body: {},
    });
    setMarkingAll(false);
    if (updateErr) {
      toast.error(t("markAllFailed"));
      load();
    }
  }, [unreadIds.length, accountId, load, t]);

  if (error) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-destructive">{error}</p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          {t("retry")}
        </Button>
      </div>
    );
  }

  if (notifications === null) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t("title")}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("description")}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={unreadIds.length === 0 || markingAll}
          onClick={markAllRead}
        >
          {markingAll ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <CheckCheck className="h-4 w-4" />
          )}
          {t("markAllRead")}
        </Button>
      </div>

      {notifications.length === 0 ? (
        <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/40">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
            <Bell className="h-6 w-6 text-primary" />
          </div>
          <p className="mt-3 text-sm font-medium text-foreground">
            {t("emptyTitle")}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("emptyDesc")}
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {notifications.map((n) => {
            const Icon = TYPE_ICON[n.type] ?? Bell;
            const isUnread = !n.read_at;
            const copy = notificationText(n, {
              actor: n.actor_user_id ? actorNames[n.actor_user_id] : undefined,
              contact: n.contact_id ? contactNames[n.contact_id] : undefined,
            }, t);
            return (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => handleClick(n)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-xl border p-4 text-left transition-colors",
                    isUnread
                      ? "border-primary/30 bg-primary/5 hover:border-primary/50"
                      : "border-border bg-card hover:border-border/70",
                  )}
                >
                  <div
                    className={cn(
                      "flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-lg",
                      isUnread ? "bg-primary/15" : "bg-muted",
                    )}
                    aria-hidden
                  >
                    <Icon
                      className={cn(
                        "h-5 w-5",
                        isUnread ? "text-primary" : "text-muted-foreground",
                      )}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "truncate text-sm font-semibold",
                          isUnread ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {copy.title}
                      </span>
                      {isUnread && (
                        <span
                          aria-label={t("unread")}
                          className="h-2 w-2 flex-shrink-0 rounded-full bg-primary"
                        />
                      )}
                    </div>
                    {copy.body && (
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {copy.body}
                      </p>
                    )}
                    <p className="mt-1 text-[11px] text-muted-foreground/70">
                      {formatDistanceToNow(new Date(n.created_at), {
                        locale: dateLocale,
                        addSuffix: true,
                      })}
                    </p>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
