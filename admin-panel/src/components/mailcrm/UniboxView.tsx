"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, mcUrl, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { dateTime, timeAgo, useInBrowser, useVisibleInterval } from "./hooks";
import EmailFrame from "./EmailFrame";
import { LEAD_INTERESTS, UNIBOX_STATUS_FILTERS } from "./types";
import { enrollmentBadge, interestBadge } from "./campaign-utils";
import type { UniboxItem, UniboxList, UniboxStatusFilter, UniboxSyncStatus, UniboxThread } from "./types";
import { formatBytes, htmlReply, quotedFrom, replySubject, replyTarget, type QuotedEmail } from "./unibox-utils";

const PAGE_SIZE = 25;
/** The backend's largest page: a refresh re-reads at most this many of the conversations shown. */
const MAX_PAGE_SIZE = 200;
const OLDER_WINDOW_DAYS = 7;

/** Tell the sidebar badge the unread lead-reply count changed (McNavBadge listens). */
export function announceUnread(count: number) {
  window.dispatchEvent(new CustomEvent("mailcrm:unibox-unread", { detail: count }));
}

interface Compose {
  to: string;
  subject: string;
  body: string;
  includeQuote: boolean;
  quoted: QuotedEmail | null;
}

/**
 * The Inbox, Quickly's Unibox (docs/mailcrm.md §5B): every mailbox's conversations in one list, the thread on
 * the right, and replying from the mailbox the conversation is in. Updates arrive over Server-Sent
 * Events; the list is also re-read every minute while the tab is visible, in case the stream
 * dropped. `?thread=<id>` opens a conversation (the lead page links here).
 */
