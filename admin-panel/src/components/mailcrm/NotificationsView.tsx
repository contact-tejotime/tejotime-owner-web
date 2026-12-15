"use client";

import { useRouter, usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { t, format, plural } from "@/i18n";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import { SkeletonText } from "@/components/ui/skeletons/Skeleton";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import McConfirm from "./McConfirm";
import FilterPill from "./FilterPill";
import { useInBrowser, useVisibleInterval, timeAgo, dateTime } from "./hooks";
import {
  NOTIFICATION_TABS,
  type NotificationsTab,
  announceNotificationsUnread,
  eventIcon,
  eventLabel,
  lightMarkdown,
  notificationHref,
  orderedEventCounts,
} from "./notification-utils";
import type { McNotification, NotificationEventCount, NotificationList } from "./types";

const PAGE = 50;

interface Loaded {
  key: string;
  items: McNotification[];
  matching: number;
}

const listKey = (tab: NotificationsTab, search: string, event: string | null) => `${tab}|${search}|${event ?? ""}`;
const num = (n: number) => n.toLocaleString("en-IN");

/**
 * MailCRM → Notifications (Quickly's notification centre): every event as an in-app notification,
 * searchable and split by type on the server. The Preferences tab (the e-mail copies) is not shown
 * (owner, 2026-12-11); its API is unchanged, and an old ?tab=preferences link opens All.
 *
 * Split by type (owner, 2026-12-15): a campaign of 1,000 emails made hundreds of "Email opened"
 * notifications, and the replies were lost among them. One pill per type, each with its count, replaced
 * the Email / Leads / System pills, and a picked type can be marked read or deleted in one go. Both
 * act on exactly what the list shows (the type, the search, and for a delete the Unread tab).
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
  const [event, setEvent] = useState<string | null>(null);
  const key = listKey(tab, search, event);
  const [list, setList] = useState<Loaded | null>({ key: listKey(initialTab, "", null), items: initial.items, matching: initial.matching });
  // The pills' counts follow the tab and the search, not the picked type, so they are kept apart from
  // the list: switching type keeps them on screen instead of blanking them until the page arrives.
  const [byEvent, setByEvent] = useState<NotificationEventCount[]>(initial.byEvent ?? []);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [markingThese, setMarkingThese] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // The key the page is on now, for answers that arrive after the owner moved on.
  const wantKey = useRef(key);
  useEffect(() => {
    wantKey.current = key;
  });

  useEffect(() => {
    const h = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(h);
  }, [query]);

  // The first page for the current tab and filters. State changes only in the promise callbacks.
  const fetchFirst = useCallback(
    (forKey: string, unreadOnly: boolean, q: string, ev: string | null) =>
      mcFetch<NotificationList>("notifications", { query: { unreadOnly, limit: PAGE, offset: 0, q: q || undefined, event: ev ?? undefined } })
        .then((r) => {
          setList({ key: forKey, items: r.items, matching: r.matching });
          if (forKey === wantKey.current) setByEvent(r.byEvent ?? []);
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
    void fetchFirst(key, tab === "unread", search, event);
  }, [tab, search, event, key, fetchFirst]);

  // New notifications arrive while the page is open: refresh the first page every 30 s, unless the
  // owner has loaded more (a refresh would drop what they scrolled to).
  useVisibleInterval(() => {
    if (!list || list.key !== key || list.items.length > PAGE) return;
    void fetchFirst(key, tab === "unread", search, event);
  }, 30_000);

  function go(next: NotificationsTab) {
    setTab(next);
    setQuery("");
    setSearch("");
    setEvent(null);
    window.history.replaceState(null, "", next === "all" ? pathname : `${pathname}?tab=${next}`);
  }

  async function loadMore() {
    if (!list) return;
    const at = list.key;
    setLoadingMore(true);
    try {
      const r = await mcFetch<NotificationList>("notifications", {
        query: { unreadOnly: tab === "unread", limit: PAGE, offset: list.items.length, q: search || undefined, event: event ?? undefined },
      });
      setList((cur) => (cur && cur.key === at ? { ...cur, items: [...cur.items, ...r.items.filter((x) => !cur.items.some((y) => y.id === x.id))], matching: r.matching } : cur));
      if (at === wantKey.current) setByEvent(r.byEvent ?? []);
      setCounts({ total: r.total, unread: r.unread });
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setLoadingMore(false);
    }
  }

  /** One type's pill after a single notification is read or deleted, until the next fetch. */
  function bump(ev: string, d: { count: number; unread: number }) {
    setByEvent((cur) => cur.map((x) => (x.event === ev ? { ...x, count: Math.max(0, x.count + d.count), unread: Math.max(0, x.unread + d.unread) } : x)));
  }

  function markLocally(x: McNotification) {
    setList((cur) => cur && { ...cur, items: cur.items.map((y) => (y.id === x.id && !y.readAt ? { ...y, readAt: new Date().toISOString() } : y)) });
    // On the Unread tab a read notification no longer counts there.
    bump(x.event, { count: tab === "unread" ? -1 : 0, unread: -1 });
    const unread = Math.max(0, counts.unread - 1);
    setCounts({ ...counts, unread });
    announceNotificationsUnread(unread);
  }

  function open(x: McNotification) {
    if (!x.readAt) {
      markLocally(x);
      void mcFetch(`notifications/${x.id}/read`, { method: "PATCH" }).catch((e) => toast.err(errorMessage(e)));
    }
    const href = notificationHref(x);
    if (href) router.push(href);
  }

  async function remove(x: McNotification) {
    try {
      await mcFetch(`notifications/${x.id}`, { method: "DELETE" });
      setList((cur) => cur && { ...cur, items: cur.items.filter((y) => y.id !== x.id), matching: Math.max(0, cur.matching - 1) });
      bump(x.event, { count: -1, unread: x.readAt ? 0 : -1 });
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
      setByEvent((cur) => cur.map((x) => ({ ...x, unread: 0 })));
      setCounts((c) => ({ ...c, unread: 0 }));
      announceNotificationsUnread(0);
      toast.ok(n.allRead);
      // On the Unread tab nothing is left to show: read the (now empty) page again.
      if (tab === "unread") void fetchFirst(key, true, search, event);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setMarkingAll(false);
    }
  }

  /** "Mark these as read": every unread one of the picked type, within the search. */
  async function markThese() {
    if (!event) return;
    setMarkingThese(true);
    try {
      const r = await mcFetch<{ updated: number }>("notifications/read-all", { method: "POST", body: { event, q: search || undefined } });
      toast.ok(plural(r.updated, n.markedOne, n.markedMany, { count: num(r.updated) }));
      await fetchFirst(key, tab === "unread", search, event);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setMarkingThese(false);
    }
  }

  /** "Delete these": every one the list matches (type, search, and the Unread tab), then back to All. */
  async function deleteThese() {
    if (!event) return;
    setDeleting(true);
    try {
      const r = await mcFetch<{ deleted: number }>("notifications/bulk-delete", {
        method: "POST",
        body: { event, q: search || undefined, unreadOnly: tab === "unread" },
      });
      toast.ok(plural(r.deleted, n.deletedOne, n.deletedMany, { count: num(r.deleted) }));
      setAskDelete(false);
      // The type is gone from the list: back to All, which the effect above fetches for the new key
      // (with fresh counts and the sidebar badge).
      setEvent(null);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setDeleting(false);
    }
  }

  const filtered = !!search || !!event;
  const current = list?.key === key ? list : null;
  const tabLabel = (x: NotificationsTab) => (x === "all" ? format(n.tabs.all, { n: counts.total }) : format(n.tabs.unread, { n: counts.unread }));
  const pills = orderedEventCounts(byEvent);
  const pillTotal = byEvent.reduce((s, x) => s + x.count, 0);
  const picked = event ? byEvent.find((x) => x.event === event) : undefined;

  return (
    <div className="mc-notifications">
      <div className="mc-row-between mc-notif-head">
        <p className="hint">{n.intro}</p>
        <div className="row-actions mc-row-actions">
          {event ? (
            <>
              {(picked?.unread ?? 0) > 0 && (
                <Button type="button" className="btn-ghost btn-small" loading={markingThese} onClick={() => void markThese()}>
                  <Icon name="checkCheck" size={15} /> {n.markThese}
                </Button>
              )}
              {!!current?.matching && (
                <button type="button" className="btn-danger btn-small" onClick={() => setAskDelete(true)}>
                  <Icon name="trash" size={15} /> {n.deleteThese}
                </button>
              )}
            </>
          ) : (
            counts.unread > 0 && (
              <Button type="button" className="btn-ghost btn-small" loading={markingAll} onClick={() => void markAll()}>
                <Icon name="checkCheck" size={15} /> {n.markAll}
              </Button>
            )
          )}
        </div>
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
        <div className="chip-row" role="group" aria-label={n.typeLabel}>
          <FilterPill on={event === null} onClick={() => setEvent(null)} label={n.allTypes} n={pillTotal} />
          {pills.map((x) => (
            <FilterPill key={x.event} on={event === x.event} onClick={() => setEvent(x.event)} label={eventLabel(x.event)} n={x.count} hideZero />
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

      {askDelete && event && current && (
        <McConfirm
          title={n.deleteTitle}
          body={plural(current.matching, n.deleteBodyOne, n.deleteBodyMany, { count: num(current.matching), type: eventLabel(event) })}
          confirmLabel={n.deleteConfirm}
          danger
          busy={deleting}
          onConfirm={() => void deleteThese()}
          onCancel={() => setAskDelete(false)}
        />
      )}
    </div>
  );
}
