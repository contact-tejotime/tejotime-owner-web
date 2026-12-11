"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import KpiCard from "@/components/KpiCard";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { dateTime, timeAgo, useInBrowser, useVisibleInterval } from "./hooks";
import McModal from "./McModal";
import QueueCheck from "./QueueCheck";
import { dayHeading, groupByDate, previewDocument, stepLabel, timeIn, todayKeys } from "./campaign-utils";
import type { CampaignOption, QueueValidation, ScheduleStats, ScheduleStatus, ScheduledItem, SentItem } from "./types";

const PAGE = 200;
const REFRESH_MS = 30_000;
const RECALC_WAIT_MS = 120_000;

type Show = "all" | "sent" | "scheduled";
type Item = SentItem | ScheduledItem;

/**
 * MailCRM → Schedule: what was sent and what is planned, across every campaign. The status bar
 * says whether the sender is running and when the next email goes. Everything refreshes every
 * 30 seconds while the tab is visible.
 */
export default function ScheduleView({
  initialStatus,
  initialStats,
  campaigns,
}: {
  initialStatus: ScheduleStatus;
  initialStats: ScheduleStats;
  campaigns: CampaignOption[];
}) {
  const s = t.mailcrm.schedule;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  // Times wait for the browser: they're shown in its time zone, which the server doesn't know.
  const when = (iso: string | null | undefined) => (inBrowser ? dateTime(iso) : "…");
  const ago = (iso: string | null | undefined) => (inBrowser ? timeAgo(iso) : "…");
  const [status, setStatus] = useState(initialStatus);
  const [stats, setStats] = useState(initialStats);
  const [campaignId, setCampaignId] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [daysBack, setDaysBack] = useState(30);
  const [daysAhead, setDaysAhead] = useState(30);
  const [sent, setSent] = useState<SentItem[]>([]);
  const [scheduled, setScheduled] = useState<ScheduledItem[]>([]);
  const [sentMore, setSentMore] = useState(false);
  const [scheduledMore, setScheduledMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentOpen, setSentOpen] = useState(false);
  const [recalculating, setRecalculating] = useState(false);
  const [validating, setValidating] = useState(false);
  const [check, setCheck] = useState<QueueValidation | null>(null);
  const [preview, setPreview] = useState<Item | null>(null);
  const [checkedAt, setCheckedAt] = useState(() => new Date().toISOString());
  // How many rows each list shows: a refresh reloads that many, not just the first page.
  const sentCount = useRef(PAGE);
  const scheduledCount = useRef(PAGE);

  useEffect(() => {
    const id = setTimeout(() => setSearch(query.trim()), 350);
    return () => clearTimeout(id);
  }, [query]);

  const filters = useCallback(
    (limit: number, offset = 0) => ({ campaignId: campaignId || undefined, q: search || undefined, limit, offset }),
    [campaignId, search],
  );

  const loadStatus = useCallback(async () => {
    const [st, stt] = await Promise.all([mcFetch<ScheduleStatus>("schedule/status"), mcFetch<ScheduleStats>("schedule/stats")]);
    setStatus(st);
    setStats(stt);
    setCheckedAt(new Date().toISOString());
    return st;
  }, []);

  // Loading = the lists shown are not yet those of the current filters.
  const requestKey = JSON.stringify([campaignId, search, show, daysBack, daysAhead]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [fetchingMore, setFetchingMore] = useState(false);
  const loading = loadedKey !== requestKey || fetchingMore;

  const loadLists = useCallback(async () => {
    const key = JSON.stringify([campaignId, search, show, daysBack, daysAhead]);
    try {
      const [a, b] = await Promise.all([
        show === "scheduled"
          ? Promise.resolve<SentItem[]>([])
          : mcFetch<SentItem[]>("schedule/sent", { query: { ...filters(sentCount.current + 1), daysBack } }),
        show === "sent"
          ? Promise.resolve<ScheduledItem[]>([])
          : mcFetch<ScheduledItem[]>("schedule/scheduled", { query: { ...filters(scheduledCount.current + 1), daysAhead } }),
      ]);
      // One row more than shown tells whether there is a next page.
      setSentMore(a.length > sentCount.current);
      setSent(a.slice(0, sentCount.current));
      setScheduledMore(b.length > scheduledCount.current);
      setScheduled(b.slice(0, scheduledCount.current));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoadedKey(key);
      setFetchingMore(false);
    }
  }, [filters, show, daysBack, daysAhead, campaignId, search]);

  useEffect(() => {
    sentCount.current = PAGE;
    scheduledCount.current = PAGE;
    void loadLists();
  }, [loadLists]);

  const refresh = useCallback(async () => {
    try {
      await Promise.all([loadStatus(), loadLists()]);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [loadStatus, loadLists]);

  useVisibleInterval(() => void refresh(), REFRESH_MS);

  async function recalculateAll() {
    setRecalculating(true);
    const before = status.globalRecalcFinishedAt;
    try {
      await mcFetch("schedule/recalculate-all", { method: "POST" });
      toast.info(s.recalcQueued);
      const deadline = Date.now() + RECALC_WAIT_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        const st = await loadStatus();
        if (!st.rebuildPending && st.globalRecalcFinishedAt && st.globalRecalcFinishedAt !== before) {
          toast.ok(s.recalcDone);
          await loadLists();
          return;
        }
      }
      toast.warn(s.recalcSlow);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setRecalculating(false);
    }
  }

  async function validateQueue() {
    setValidating(true);
    try {
      setCheck(await mcFetch<QueueValidation>("schedule/validate-queue", { method: "POST" }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setValidating(false);
    }
  }

  async function more(kind: "sent" | "scheduled") {
    setFetchingMore(true);
    if (kind === "sent") sentCount.current += PAGE;
    else scheduledCount.current += PAGE;
    await loadLists();
  }

  const filtered = !!(campaignId || search || show !== "all" || daysBack !== 30 || daysAhead !== 30);
  const sender = status.sender;

  return (
    <>
      <section className="section mc-status-bar">
        <div className="mc-status-items">
          <span className={`badge ${sender.running ? "badge-active" : "badge-red"}`}>{sender.running ? s.running : s.stopped}</span>
          {status.testMode && <span className="badge badge-amber">{s.testMode}</span>}
          <span>
            {s.nextSend}: <b>{status.nextSendAt ? `${when(status.nextSendAt)} (${ago(status.nextSendAt)})` : s.nothingQueued}</b>
          </span>
          <span className="mc-muted">{format(s.lastScan, { when: ago(sender.lastScanAt) })}</span>
          <span className="mc-muted">{format(s.sentSinceStart, { n: sender.sentSinceStart })}</span>
          <span className="mc-muted">
            {format(s.serverTime, { time: when(status.serverTime) })}
            {status.timeOffsetDays !== 0 && ` · ${format(s.offset, { n: status.timeOffsetDays })}`}
          </span>
          <span className="mc-muted">
            {s.strategy}: <Link href="/mailcrm/settings?section=strategy">{t.mailcrm.settings.strategies[status.strategy].label}</Link>
          </span>
          {status.queueMode === "legacy" && <span className="badge badge-amber">{s.legacy}</span>}
        </div>
        <div className="mc-status-actions">
          <span className="hint">{format(s.checked, { when: ago(checkedAt) })}</span>
          <button type="button" className="btn-ghost btn-small" onClick={() => void refresh()} disabled={loading}>
            <Icon name="rotateCcw" size={14} /> {t.mailcrm.common.refresh}
          </button>
          <Button type="button" className="btn-ghost btn-small" loading={validating} onClick={() => void validateQueue()}>
            {s.validate.button}
          </Button>
          <Button type="button" className="btn-ghost btn-small" loading={recalculating || status.rebuildPending} onClick={() => void recalculateAll()}>
            {s.recalculateAll}
          </Button>
        </div>
      </section>
      {status.testMode && <div className="alert warn">{s.testModeBanner}</div>}

      <div className="kpi-grid mc-kpis">
        <KpiCard label={s.stats.sent} value={String(stats.totalSent)} />
        <KpiCard label={s.stats.scheduled} value={String(stats.totalScheduled)} />
        <KpiCard label={s.stats.campaigns} value={String(stats.totalCampaigns)} />
        <KpiCard
          label={s.stats.lastRebuild}
          value={stats.globalRecalcFinishedAt ? ago(stats.globalRecalcFinishedAt) : t.mailcrm.common.never}
          sub={status.rebuildPending ? s.rebuilding : undefined}
        />
      </div>

      <div className="mc-filter-bar">
        <label className="mc-inline-field">
          <span>{s.filters.campaign}</span>
          <select value={campaignId} onChange={(e) => setCampaignId(e.target.value)}>
            <option value="">{s.filters.allCampaigns}</option>
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.paused ? ` (${c.notStarted ? t.mailcrm.campaigns.state.notStarted : t.mailcrm.campaigns.state.paused})` : ""}
              </option>
            ))}
          </select>
        </label>
        <div className="chip-row" role="group" aria-label={s.filters.show}>
          {(["all", "sent", "scheduled"] as const).map((x) => (
            <button key={x} type="button" className={`pill-choice ${show === x ? "selected" : ""}`} aria-pressed={show === x} onClick={() => setShow(x)}>
              {s.filters.shows[x]}
            </button>
          ))}
        </div>
        <div className="search-box">
          <Icon name="search" size={14} />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={s.filters.search} aria-label={s.filters.search} />
        </div>
        <label className="mc-inline-field">
          <span>{s.filters.daysBack}</span>
          <select value={daysBack} onChange={(e) => setDaysBack(Number(e.target.value))}>
            {[1, 7, 30, 90, 365, 0].map((n) => (
              <option key={n} value={n}>
                {n === 0 ? s.filters.everything : plural(n, s.filters.dayOne, s.filters.days)}
              </option>
            ))}
          </select>
        </label>
        <label className="mc-inline-field">
          <span>{s.filters.daysAhead}</span>
          <select value={daysAhead} onChange={(e) => setDaysAhead(Number(e.target.value))}>
            {[1, 7, 30, 90, 365, 0].map((n) => (
              <option key={n} value={n}>
                {n === 0 ? s.filters.everything : plural(n, s.filters.dayOne, s.filters.days)}
              </option>
            ))}
          </select>
        </label>
        {filtered && (
          <button
            type="button"
            className="btn-link"
            onClick={() => {
              setCampaignId("");
              setShow("all");
              setQuery("");
              setDaysBack(30);
              setDaysAhead(30);
            }}
          >
            {s.filters.clear}
          </button>
        )}
      </div>

      {error && <div className="alert err">{error}</div>}

      {show !== "scheduled" && (
        <section className="section">
          <button type="button" className="mc-collapse" aria-expanded={sentOpen || show === "sent"} onClick={() => setSentOpen((x) => !x)}>
            <Icon name={sentOpen || show === "sent" ? "chevronDown" : "chevronRight"} size={14} />
            <span className="mc-section-title">{format(s.sentTitle, { n: sent.length + (sentMore ? "+" : "") })}</span>
          </button>
          {(sentOpen || show === "sent") && (
            <ItemList items={sent} empty={s.noSent} onPreview={setPreview} more={sentMore} onMore={() => void more("sent")} loading={loading} />
          )}
        </section>
      )}

      {show !== "sent" && (
        <section className="section">
          <h3 className="mc-section-title">{format(s.scheduledTitle, { n: scheduled.length + (scheduledMore ? "+" : "") })}</h3>
          <ItemList
            items={scheduled}
            empty={s.noScheduled}
            onPreview={setPreview}
            more={scheduledMore}
            onMore={() => void more("scheduled")}
            loading={loading}
          />
        </section>
      )}

      {preview && <ItemPreview item={preview} onClose={() => setPreview(null)} />}
      {check && <QueueCheck result={check} onClose={() => setCheck(null)} />}
    </>
  );
}

