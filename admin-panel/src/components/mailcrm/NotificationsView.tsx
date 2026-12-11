"use client";

import { useRouter, usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import { SkeletonText } from "@/components/ui/skeletons/Skeleton";
import { mcFetch, errorMessage, McError } from "./mc-api";
import { useMcToast } from "./McToast";
import { useInBrowser, useVisibleInterval, timeAgo, dateTime } from "./hooks";
import {
  CATEGORY_ORDER,
  NOTIFICATION_GROUPS,
  NOTIFICATION_TABS,
  type NotificationsTab,
  announceNotificationsUnread,
  eventIcon,
  eventLabel,
  lightMarkdown,
  notificationHref,
} from "./notification-utils";
import type { Mailbox, McNotification, NotificationCategory, NotificationConfig, NotificationList } from "./types";

const PAGE = 50;

interface Loaded {
  key: string;
  items: McNotification[];
  matching: number;
}

const listKey = (tab: NotificationsTab, search: string, category: NotificationCategory | null) => `${tab}|${search}|${category ?? ""}`;

/**
 * MailCRM → Notifications (Quickly's notification centre): every event as an in-app notification,
 * searchable and filtered by kind on the server, and the preferences for the e-mail copies.
 */
export default function NotificationsView({
  initial,
  tab: initialTab,
  config,
  events,
  mailboxes,
}: {
  initial: NotificationList;
  tab: NotificationsTab;
  config: NotificationConfig;
  events: string[];
  mailboxes: Mailbox[];
}) {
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
  const [list, setList] = useState<Loaded | null>(
    initialTab === "preferences" ? null : { key: listKey(initialTab, "", null), items: initial.items, matching: initial.matching },
  );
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
    if (tab === "preferences" || shownKey.current === key) return;
    void fetchFirst(key, tab === "unread", search, category);
  }, [tab, search, category, key, fetchFirst]);

  // New notifications arrive while the page is open: refresh the first page every 30 s, unless the
  // owner has loaded more (a refresh would drop what they scrolled to).
  useVisibleInterval(() => {
    if (tab === "preferences" || !list || list.key !== key || list.items.length > PAGE) return;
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
  const tabLabel = (x: NotificationsTab) =>
    x === "all" ? format(n.tabs.all, { n: counts.total }) : x === "unread" ? format(n.tabs.unread, { n: counts.unread }) : n.tabs.preferences;

  return (
    <div className="mc-notifications">
      <div className="mc-row-between mc-notif-head">
        <p className="hint">{n.intro}</p>
        {tab !== "preferences" && counts.unread > 0 && (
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

      {tab === "preferences" ? (
        <Preferences initial={config} events={events} mailboxes={mailboxes} />
      ) : (
        <>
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
        </>
      )}
    </div>
  );
}

/** The e-mail copies: on or off, where to, how many an hour, from which mailbox, and for which events. */
function Preferences({ initial, events, mailboxes }: { initial: NotificationConfig; events: string[]; mailboxes: Mailbox[] }) {
  const p = t.mailcrm.notifications.prefs;
  const toast = useMcToast();
  const [saved, setSaved] = useState(initial);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [email, setEmail] = useState(initial.notificationEmail);
  const [rate, setRate] = useState(String(initial.rateLimitPerHour));
  const [sender, setSender] = useState(initial.senderMailboxId ?? "");
  const [mode, setMode] = useState<"all" | "some">(initial.events.length ? "some" : "all");
  const [picked, setPicked] = useState<string[]>(initial.events);
  const [saving, setSaving] = useState(false);
  // A form problem shows once Save has been tried, and goes as soon as it is fixed; `error` is the
  // server's answer to the last save.
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const senders = mailboxes.filter((m) => !m.detached);
  const known = new Set(Object.values(NOTIFICATION_GROUPS).flat());
  const groups = [
    ...CATEGORY_ORDER.map((c) => ({ id: c, label: p.groups[c], list: NOTIFICATION_GROUPS[c].filter((e) => events.includes(e)) })),
    { id: "other", label: p.groups.other, list: events.filter((e) => !known.has(e)) },
  ].filter((g) => g.list.length > 0);

  const rateNum = Math.trunc(Number(rate));
  const rateOk = Number.isFinite(rateNum) && rateNum >= 1 && rateNum <= 100;
  const chosenEvents = mode === "all" ? [] : picked;
  const dirty =
    enabled !== saved.enabled ||
    email.trim() !== saved.notificationEmail ||
    rateNum !== saved.rateLimitPerHour ||
    (sender || null) !== saved.senderMailboxId ||
    chosenEvents.length !== saved.events.length ||
    chosenEvents.some((e) => !saved.events.includes(e));
  const problem = enabled && !email.trim() ? p.needEmail : !rateOk ? p.badRate : mode === "some" && picked.length === 0 ? p.needEvent : null;

  const toggle = (e: string) => setPicked((cur) => (cur.includes(e) ? cur.filter((x) => x !== e) : [...cur, e]));
  const setGroup = (list: string[], on: boolean) => setPicked((cur) => (on ? [...new Set([...cur, ...list])] : cur.filter((x) => !list.includes(x))));

  async function save() {
    setError(null);
    if (problem) {
      setTried(true);
      return;
    }
    setSaving(true);
    try {
      const next = await mcFetch<NotificationConfig>("notifications/config", {
        method: "PUT",
        body: { enabled, notificationEmail: email.trim(), events: chosenEvents, rateLimitPerHour: rateNum, senderMailboxId: sender || null },
      });
      setSaved(next);
      setEnabled(next.enabled);
      setEmail(next.notificationEmail);
      setRate(String(next.rateLimitPerHour));
      setSender(next.senderMailboxId ?? "");
      setMode(next.events.length ? "some" : "all");
      setPicked(next.events);
      setTried(false);
      toast.ok(p.saved);
    } catch (e) {
      setError(e instanceof McError && e.details?.[0]?.message ? e.details[0].message : errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="mc-notif-prefs"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <section className="section">
        <h3 className="mc-section-title">{p.emailTitle}</h3>
        <p className="hint">{p.emailIntro}</p>
        <label className="mc-check">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          {p.enabled}
        </label>
        {enabled && (
          <div className="grid cols-3 mc-gap-top">
            <div className="field">
              <label htmlFor="mc-notif-email">{p.email}</label>
              <input id="mc-notif-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="owner@example.com" autoComplete="email" />
              <div className="hint">{p.emailHint}</div>
            </div>
            <div className="field">
              <label htmlFor="mc-notif-rate">{p.rate}</label>
              <input id="mc-notif-rate" type="number" min={1} max={100} step={1} value={rate} onChange={(e) => setRate(e.target.value)} />
              <div className="hint">{p.rateHint}</div>
            </div>
            <div className="field">
              <label htmlFor="mc-notif-sender">{p.sender}</label>
              <select id="mc-notif-sender" value={sender} onChange={(e) => setSender(e.target.value)}>
                <option value="">{p.senderAuto}</option>
                {senders.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName ? `${m.displayName} <${m.email}>` : m.email}
                  </option>
                ))}
              </select>
              <div className="hint">{p.senderHint}</div>
            </div>
          </div>
        )}
      </section>

      <section className="section">
        <h3 className="mc-section-title">{p.eventsTitle}</h3>
        <p className="hint">{p.eventsIntro}</p>
        <div className="chip-row" role="radiogroup" aria-label={p.eventsTitle}>
          <label className="mc-check">
            <input type="radio" name="mc-notif-mode" checked={mode === "all"} onChange={() => setMode("all")} />
            {p.allEvents}
          </label>
          <label className="mc-check">
            <input type="radio" name="mc-notif-mode" checked={mode === "some"} onChange={() => setMode("some")} />
            {p.someEvents}
          </label>
        </div>
        {mode === "some" && (
          <div className="mc-event-groups">
            {groups.map((g) => {
              const chosen = g.list.filter((e) => picked.includes(e)).length;
              return (
                <fieldset key={g.id} className="mc-event-group">
                  <legend>
                    <label className="mc-check">
                      <input
                        type="checkbox"
                        checked={chosen === g.list.length}
                        ref={(el) => {
                          if (el) el.indeterminate = chosen > 0 && chosen < g.list.length;
                        }}
                        onChange={(e) => setGroup(g.list, e.target.checked)}
                      />
                      <strong>{g.label}</strong>
                      <span className="mc-muted">{format(p.chosen, { n: chosen, of: g.list.length })}</span>
                    </label>
                  </legend>
                  <div className="mc-event-grid">
                    {g.list.map((e) => (
                      <label key={e} className="mc-check">
                        <input type="checkbox" checked={picked.includes(e)} onChange={() => toggle(e)} />
                        <span>{eventLabel(e)}</span>
                        <code className="mc-muted">{e}</code>
                      </label>
                    ))}
                  </div>
                </fieldset>
              );
            })}
            {picked.length === 0 && <p className="mc-warn-text">{p.needEvent}</p>}
          </div>
        )}
      </section>

      {((tried && problem) || error) && (
        <div className="alert err" role="alert">
          {(tried && problem) || error}
        </div>
      )}
      <div className="actions">
        <Button type="submit" className="btn-primary btn-small" loading={saving} disabled={!dirty}>
          {p.save}
        </Button>
        {dirty && <span className="mc-muted">{p.unsaved}</span>}
      </div>
    </form>
  );
}
