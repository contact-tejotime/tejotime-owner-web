"use client";

import { useRouter, usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import { SkeletonText } from "@/components/ui/skeletons/Skeleton";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { useInBrowser, useVisibleInterval, timeAgo, dateTime } from "./hooks";
import {
  CATEGORY_ORDER,
  NOTIFICATION_TABS,
  type NotificationsTab,
  announceNotificationsUnread,
  eventIcon,
  eventLabel,
  lightMarkdown,
  notificationHref,
} from "./notification-utils";
import type { McNotification, NotificationCategory, NotificationList } from "./types";

const PAGE = 50;

interface Loaded {
  key: string;
  items: McNotification[];
  matching: number;
}

const listKey = (tab: NotificationsTab, search: string, category: NotificationCategory | null) => `${tab}|${search}|${category ?? ""}`;

/**
 * MailCRM → Notifications (Quickly's notification centre): every event as an in-app notification,
 * searchable and filtered by kind on the server. The Preferences tab (the e-mail copies) is not shown
 * (owner, 2026-12-11); its API is unchanged, and an old ?tab=preferences link opens All.
 */
export default function NotificationsView({ initial, tab: initialTab }: { initial: NotificationList; tab: NotificationsTab }) {
  const n = t.mailcrm.notifications;
  const router = useRouter();
  const pathname = usePathname();
  const toast = useMcToast();
  const inBrowser = useInBrowser();

  const [tab, setTab] = useState<NotificationsTab>(initialTab);
  const [counts, setCounts] = useState({ total: initial.total, unread: initial.unread });
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<NotificationCategory | null>(null);
  const key = listKey(tab, search, category);
  const [list, setList] = useState<Loaded | null>({ key: listKey(initialTab, "", null), items: initial.items, matching: initial.matching });
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);

  useEffect(() => {
    const h = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(h);
  }, [query]);

  // The first page for the current tab and filters. State changes only in the promise callbacks.
  const fetchFirst = useCallback(
    (forKey: string, unreadOnly: boolean, q: string, cat: NotificationCategory | null) =>
      mcFetch<NotificationList>("notifications", { query: { unreadOnly, limit: PAGE, offset: 0, q: q || undefined, category: cat ?? undefined } })
        .then((r) => {
          setList({ key: forKey, items: r.items, matching: r.matching });
          setCounts({ total: r.total, unread: r.unread });
          announceNotificationsUnread(r.unread);
        })
        .catch((e) => setError({ key: forKey, message: errorMessage(e) })),
    [],
  );

  const shownKey = useRef(list?.key ?? null);
  useEffect(() => {
    shownKey.current = list?.key ?? null;
  });
  useEffect(() => {
    if (shownKey.current === key) return;
    void fetchFirst(key, tab === "unread", search, category);
  }, [tab, search, category, key, fetchFirst]);

  // New notifications arrive while the page is open: refresh the first page every 30 s, unless the
  // owner has loaded more (a refresh would drop what they scrolled to).
  useVisibleInterval(() => {
    if (!list || list.key !== key || list.items.length > PAGE) return;
    void fetchFirst(key, tab === "unread", search, category);
  }, 30_000);

  function go(next: NotificationsTab) {
    setTab(next);
    setQuery("");
    setSearch("");
    setCategory(null);
    window.history.replaceState(null, "", next === "all" ? pathname : `${pathname}?tab=${next}`);
  }

  async function loadMore() {
    if (!list) return;
    const at = list.key;
    setLoadingMore(true);
    try {
      const r = await mcFetch<NotificationList>("notifications", {
        query: { unreadOnly: tab === "unread", limit: PAGE, offset: list.items.length, q: search || undefined, category: category ?? undefined },
      });
      setList((cur) => (cur && cur.key === at ? { ...cur, items: [...cur.items, ...r.items.filter((x) => !cur.items.some((y) => y.id === x.id))], matching: r.matching } : cur));
      setCounts({ total: r.total, unread: r.unread });
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setLoadingMore(false);
    }
  }

  function markLocally(id: string) {
    setList((cur) => cur && { ...cur, items: cur.items.map((x) => (x.id === id && !x.readAt ? { ...x, readAt: new Date().toISOString() } : x)) });
    const unread = Math.max(0, counts.unread - 1);
    setCounts({ ...counts, unread });
    announceNotificationsUnread(unread);
  }

  function open(x: McNotification) {
    if (!x.readAt) {
      markLocally(x.id);
      void mcFetch(`notifications/${x.id}/read`, { method: "PATCH" }).catch((e) => toast.err(errorMessage(e)));
    }
    const href = notificationHref(x);
    if (href) router.push(href);
  }

  async function remove(x: McNotification) {
    try {
      await mcFetch(`notifications/${x.id}`, { method: "DELETE" });
      setList((cur) => cur && { ...cur, items: cur.items.filter((y) => y.id !== x.id), matching: Math.max(0, cur.matching - 1) });
      const unread = x.readAt ? counts.unread : Math.max(0, counts.unread - 1);
      setCounts({ total: Math.max(0, counts.total - 1), unread });
      announceNotificationsUnread(unread);
    } catch (e) {
      toast.err(errorMessage(e));
    }
  }

  async function markAll() {
    setMarkingAll(true);
    try {
      await mcFetch("notifications/read-all", { method: "POST" });
      const now = new Date().toISOString();
      setList((cur) => cur && { ...cur, items: cur.items.map((x) => (x.readAt ? x : { ...x, readAt: now })) });
      setCounts((c) => ({ ...c, unread: 0 }));
      announceNotificationsUnread(0);
      toast.ok(n.allRead);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setMarkingAll(false);
    }
  }

  const filtered = !!search || !!category;
  const current = list?.key === key ? list : null;
  const tabLabel = (x: NotificationsTab) => (x === "all" ? format(n.tabs.all, { n: counts.total }) : format(n.tabs.unread, { n: counts.unread }));

  return (
    <div className="mc-notifications">
      <div className="mc-row-between mc-notif-head">
        <p className="hint">{n.intro}</p>
        {counts.unread > 0 && (
          <Button type="button" className="btn-ghost btn-small" loading={markingAll} onClick={() => void markAll()}>
            <Icon name="checkCheck" size={15} /> {n.markAll}
          </Button>
        )}
      </div>

      <nav className="tab-nav mc-subtabs" aria-label={n.tabsLabel}>
        {NOTIFICATION_TABS.map((x) => (
          <button key={x} type="button" className={`tab-link ${tab === x ? "active" : ""}`} aria-current={tab === x ? "page" : undefined} onClick={() => go(x)}>
            {tabLabel(x)}
          </button>
        ))}
      </nav>

      <div className="mc-filter-bar mc-notif-filters">
        <div className="search-box">
          <Icon name="search" size={14} />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={n.search} aria-label={n.search} />
        </div>
        <div className="chip-row" role="group" aria-label={n.categoryLabel}>
          <button type="button" className={`pill-choice ${category === null ? "selected" : ""}`} aria-pressed={category === null} onClick={() => setCategory(null)}>
            {n.categories.all}
          </button>
          {CATEGORY_ORDER.map((c) => (
            <button key={c} type="button" className={`pill-choice ${category === c ? "selected" : ""}`} aria-pressed={category === c} onClick={() => setCategory(c)}>
              {n.categories[c]}
            </button>
          ))}
        </div>
      </div>

      {error?.key === key && <div className="alert err">{error.message}</div>}

      {!current ? (
        error?.key === key ? null : <SkeletonText lines={6} />
      ) : current.items.length === 0 ? (
        <div className="mc-notif-empty">
          <Icon name={filtered ? "search" : "mailOpen"} size={36} />
          <strong>{filtered ? n.empty.noMatchTitle : n.empty.title}</strong>
          <span className="mc-muted">{filtered ? n.empty.noMatch : tab === "unread" ? n.empty.caughtUp : n.empty.none}</span>
        </div>
      ) : (
        <>
          <p className="mc-muted mc-notif-count">{format(n.showing, { shown: current.items.length, total: current.matching })}</p>
          <ul className="mc-notif-list">
            {current.items.map((x) => (
              <li key={x.id} className={`mc-notif ${x.readAt ? "" : "is-unread"}`}>
                <button type="button" className="mc-notif-main" onClick={() => open(x)}>
                  <span className="mc-notif-icon" aria-hidden="true">
                    <Icon name={eventIcon(x.event)} size={18} />
                  </span>
                  <span className="mc-notif-text">
                    <span className="mc-notif-title">{x.title}</span>
                    <span className="mc-notif-msg">{lightMarkdown(x.message)}</span>
                    <span className="mc-notif-meta">
                      {inBrowser && (
                        <time dateTime={x.createdAt} title={dateTime(x.createdAt)}>
                          {timeAgo(x.createdAt)}
                        </time>
                      )}
                      <span>{eventLabel(x.event)}</span>
                      {!x.readAt && <span className="badge badge-blue">{n.new}</span>}
                    </span>
                  </span>
                </button>
                <button type="button" className="mc-icon-btn mc-notif-delete" title={n.dismiss} aria-label={format(n.dismissOne, { title: x.title })} onClick={() => void remove(x)}>
                  <Icon name="trash" size={15} />
                </button>
              </li>
            ))}
          </ul>
          {current.items.length < current.matching && (
            <div className="mc-pager">
              <Button type="button" className="btn-ghost btn-small" loading={loadingMore} onClick={() => void loadMore()}>
                {t.mailcrm.common.loadMore}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