function itemKey(x: Item): string {
  return x.type === "sent" ? x.logId : x.slotId;
}
function itemAt(x: Item): string {
  return x.type === "sent" ? x.sentAt : x.scheduledAt;
}
function itemDate(x: Item): string {
  return x.type === "sent" ? x.sentDate : x.scheduledDate;
}

function ItemList({
  items,
  empty,
  onPreview,
  more,
  onMore,
  loading,
}: {
  items: Item[];
  empty: string;
  onPreview: (x: Item) => void;
  more: boolean;
  onMore: () => void;
  loading: boolean;
}) {
  const s = t.mailcrm.schedule;
  const [open, setOpen] = useState<string | null>(null);
  if (!loading && items.length === 0) return <p className="empty-note">{empty}</p>;
  const groups = groupByDate(items, itemDate);
  return (
    <div className={loading ? "mc-stale" : undefined}>
      {groups.map((g) => {
        const zone = g.rows[0]?.campaignTimezone || "UTC";
        const { today, tomorrow } = todayKeys(zone);
        return (
          <div key={g.date} className="mc-day-group">
            <h4 className="mc-day-head">
              {dayHeading(g.date)}
              {g.date === today && <span className="badge badge-active">{t.mailcrm.queue.today}</span>}
              {g.date === tomorrow && <span className="badge badge-blue">{t.mailcrm.queue.tomorrow}</span>}
              <span className="mc-muted">{g.rows.length}</span>
            </h4>
            <ul className="mc-slot-list">
              {g.rows.map((x) => {
                const key = itemKey(x);
                const isOpen = open === key;
                return (
                  <li key={key} className={`mc-slot-row ${isOpen ? "open" : ""}`}>
                    <button type="button" className="mc-slot-main" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : key)}>
                      <span className="mc-slot-time" title={x.campaignTimezone}>
                        {timeIn(itemAt(x), x.campaignTimezone || "UTC")}
                      </span>
                      <span className="mc-slot-lead">
                        {x.leadName ? `${x.leadName} ` : ""}
                        <span className="mc-mono mc-muted">{x.leadEmail}</span>
                      </span>
                      <span className="mc-slot-campaign">{x.campaignName}</span>
                      <span className="badge badge-inactive">{stepLabel(x.stepPosition)}</span>
                      <span className="mc-slot-subject">{x.subject || <em className="mc-muted">{t.mailcrm.sequences.replyInThread}</em>}</span>
                      {x.type === "sent" && (
                        <span className="mc-flags">
                          {x.opened && <span title={s.opened}>👁</span>}
                          {x.clicked && <span title={s.clicked}>🔗</span>}
                        </span>
                      )}
                    </button>
                    {isOpen && <ItemDetail item={x} onPreview={() => onPreview(x)} />}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      {more && (
        <Button type="button" className="btn-ghost btn-small" loading={loading} onClick={onMore}>
          {t.mailcrm.common.loadMore}
        </Button>
      )}
    </div>
  );
}

function ItemDetail({ item: x, onPreview }: { item: Item; onPreview: () => void }) {
  const s = t.mailcrm.schedule.detail;
  return (
    <div className="mc-slot-detail">
      <dl className="mc-kv">
        <dt>{s.campaign}</dt>
        <dd>
          <Link href={`/mailcrm/campaigns/${x.campaignId}?tab=queue&lead=${encodeURIComponent(x.leadEmail)}`}>{x.campaignName}</Link>
        </dd>
        <dt>{s.lead}</dt>
        <dd>
          {x.leadName ? `${x.leadName} · ` : ""}
          {x.leadEmail} <span className="badge badge-inactive">{t.mailcrm.leadStatus[x.leadStatus as keyof typeof t.mailcrm.leadStatus] ?? x.leadStatus}</span>
        </dd>
        <dt>{s.from}</dt>
        <dd>{x.mailboxDisplayName ? `${x.mailboxDisplayName} <${x.mailboxEmail}>` : x.mailboxEmail || "—"}</dd>
        <dt>{x.type === "sent" ? s.sentAt : s.plannedAt}</dt>
        <dd>
          {dateTime(itemAt(x))} <span className="mc-muted">({x.campaignTimezone})</span>
        </dd>
        <dt>{s.window}</dt>
        <dd>
          {format(s.windowValue, { start: x.campaignHoursStart, end: x.campaignHoursEnd, wait: x.campaignWaitMinutes })}
          {x.waitDays > 0 && ` · ${plural(x.waitDays, t.mailcrm.sequences.waitOne, t.mailcrm.sequences.wait)}`}
        </dd>
        {x.type === "scheduled" && (
          <>
            <dt>{s.position}</dt>
            <dd>{format(s.positionValue, { n: x.positionInDay, max: x.mailboxMaxPerDay })}</dd>
          </>
        )}
        {x.type === "sent" && (
          <>
            <dt>{s.messageId}</dt>
            <dd className="mc-mono">{x.messageId}</dd>
            <dt>{s.opens}</dt>
            <dd>{x.opened ? s.yes : s.no}</dd>
            <dt>{s.clicks}</dt>
            <dd>{x.clicked ? s.yes : s.no}</dd>
          </>
        )}
        {x.hasVariants && (
          <>
            <dt>{s.variant}</dt>
            <dd>{x.variantId ? s.variantPicked : s.variantDefault}</dd>
          </>
        )}
      </dl>
      <button type="button" className="btn-ghost btn-small" onClick={onPreview}>
        <Icon name="eye" size={14} /> {s.preview}
      </button>
    </div>
  );
}

/** The email in full: a sent one as it was logged (no tracking), a planned one as it would be now. */
function ItemPreview({ item, onClose }: { item: Item; onClose: () => void }) {
  const s = t.mailcrm.schedule.detail;
  const [full, setFull] = useState<Item | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const path = item.type === "sent" ? `schedule/sent/${item.logId}` : `schedule/scheduled/${item.slotId}`;
    mcFetch<Item>(path)
      .then(setFull)
      .catch((e) => setError(errorMessage(e)));
  }, [item]);
  return (
    <McModal title={item.subject || t.mailcrm.sequences.replyInThread} size="lg" onClose={onClose}>
      {error && <div className="alert err">{error}</div>}
      {!full && !error && <p className="hint">{t.common.loadingLabel}</p>}
      {full && (
        <>
          <p className="hint">
            {format(s.previewMeta, { to: full.leadEmail, from: full.mailboxEmail || "—", when: dateTime(itemAt(full)) })}
          </p>
          {full.type === "sent" && (full.opens.length > 0 || full.clicks.length > 0) && (
            <p className="hint">
              {format(s.events, { opens: full.opens.length, clicks: full.clicks.length })}
              {full.opens[0] && ` · ${format(s.firstOpen, { when: dateTime(full.opens[0].at) })}`}
            </p>
          )}
          <iframe className="mc-preview-frame" title={s.preview} sandbox="" srcDoc={previewDocument(full.body, full.isHtml)} />
        </>
      )}
    </McModal>
  );
}