export default function UniboxView({
  initialList,
  initialStatus,
  initialThreadId,
}: {
  initialList: UniboxList;
  initialStatus: UniboxSyncStatus;
  initialThreadId: string | null;
}) {
  const u = t.mailcrm.unibox;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const [leadsOnly, setLeadsOnly] = useState(true);
  // "Needs reply" (0063, TSB-24): lead replies nobody has answered, read or not.
  const [needsReply, setNeedsReply] = useState(false);
  const [needsReplyCount, setNeedsReplyCount] = useState(initialList.needsReplyCount ?? 0);
  const [settingNeedsReply, setSettingNeedsReply] = useState(false);
  const [statusFilter, setStatusFilter] = useState<UniboxStatusFilter | "">("");
  const [items, setItems] = useState<UniboxItem[]>(initialList.items);
  const [total, setTotal] = useState(initialList.total);
  const [appending, setAppending] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [status, setStatus] = useState(initialStatus);
  const [selectedId, setSelectedId] = useState<string | null>(initialThreadId);
  const [thread, setThread] = useState<UniboxThread | null>(null);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [compose, setCompose] = useState<Compose | null>(null);
  const [sending, setSending] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  // ---- The list ----

  // Loading = the list shown is not yet the one for the current filters.
  const listKey = JSON.stringify([leadsOnly, needsReply, statusFilter]);
  const [loadedKey, setLoadedKey] = useState(listKey);
  const listLoading = loadedKey !== listKey;
  // An answer for filters that have since changed is dropped.
  const currentKey = useRef(listKey);
  useEffect(() => {
    currentKey.current = listKey;
  });

  /**
   * `reset`: the first page. `more`: the page after the `shown` conversations (infinite scroll).
   * `refresh`: the conversations already shown, read again (live updates), keeping the scroll.
   * State is set only in the promise's callbacks: this also runs from effects.
   */
  const loadList = useCallback(
    (mode: "reset" | "more" | "refresh", shown = 0) => {
      const key = JSON.stringify([leadsOnly, needsReply, statusFilter]);
      const page = mode === "more" ? Math.floor(shown / PAGE_SIZE) + 1 : 1;
      const pageSize = mode === "refresh" ? Math.min(MAX_PAGE_SIZE, Math.max(PAGE_SIZE, shown)) : PAGE_SIZE;
      return mcFetch<UniboxList>("unibox", {
        query: { page, pageSize, leadsOnly, needsReply: needsReply || undefined, leadStatus: statusFilter || undefined },
      })
        .then((r) => {
          setNeedsReplyCount(r.needsReplyCount ?? 0);
          if (key !== currentKey.current) return;
          setItems((prev) => {
            if (mode === "reset") return r.items;
            if (mode === "more") return [...prev, ...r.items.filter((x) => !prev.some((p) => p.threadId === x.threadId))];
            const fresh = new Set(r.items.map((x) => x.threadId));
            // On "Needs reply" an answered conversation leaves the list at once.
            const kept = prev.slice(r.items.length).filter((x) => !fresh.has(x.threadId));
            return [...r.items, ...(needsReply ? kept.filter((x) => x.needsReply) : kept)];
          });
          setTotal(r.total);
          setListError(null);
        })
        .catch((e) => {
          if (key === currentKey.current && mode !== "refresh") setListError(errorMessage(e));
        })
        .finally(() => {
          if (key === currentKey.current) setLoadedKey(key);
          setAppending(false);
        });
    },
    [leadsOnly, needsReply, statusFilter],
  );

  useEffect(() => {
    if (listKey !== loadedKey) void loadList("reset");
  }, [listKey, loadedKey, loadList]);

  const hasMore = items.length < total;
  function more() {
    if (appending || listLoading || !hasMore) return;
    setAppending(true);
    void loadList("more", items.length);
  }

  const loadStatus = useCallback(
    () =>
      mcFetch<UniboxSyncStatus>("unibox/status")
        .then(setStatus)
        .catch(() => undefined),
    [],
  );

  // ---- The open conversation ----

  // An answer for a conversation that is no longer open is dropped.
  const selectedRef = useRef(selectedId);
  useEffect(() => {
    selectedRef.current = selectedId;
  });

  const loadThread = useCallback((id: string, silent = false) => {
    return mcFetch<UniboxThread>(`unibox/threads/${id}`)
      .then((th) => {
        if (selectedRef.current !== id) return;
        setThread(th);
        setThreadError(null);
        if (th.unreadLeadReply) {
          // Read as soon as it is open; the list and the sidebar badge follow at once.
          setItems((prev) => prev.map((x) => (x.threadId === id ? { ...x, unreadLeadReply: false } : x)));
          void mcFetch(`unibox/threads/${id}/mark-read`, { method: "POST" })
            .then(() => mcFetch<{ count: number }>("unibox/notifications"))
            .then((n) => announceUnread(n.count))
            .catch(() => undefined);
        }
      })
      .catch((e) => {
        if (silent || selectedRef.current !== id) return;
        setThread(null);
        setThreadError(errorMessage(e));
      });
  }, []);

  useEffect(() => {
    if (selectedId) void loadThread(selectedId);
  }, [selectedId, loadThread]);

  function open(id: string) {
    if (id === selectedId) return;
    setCompose(null);
    setThread(null);
    setThreadError(null);
    setSelectedId(id);
    window.history.replaceState(null, "", `/mailcrm/inbox?thread=${encodeURIComponent(id)}`);
  }

  // ---- Live updates ----

  // The stream is opened once; its handlers call the newest loaders through this ref.
  const live = useRef({ loadList, loadThread, loadStatus, selectedId, shown: items.length });
  useEffect(() => {
    live.current = { loadList, loadThread, loadStatus, selectedId, shown: items.length };
  });

  useEffect(() => {
    const es = new EventSource(mcUrl("unibox/events"));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const touched = new Set<string>();
    // Bursts (a sync storing 50 messages) are folded into one refresh a second later.
    const refresh = (e: MessageEvent) => {
      try {
        const id = JSON.parse(e.data)?.threadId;
        if (typeof id === "string") touched.add(id);
      } catch {
        /* no thread named: refresh the list only */
      }
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const cur = live.current;
        void cur.loadList("refresh", cur.shown);
        if (cur.selectedId && touched.has(cur.selectedId)) void cur.loadThread(cur.selectedId, true);
        touched.clear();
      }, 1000);
    };
    const onCount = (e: MessageEvent) => {
      try {
        announceUnread(Number(JSON.parse(e.data)?.count ?? 0));
      } catch {
        /* ignore a malformed event */
      }
    };
    const onSync = () => void live.current.loadStatus();
    es.addEventListener("unibox.thread.updated", refresh);
    es.addEventListener("unibox.notification", refresh);
    es.addEventListener("unibox.notification.count", onCount);
    es.addEventListener("unibox.sync", onSync);
    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // In case the stream dropped: the list once a minute, while the tab is visible.
  useVisibleInterval(() => void loadList("refresh", items.length), 60_000);
  // The first read of a mailbox: watch it fill in.
  useVisibleInterval(
    () => {
      void loadStatus();
      void loadList("refresh", items.length);
    },
    2000,
    status.initialListSyncInProgress,
  );

  // An empty Unibox reads the mailboxes once by itself (Quickly did the same).
  const autoSync = initialList.total === 0 && initialStatus.imapConfigured && !initialStatus.initialListSyncInProgress;
  useEffect(() => {
    if (!autoSync) return;
    void mcFetch("unibox/sync", { method: "POST", body: {} })
      .then(() => loadStatus())
      .catch(() => undefined);
  }, [autoSync, loadStatus]);

  async function syncNow() {
    setSyncing(true);
    try {
      await mcFetch("unibox/sync", { method: "POST", body: {} });
      toast.info(u.syncStarted);
      await loadStatus();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSyncing(false);
    }
  }

  /** Read 7 more days back: of the open conversation's mailbox, or of every mailbox. */
  async function showOlder() {
    setLoadingOlder(true);
    try {
      await mcFetch("unibox/load-more", { method: "POST", body: { mailboxId: thread?.mailboxId, windowDays: OLDER_WINDOW_DAYS } });
      toast.info(format(u.olderStarted, { days: OLDER_WINDOW_DAYS, scope: thread ? thread.mailboxEmail : u.scopeAll }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setLoadingOlder(false);
    }
  }

  // ---- Replying ----

  function startReply() {
    if (!thread) return;
    const quoted = quotedFrom(thread.messages);
    setCompose({
      to: replyTarget(thread.messages, thread.mailboxEmail),
      subject: replySubject(thread.subject === "(no subject)" ? "" : thread.subject),
      body: "",
      includeQuote: !!quoted,
      quoted,
    });
  }

  async function send() {
    if (!thread || !compose || sending) return;
    if (!compose.to.trim()) {
      toast.err(u.needTo);
      return;
    }
    if (!compose.body.trim()) {
      toast.err(u.needBody);
      return;
    }
    const quoted = compose.includeQuote ? compose.quoted : null;
    setSending(true);
    try {
      await mcFetch("unibox/send", {
        method: "POST",
        body: {
          mailboxId: thread.mailboxId,
          threadId: thread.threadId,
          toEmail: compose.to.trim(),
          subject: compose.subject,
          body: quoted ? htmlReply(compose.body, quoted) : compose.body,
          isHtml: !!quoted,
        },
      });
      toast.ok(u.sent);
      setCompose(null);
      await Promise.all([loadThread(thread.threadId, true), loadList("refresh", items.length)]);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSending(false);
    }
  }

  /** "No reply needed" (false), and its undo (true): docs/mailcrm.md §5B.3. */
  async function markNeedsReply(value: boolean) {
    if (!thread || settingNeedsReply) return;
    const id = thread.threadId;
    setSettingNeedsReply(true);
    try {
      const r = await mcFetch<{ needsReply: boolean; needsReplyCount: number }>(`unibox/threads/${id}/needs-reply`, {
        method: "POST",
        body: { needsReply: value },
      });
      setNeedsReplyCount(r.needsReplyCount);
      setThread((th) => (th && th.threadId === id ? { ...th, needsReply: r.needsReply } : th));
      setItems((prev) =>
        needsReply && !r.needsReply
          ? prev.filter((x) => x.threadId !== id)
          : prev.map((x) => (x.threadId === id ? { ...x, needsReply: r.needsReply } : x)),
      );
      if (needsReply && !r.needsReply) setTotal((n) => Math.max(0, n - 1));
      toast.ok(r.needsReply ? u.needsReplyAgainDone : u.noReplyNeededDone);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSettingNeedsReply(false);
    }
  }

  const failing = status.mailboxes.filter((m) => m.lastError);

  return (
    <div className="mc-unibox">
      <section className="section mc-ub-list" aria-label={u.conversations}>
        <div className="mc-ub-list-head">
          <div className="mc-ub-title">
            <h2>{u.conversations}</h2>
            <span className="mc-muted">{plural(total, u.countOne, u.count)}</span>
          </div>
          <div className="mc-ub-controls">
            <div className="chip-row" role="group" aria-label={u.show}>
              <button
                type="button"
                className={`pill-choice ${leadsOnly && !needsReply ? "selected" : ""}`}
                aria-pressed={leadsOnly && !needsReply}
                onClick={() => {
                  setLeadsOnly(true);
                  setNeedsReply(false);
                }}
              >
                {u.leads}
              </button>
              <button
                type="button"
                className={`pill-choice ${!leadsOnly && !needsReply ? "selected" : ""}`}
                aria-pressed={!leadsOnly && !needsReply}
                onClick={() => {
                  setLeadsOnly(false);
                  setNeedsReply(false);
                }}
              >
                {u.all}
              </button>
              <button
                type="button"
                className={`pill-choice ${needsReply ? "selected" : ""}`}
                aria-pressed={needsReply}
                title={u.needsReplyHint}
                onClick={() => {
                  setLeadsOnly(true);
                  setNeedsReply(true);
                }}
              >
                {format(u.needsReplyPill, { count: needsReplyCount })}
              </button>
            </div>
            <select
              className="mc-select-sm"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as UniboxStatusFilter | "")}
              aria-label={u.statusFilter}
            >
              <option value="">{u.allStatuses}</option>
              {UNIBOX_STATUS_FILTERS.map((s) => (
                <option key={s} value={s}>
                  {statusLabel(s)}
                </option>
              ))}
            </select>
          </div>
          <div className="mc-ub-actions">
            <Button type="button" className="btn-ghost btn-small" loading={syncing} disabled={!status.imapConfigured} onClick={() => void syncNow()} title={u.syncHint}>
              <Icon name="rotateCcw" size={14} /> {u.syncNow}
            </Button>
            <Button
              type="button"
              className="btn-ghost btn-small"
              loading={loadingOlder}
              disabled={!status.imapConfigured}
              onClick={() => void showOlder()}
              title={format(u.olderHint, { days: OLDER_WINDOW_DAYS })}
            >
              {u.showOlder}
            </Button>
          </div>
        </div>

        {!status.imapConfigured && <div className="alert info mc-ub-note">{u.imapOff}</div>}
        {status.initialListSyncInProgress && <div className="alert info mc-ub-note">{u.initialSync}</div>}
        {failing.map((m) => (
          <div key={m.mailboxId} className="alert warn mc-ub-note">
            {format(u.syncError, { email: m.email, error: m.lastError ?? "" })}
          </div>
        ))}
        {listError && <div className="alert err mc-ub-note">{listError}</div>}

        <ul
          className={`mc-ub-items ${listLoading ? "mc-stale" : ""}`}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - 60) more();
          }}
        >
          {items.length === 0 && !listLoading && (
            <li className="mc-ub-empty">{needsReply ? u.emptyNeedsReply : leadsOnly ? u.emptyLeads : u.empty}</li>
          )}
          {items.map((x) => {
            const chip = x.leadInterest ?? x.leadStatus;
            return (
              <li key={x.threadId}>
                <button
                  type="button"
                  className={`mc-ub-item ${x.threadId === selectedId ? "active" : ""} ${x.unreadLeadReply ? "unread" : ""}`}
                  aria-current={x.threadId === selectedId ? "true" : undefined}
                  onClick={() => open(x.threadId)}
                >
                  <span className="mc-ub-item-top">
                    <span className="mc-ub-mailbox">{x.mailboxEmail}</span>
                    {chip && <span className={`badge ${chipBadge(chip)}`}>{statusLabel(chip)}</span>}
                    {x.needsReply && <span className="badge badge-amber">{u.needsReply}</span>}
                    {x.unreadLeadReply && <span className="mc-ub-dot" title={u.unread} aria-label={u.unread} />}
                    <span className="mc-ub-time">{inBrowser ? timeAgo(x.timestamp) : ""}</span>
                  </span>
                  <span className="mc-ub-subject">{x.subject}</span>
                  {x.leadEmail && <span className="mc-ub-lead">{x.leadName ? `${x.leadName} · ${x.leadEmail}` : x.leadEmail}</span>}
                  <span className="mc-ub-snippet">{x.lastMessageSnippet}</span>
                </button>
              </li>
            );
          })}
          {hasMore && (
            <li className="mc-ub-more">
              {appending ? (
                u.loading
              ) : (
                <button type="button" className="btn-link" onClick={more}>
                  {t.mailcrm.common.loadMore}
                </button>
              )}
            </li>
          )}
        </ul>
      </section>

      <section className="section mc-ub-thread" aria-label={u.thread}>
        {!selectedId && <p className="empty-note">{u.pick}</p>}
        {selectedId && threadError && <div className="alert err">{threadError}</div>}
        {selectedId && !thread && !threadError && <p className="mc-muted">{u.threadLoading}</p>}
        {thread && (
          <>
            <header className="mc-ub-thread-head">
              <h2>{thread.subject}</h2>
              <div className="mc-ub-thread-meta">
                <span className="mc-muted">{format(u.inMailbox, { email: thread.mailboxEmail })}</span>
                {thread.lead && (
                  <span className="mc-ub-lead-card">
                    <Link href={`/mailcrm/leads/${thread.lead.id}`} className="btn-link">
                      {thread.lead.name ? `${thread.lead.name} · ${thread.lead.email}` : thread.lead.email}
                    </Link>
                    {thread.lead.status && <span className={`badge ${chipBadge(thread.lead.status)}`}>{statusLabel(thread.lead.status)}</span>}
                    {thread.lead.interest && <span className={`badge ${chipBadge(thread.lead.interest)}`}>{statusLabel(thread.lead.interest)}</span>}
                    {thread.lead.campaignId && (
                      <Link href={`/mailcrm/campaigns/${thread.lead.campaignId}?tab=leads`} className="btn-link">
                        {u.openCampaign}
                      </Link>
                    )}
                  </span>
                )}
              </div>
              {thread.hasMore && <p className="hint">{u.latestOnly}</p>}
            </header>

            <div className="mc-ub-messages">
              {thread.messages.map((m) => (
                <article key={m.id} className={`mc-ub-msg ${m.direction}`}>
                  <header>
                    <span className="mc-ub-from">
                      <b>{m.fromName || m.from}</b>
                      {m.fromName && <span className="mc-muted"> &lt;{m.from}&gt;</span>}
                    </span>
                    <span className="mc-ub-time" title={m.timestamp}>
                      {dateTime(m.timestamp)}
                    </span>
                  </header>
                  <div className="mc-ub-to mc-muted">
                    {format(u.to, { list: m.to.join(", ") || "—" })}
                    {m.cc.length > 0 && ` · ${format(u.cc, { list: m.cc.join(", ") })}`}
                  </div>
                  <EmailFrame body={m.bodyHtml ?? m.bodyText ?? m.snippet} isHtml={!!m.bodyHtml} title={format(u.frameTitle, { from: m.from })} />
                  {m.attachments.length > 0 && (
                    <ul className="mc-ub-attachments" aria-label={u.attachments}>
                      {m.attachments.map((a, i) => (
                        <li key={`${a.filename}-${i}`}>
                          <Icon name="paperclip" size={12} /> {a.filename || a.contentType} <span className="mc-muted">({formatBytes(a.size)})</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              ))}
            </div>

            {!compose ? (
              <div className="mc-ub-reply-bar">
                {thread.lead && thread.needsReply && (
                  <Button type="button" className="btn-ghost btn-small" loading={settingNeedsReply} onClick={() => void markNeedsReply(false)} title={u.noReplyNeededHint}>
                    {u.noReplyNeeded}
                  </Button>
                )}
                {thread.lead && !thread.needsReply && (
                  <Button type="button" className="btn-ghost btn-small" loading={settingNeedsReply} onClick={() => void markNeedsReply(true)} title={u.needsReplyAgainHint}>
                    {u.needsReplyAgain}
                  </Button>
                )}
                <button type="button" className="btn-primary btn-small" onClick={startReply}>
                  <Icon name="reply" size={14} /> {u.reply}
                </button>
              </div>
            ) : (
              <form
                className="mc-ub-compose"
                onSubmit={(e) => {
                  e.preventDefault();
                  void send();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    if (!sending) setCompose(null);
                  } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    void send();
                  }
                }}
              >
                <div className="mc-ub-compose-head">
                  <div className="field">
                    <label htmlFor="mc-ub-to">{u.toLabel}</label>
                    <input id="mc-ub-to" type="email" value={compose.to} onChange={(e) => setCompose({ ...compose, to: e.target.value })} required />
                  </div>
                  <div className="field">
                    <label htmlFor="mc-ub-subject">{u.subjectLabel}</label>
                    <input id="mc-ub-subject" value={compose.subject} onChange={(e) => setCompose({ ...compose, subject: e.target.value })} />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="mc-ub-body">{u.bodyLabel}</label>
                  <textarea id="mc-ub-body" rows={6} autoFocus value={compose.body} onChange={(e) => setCompose({ ...compose, body: e.target.value })} />
                </div>
                {compose.quoted && (
                  <label className="mc-check">
                    <input type="checkbox" checked={compose.includeQuote} onChange={(e) => setCompose({ ...compose, includeQuote: e.target.checked })} />
                    <span>{format(u.includeQuote, { name: compose.quoted.fromName })}</span>
                  </label>
                )}
                <div className="mc-ub-compose-actions">
                  <span className="hint">{u.sendHint}</span>
                  <button type="button" className="btn-ghost btn-small" onClick={() => setCompose(null)} disabled={sending}>
                    {t.mailcrm.common.cancel}
                  </button>
                  <Button type="submit" className="btn-primary btn-small" loading={sending}>
                    <Icon name="send" size={14} /> {u.send}
                  </Button>
                </div>
              </form>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function statusLabel(s: string): string {
  if (s === "replied") return t.mailcrm.unibox.replied;
  return (t.mailcrm.leadInterest as Record<string, string>)[s] ?? (t.mailcrm.leadStatus as Record<string, string>)[s] ?? s;
}

function chipBadge(s: string): string {
  return (LEAD_INTERESTS as readonly string[]).includes(s) ? interestBadge(s) : enrollmentBadge(s);
}
