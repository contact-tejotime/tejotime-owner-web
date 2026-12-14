"use client";

import { useCallback, useEffect, useState } from "react";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { dayHeading, groupByDate, notStarted, stepLabel, timeIn, todayKeys } from "./campaign-utils";
import type { Campaign, CampaignBatches, QueueSlot, QueueSummary, SentItem } from "./types";

const PAGE_SIZE = 100;

interface QueuePage {
  items: QueueSlot[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

/**
 * A campaign's Queue tab: every email still to go, by day, at the time it is planned for in the
 * campaign's time zone; and what was already sent. "Recalculate" rebuilds this campaign's plan
 * in the background (a few seconds), then the lists reload. Leads in batches not yet sent are not
 * in the queue at all (0060): a line says how many and links to the Batches tab.
 */
export default function CampaignQueue({
  campaign,
  leadFilter,
  onClearLead,
  onShowBatches,
}: {
  campaign: Campaign;
  leadFilter: string | null;
  onClearLead: () => void;
  onShowBatches: () => void;
}) {
  const q = t.mailcrm.queue;
  const toast = useMcToast();
  const zone = campaign.timezone || "UTC";
  const [summary, setSummary] = useState<QueueSummary | null>(null);
  const [upcoming, setUpcoming] = useState<QueuePage | null>(null);
  const [sent, setSent] = useState<SentItem[]>([]);
  const [page, setPage] = useState(1);
  const requestKey = `${page}|${leadFilter ?? ""}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loading = loadedKey !== requestKey;
  const [error, setError] = useState<string | null>(null);
  const [recalculating, setRecalculating] = useState(false);
  const [showSent, setShowSent] = useState(false);
  const [inBatches, setInBatches] = useState(0);

  // State is set only in the promise's callbacks: this runs from an effect.
  const load = useCallback(() => {
    const key = `${page}|${leadFilter ?? ""}`;
    return Promise.all([
      mcFetch<QueueSummary>(`campaigns/${campaign.id}/queue/summary`),
      mcFetch<QueuePage>(`campaigns/${campaign.id}/queue`, { query: { page, pageSize: PAGE_SIZE, leadEmail: leadFilter ?? undefined } }),
      mcFetch<SentItem[]>("schedule/sent", { query: { campaignId: campaign.id, daysBack: 0, limit: 200, q: leadFilter ?? undefined, includeEvents: true } }),
      mcFetch<CampaignBatches>(`campaigns/${campaign.id}/batches`),
    ])
      .then(([s, u, sentList, b]) => {
        setSummary(s);
        setInBatches(b.waitingLeads);
        setUpcoming(u);
        setSent(sentList);
        setError(null);
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoadedKey(key));
  }, [campaign.id, page, leadFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  async function recalculate() {
    setRecalculating(true);
    try {
      await mcFetch(`campaigns/${campaign.id}/recalculate-queue`, { method: "POST" });
      toast.info(q.recalcQueued);
      // The rebuild is a background job; it usually finishes within a few seconds.
      await new Promise((r) => setTimeout(r, 3000));
      await load();
      toast.ok(q.recalcDone);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setRecalculating(false);
    }
  }

  const { today, tomorrow } = todayKeys(zone);
  const groups = groupByDate(upcoming?.items ?? [], (x) => x.scheduledDate);
  const sentGroups = groupByDate(sent, (x) => x.sentDate);
  const lastPage = upcoming ? Math.max(1, Math.ceil(upcoming.total / PAGE_SIZE)) : 1;

  return (
    <div className="mc-queue">
      <div className="mc-toolbar">
        <Button type="button" className="btn-ghost btn-small" loading={recalculating} onClick={() => void recalculate()}>
          <Icon name="rotateCcw" size={14} /> {q.recalculate}
        </Button>
        <button type="button" className="btn-ghost btn-small" onClick={() => void load()} disabled={loading}>
          {t.mailcrm.common.refresh}
        </button>
        {leadFilter && (
          <span className="mc-filter-chip">
            {format(q.leadFilter, { email: leadFilter })}
            <button type="button" className="mc-icon-btn" aria-label={q.clearLead} onClick={onClearLead}>
              <Icon name="x" size={12} />
            </button>
          </span>
        )}
        <span className="hint mc-toolbar-end">{format(q.zoneNote, { zone })}</span>
      </div>

      {error && <div className="alert err">{error}</div>}
      {notStarted(campaign) ? (
        <div className="alert info">{q.notStarted}</div>
      ) : (
        campaign.paused && <div className="alert warn">{q.paused}</div>
      )}
      {!notStarted(campaign) && inBatches > 0 && (
        <div className="alert info">
          {plural(inBatches, q.waitingBatchesOne, q.waitingBatches)}{" "}
          <button type="button" className="btn-link" onClick={onShowBatches}>
            {q.showBatches}
          </button>
        </div>
      )}
      {summary && summary.incompleteLeads > 0 && <div className="alert warn">{plural(summary.incompleteLeads, q.incompleteOne, q.incomplete)}</div>}

      {summary && !leadFilter && (
        <section className="section mc-queue-summary">
          <div className="mc-row-between">
            <b>{plural(summary.totalSlots, q.totalOne, q.total)}</b>
            {summary.firstScheduledDate && summary.lastScheduledDate && (
              <span className="mc-muted">
                {format(q.range, { from: dayHeading(summary.firstScheduledDate), to: dayHeading(summary.lastScheduledDate) })}
              </span>
            )}
          </div>
          {summary.totalSlots > 0 && (
            <details className="mc-block">
              <summary>{q.load}</summary>
              <div className="mc-load-grid">
                <div>
                  <h4 className="mc-subhead">{q.perDay}</h4>
                  <ul className="mc-load-list">
                    {summary.slotsPerDay.map((d) => (
                      <li key={d.date}>
                        <span>{dayHeading(d.date)}</span> <b>{d.count}</b>
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <h4 className="mc-subhead">{q.perMailbox}</h4>
                  <ul className="mc-load-list">
                    {summary.slotsPerMailbox.map((m) => (
                      <li key={m.mailboxId}>
                        <span>{m.mailboxEmail}</span> <b>{m.count}</b>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </details>
          )}
        </section>
      )}

      <section className="section">
        <h3 className="mc-section-title">{q.upcoming}</h3>
        {!loading && groups.length === 0 ? (
          <p className="empty-note">{leadFilter ? q.noneForLead : q.none}</p>
        ) : (
          groups.map((g) => (
            <div key={g.date} className={`mc-day-group ${g.date < today ? "past" : ""}`}>
              <h4 className="mc-day-head">
                {dayHeading(g.date)}
                {g.date === today && <span className="badge badge-active">{q.today}</span>}
                {g.date === tomorrow && <span className="badge badge-blue">{q.tomorrow}</span>}
                <span className="mc-muted">{g.rows.length}</span>
              </h4>
              <ul className="mc-slot-list">
                {g.rows.map((x) => (
                  <li key={x.slotId}>
                    <span className="mc-slot-time">{timeIn(x.scheduledAt, zone)}</span>
                    <span className="mc-slot-lead">
                      {x.leadName ? `${x.leadName} ` : ""}
                      <span className="mc-mono mc-muted">{x.leadEmail}</span>
                    </span>
                    <span className="badge badge-inactive">{stepLabel(x.stepPosition)}</span>
                    <span className="mc-muted mc-slot-from">{x.mailboxEmail}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
        {lastPage > 1 && (
          <div className="mc-pager">
            <button type="button" className="btn-ghost btn-small" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>
              {t.mailcrm.common.previous}
            </button>
            <span>{format(t.mailcrm.common.pageOf, { page, pages: lastPage })}</span>
            <button type="button" className="btn-ghost btn-small" disabled={page >= lastPage || loading} onClick={() => setPage(page + 1)}>
              {t.mailcrm.common.next}
            </button>
          </div>
        )}
      </section>

      <section className="section">
        <button type="button" className="mc-collapse" aria-expanded={showSent} onClick={() => setShowSent((x) => !x)}>
          <Icon name={showSent ? "chevronDown" : "chevronRight"} size={14} />
          <span className="mc-section-title">{format(q.sent, { n: sent.length })}</span>
        </button>
        {showSent &&
          (sent.length === 0 ? (
            <p className="empty-note">{q.noneSent}</p>
          ) : (
            sentGroups.map((g) => (
              <div key={g.date} className="mc-day-group">
                <h4 className="mc-day-head">
                  {dayHeading(g.date)} <span className="mc-muted">{g.rows.length}</span>
                </h4>
                <ul className="mc-slot-list">
                  {g.rows.map((x) => (
                    <li key={x.logId}>
                      <span className="mc-slot-time">{timeIn(x.sentAt, zone)}</span>
                      <span className="mc-slot-lead">
                        {x.leadName ? `${x.leadName} ` : ""}
                        <span className="mc-mono mc-muted">{x.leadEmail}</span>
                      </span>
                      <span className="badge badge-inactive">{stepLabel(x.stepPosition)}</span>
                      <span className="mc-slot-subject">{x.subject}</span>
                      <span className="mc-flags">
                        {x.opens.length > 0 && <span title={format(q.opens, { n: x.opens.length })}>👁 {x.opens.length}</span>}
                        {x.clicks.length > 0 && <span title={format(q.clicks, { n: x.clicks.length })}>🔗 {x.clicks.length}</span>}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          ))}
      </section>
    </div>
  );
}
