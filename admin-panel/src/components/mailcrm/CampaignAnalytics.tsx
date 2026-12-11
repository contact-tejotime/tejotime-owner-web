"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { t, format, plural } from "@/i18n";
import KpiCard from "@/components/KpiCard";
import Skeleton, { SkeletonText } from "@/components/ui/skeletons/Skeleton";
import { ChartCardSkeleton, KpiGridSkeleton } from "@/components/ui/skeletons/CardSkeletons";
import { Icon } from "@/components/icons";
import { McActivityChart } from "@/components/charts/lazy";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { useInBrowser, dateTime } from "./hooks";
import { browserTimeZone, enrollmentBadge, interestBadge, stepLabel } from "./campaign-utils";
import { buildPresets, fillDays, mailcrmToday, ratePct, sumDays, type DateRange, type RangeChoice } from "./analytics-utils";
import { RangePicker } from "./AnalyticsControls";
import { SENT_FILTERS, type Campaign, type DayTotals, type SentFilter, type SentPage, type StepStats, type VariantStats } from "./types";

const SENT_PAGE_SIZE = 100;
type SubTab = "steps" | "sent";

/**
 * A campaign's Analytics tab (Quickly's CampaignAnalyticsTab): six figures and the daily chart for
 * a date range, then the per-step table (with each step's variants) and every email sent.
 */
export default function CampaignAnalytics(props: { campaign: Campaign; timeOffsetDays: number; onStepsChanged: () => void }) {
  const inBrowser = useInBrowser();
  if (!inBrowser) return <CampaignAnalyticsSkeleton />;
  return <CampaignAnalyticsBody {...props} />;
}

function CampaignAnalyticsSkeleton() {
  return (
    <>
      <KpiGridSkeleton count={6} />
      <Skeleton height={36} radius={8} style={{ margin: "14px 0" }} />
      <ChartCardSkeleton />
    </>
  );
}

interface RangeData {
  key: string;
  range: DateRange;
  rows: DayTotals[];
  leads: number;
}

function CampaignAnalyticsBody({ campaign, timeOffsetDays, onStepsChanged }: { campaign: Campaign; timeOffsetDays: number; onStepsChanged: () => void }) {
  const a = t.mailcrm.analytics;
  const k = a.campaign;
  const [presets] = useState(() => buildPresets(mailcrmToday(timeOffsetDays)));
  const [choice, setChoice] = useState<RangeChoice>("last7");
  const [range, setRange] = useState<DateRange>(presets.last7);
  const [tz] = useState(() => browserTimeZone() ?? undefined);
  const key = `${range.start}|${range.end}|${tz ?? ""}`;

  const [data, setData] = useState<RangeData | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  useEffect(() => {
    let gone = false;
    const asked = { start: range.start, end: range.end };
    const query = { startDate: asked.start, endDate: asked.end, tz, campaignId: campaign.id };
    Promise.all([mcFetch<DayTotals[]>("analytics/summary", { query }), mcFetch<{ leads: number }>("analytics/leads", { query })])
      .then(([rows, leads]) => {
        if (!gone) setData({ key, range: asked, rows, leads: leads.leads });
      })
      .catch((e) => {
        if (!gone) setError({ key, message: errorMessage(e) });
      });
    return () => {
      gone = true;
    };
  }, [range.start, range.end, tz, campaign.id, key]);

  // While a new range loads, the previous one stays on screen, dimmed, rather than a blank chart.
  const days = useMemo(() => (data ? fillDays(data.rows, data.range) : []), [data]);
  const totals = sumDays(days);
  const stale = data?.key !== key;
  const [sub, setSub] = useState<SubTab>("steps");

  return (
    <div className="mc-analytics">
      {error?.key === key && <div className="alert err">{error.message}</div>}

      {data ? (
        <div className={`kpi-grid mc-kpis mc-kpis-6 ${stale ? "mc-stale" : ""}`}>
          <KpiCard label={k.leads} value={data.leads.toLocaleString("en-IN")} sub={format(k.leadsSub, { n: campaign.stats.enrolled.toLocaleString("en-IN") })} />
          <KpiCard label={k.sent} value={totals.sent.toLocaleString("en-IN")} sub={format(k.sentSub, { n: campaign.stats.scheduled.toLocaleString("en-IN") })} />
          <KpiCard
            label={k.replies}
            value={totals.totalReplies.toLocaleString("en-IN")}
            sub={format(k.repliesSub, { bounced: campaign.stats.bounced, unsubscribed: campaign.stats.unsubscribed })}
          />
          <KpiCard label={k.openRate} value={`${ratePct(totals.emailsOpened, totals.sent)}%`} sub={campaign.trackOpens ? undefined : k.notTracked} />
          <KpiCard label={k.replyRate} value={`${ratePct(totals.totalReplies, totals.sent)}%`} />
          <KpiCard label={k.clickRate} value={`${ratePct(totals.emailsClicked, totals.sent)}%`} sub={campaign.trackClicks ? undefined : k.notTracked} />
        </div>
      ) : (
        <KpiGridSkeleton count={6} />
      )}

      <div className="mc-filter-row">
        <RangePicker
          presets={presets}
          choice={choice}
          range={range}
          onChange={(c, r) => {
            setChoice(c);
            setRange(r);
          }}
        />
      </div>

      <section className={`chart-card mc-chart-card ${stale && data ? "mc-stale" : ""}`}>
        <h2>{a.chartTitle}</h2>
        {data ? <McActivityChart data={days} rangeKey={data.key} /> : <Skeleton height={260} radius={10} />}
      </section>

      <section className="section mc-analytics-tables">
        <nav className="tab-nav mc-subtabs" aria-label={k.tablesLabel}>
          {(["steps", "sent"] as const).map((x) => (
            <button key={x} type="button" className={`tab-link ${sub === x ? "active" : ""}`} aria-current={sub === x ? "page" : undefined} onClick={() => setSub(x)}>
              {k.tabs[x]}
            </button>
          ))}
        </nav>
        {sub === "steps" ? <StepTable campaignId={campaign.id} onStepsChanged={onStepsChanged} /> : <SentEmails campaignId={campaign.id} />}
      </section>
    </div>
  );
}

/** "n (12%)" for a step or variant cell; "—" for the rate when nothing was sent. */
function share(n: number, sent: number): string {
  return sent > 0 ? `${ratePct(n, sent)}%` : "—";
}

/** Each step's sends, opens, clicks, replies and opportunities; a step with variants opens into one row per version. */
function StepTable({ campaignId, onStepsChanged }: { campaignId: string; onStepsChanged: () => void }) {
  const s = t.mailcrm.analytics.steps;
  const toast = useMcToast();
  const [rows, setRows] = useState<StepStats[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let gone = false;
    mcFetch<StepStats[]>(`campaigns/${campaignId}/analytics/steps`)
      .then((r) => {
        if (gone) return;
        setRows(r);
        setError(null);
      })
      .catch((e) => {
        if (!gone) setError(errorMessage(e));
      });
    return () => {
      gone = true;
    };
  }, [campaignId, reload]);

  async function toggle(step: StepStats, v: VariantStats) {
    if (!v.variantId) return;
    setBusy(v.variantId);
    try {
      await mcFetch(`campaigns/${campaignId}/steps/${step.stepId}/variants/${v.variantId}`, { method: "PATCH", body: { enabled: !v.enabled } });
      toast.ok(v.enabled ? s.variantDisabled : s.variantEnabled);
      setReload((n) => n + 1);
      onStepsChanged();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  if (error && !rows) return <div className="alert err">{error}</div>;
  if (!rows) return <SkeletonText lines={4} />;
  if (rows.length === 0) return <div className="empty-note mc-empty">{s.empty}</div>;

  return (
    <div className="table-wrap">
      {error && <div className="alert err">{error}</div>}
      <table className="store-table mc-step-stats">
        <thead>
          <tr>
            <th className="mc-expand-col">
              <span className="mc-visually-hidden">{s.expand}</span>
            </th>
            <th>{s.cols.step}</th>
            <th className="mc-num">{s.cols.sent}</th>
            <th className="mc-num">{s.cols.opens}</th>
            <th className="mc-num">{s.cols.clicks}</th>
            <th className="mc-num">{s.cols.replies}</th>
            <th className="mc-num">{s.cols.opportunities}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((step) => {
            const hasVariants = step.variants.length > 1;
            const expanded = hasVariants && !!open[step.stepId];
            const flip = () => setOpen((o) => ({ ...o, [step.stepId]: !o[step.stepId] }));
            return (
              <Fragment key={step.stepId}>
                <tr className={hasVariants ? "mc-row-toggle" : undefined} onClick={hasVariants ? flip : undefined}>
                  <td className="mc-expand-col">
                    {hasVariants && (
                      <button
                        type="button"
                        className="mc-icon-btn"
                        aria-expanded={expanded}
                        aria-label={format(expanded ? s.hideVariants : s.showVariants, { step: stepLabel(step.position) })}
                        onClick={(e) => {
                          e.stopPropagation();
                          flip();
                        }}
                      >
                        <Icon name={expanded ? "chevronDown" : "chevronRight"} size={14} />
                      </button>
                    )}
                  </td>
                  <td>
                    <div className="mc-step-cell">
                      <strong>{stepLabel(step.position)}</strong>
                      <span className="mc-muted mc-truncate">{step.subject || t.mailcrm.sequences.replyInThread}</span>
                      {hasVariants && <span className="badge badge-purple">{plural(step.variants.length - 1, s.abOne, s.ab)}</span>}
                    </div>
                  </td>
                  <td className="mc-num">{step.totalSent.toLocaleString("en-IN")}</td>
                  <StatCell n={step.totalOpens} sent={step.totalSent} />
                  <StatCell n={step.totalClicks} sent={step.totalSent} />
                  <StatCell n={step.totalReplies} sent={step.totalSent} />
                  <StatCell n={step.totalOpportunities} sent={step.totalSent} strong />
                </tr>
                {expanded &&
                  step.variants.map((v) => (
                    <tr key={v.variantId ?? "own"} className="mc-variant-row">
                      <td />
                      <td>
                        <div className="mc-variant-cell">
                          <span>{v.variantId ? v.label || format(s.variantN, { n: v.index }) : s.ownVersion}</span>
                          {v.variantId && (
                            <button
                              type="button"
                              className={`mc-toggle-chip ${v.enabled ? "is-on" : ""}`}
                              aria-pressed={v.enabled}
                              disabled={busy === v.variantId}
                              title={v.enabled ? s.disableHint : s.enableHint}
                              onClick={() => void toggle(step, v)}
                            >
                              {v.enabled ? s.enabled : s.disabled}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="mc-num">{v.sent.toLocaleString("en-IN")}</td>
                      <StatCell n={v.opens} sent={v.sent} />
                      <StatCell n={v.clicks} sent={v.sent} />
                      <StatCell n={v.replies} sent={v.sent} />
                      <StatCell n={v.opportunities} sent={v.sent} strong />
                    </tr>
                  ))}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function StatCell({ n, sent, strong }: { n: number; sent: number; strong?: boolean }) {
  return (
    <td className="mc-num mc-nowrap">
      {strong ? <strong className="mc-good-text">{n.toLocaleString("en-IN")}</strong> : n.toLocaleString("en-IN")} <span className="mc-muted">({share(n, sent)})</span>
    </td>
  );
}

/** Every email the campaign sent, newest first, with the eight filters (Quickly's Sent Emails). */
function SentEmails({ campaignId }: { campaignId: string }) {
  const s = t.mailcrm.analytics.sent;
  const [filter, setFilter] = useState<SentFilter>("all");
  const [pageNo, setPageNo] = useState(1);
  const key = `${filter}|${pageNo}`;
  const [data, setData] = useState<{ key: string; page: SentPage } | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);

  useEffect(() => {
    let gone = false;
    mcFetch<SentPage>(`campaigns/${campaignId}/sent/page`, { query: { page: pageNo, pageSize: SENT_PAGE_SIZE, filter } })
      .then((page) => {
        if (!gone) setData({ key, page });
      })
      .catch((e) => {
        if (!gone) setError({ key, message: errorMessage(e) });
      });
    return () => {
      gone = true;
    };
  }, [campaignId, filter, pageNo, key]);

  const page = data?.page;
  const stale = data?.key !== key;
  const first = (pageNo - 1) * SENT_PAGE_SIZE + 1;

  return (
    <div className="mc-sent">
      <div className="mc-toolbar">
        <div className="chip-row" role="group" aria-label={s.filterLabel}>
          {SENT_FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              className={`pill-choice ${filter === f ? "selected" : ""}`}
              aria-pressed={filter === f}
              onClick={() => {
                setFilter(f);
                setPageNo(1);
              }}
            >
              {s.filters[f]}
            </button>
          ))}
        </div>
        {page && <span className="mc-muted mc-toolbar-end">{plural(page.total, s.countOne, s.count)}</span>}
      </div>

      {error?.key === key && <div className="alert err">{error.message}</div>}

      {!page ? (
        <SkeletonText lines={5} />
      ) : page.items.length === 0 ? (
        <div className="empty-note mc-empty">{filter === "all" ? s.emptyAll : s.empty}</div>
      ) : (
        <div className={`table-wrap mc-sent-table ${stale ? "mc-stale" : ""}`}>
          <table className="store-table">
            <thead>
              <tr>
                <th>{s.cols.sent}</th>
                <th>{s.cols.from}</th>
                <th>{s.cols.lead}</th>
                <th>{s.cols.step}</th>
                <th>{s.cols.subject}</th>
                <th className="mc-center">{s.cols.opened}</th>
                <th className="mc-center">{s.cols.clicked}</th>
                <th className="mc-center">{s.cols.replied}</th>
                <th>{s.cols.variant}</th>
                <th>{s.cols.status}</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((e) => (
                <tr key={e.logId}>
                  <td className="mc-nowrap mc-muted">{dateTime(e.sentAt)}</td>
                  {/* The truncating element sits inside the cell: display:block on a <td> takes it out of the table. */}
                  <td>
                    <span className="mc-truncate mc-mono" title={e.mailboxEmail ?? undefined}>
                      {e.mailboxEmail ?? "—"}
                    </span>
                  </td>
                  <td>
                    <span className="mc-truncate mc-mono" title={e.leadName || e.leadEmail}>
                      {e.leadEmail}
                    </span>
                  </td>
                  <td className="mc-nowrap">{stepLabel(e.stepPosition)}</td>
                  <td>
                    <span className="mc-truncate" title={e.subject || undefined}>
                      {e.subject || "—"}
                    </span>
                  </td>
                  <Mark on={e.opened} label={s.cols.opened} />
                  <Mark on={e.clicked} label={s.cols.clicked} />
                  <Mark on={e.replied} label={s.cols.replied} />
                  <td>{e.variantLabel ? <span className="badge badge-purple">{e.variantLabel}</span> : <span className="mc-muted">—</span>}</td>
                  <td>
                    <div className="mc-badges">
                      {e.leadStatus && e.leadStatus !== "active" && (
                        <span className={`badge ${enrollmentBadge(e.leadStatus)}`}>{(t.mailcrm.leadStatus as Record<string, string>)[e.leadStatus] ?? e.leadStatus}</span>
                      )}
                      {e.interest && <span className={`badge ${interestBadge(e.interest)}`}>{(t.mailcrm.leadInterest as Record<string, string>)[e.interest] ?? e.interest}</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {page && page.total > SENT_PAGE_SIZE && (
        <div className="mc-pager">
          <span className="mc-muted">{format(s.range, { first, last: Math.min(pageNo * SENT_PAGE_SIZE, page.total), total: page.total.toLocaleString("en-IN") })}</span>
          <button type="button" className="btn-ghost btn-small" disabled={pageNo <= 1} onClick={() => setPageNo(pageNo - 1)}>
            {t.mailcrm.common.previous}
          </button>
          <button type="button" className="btn-ghost btn-small" disabled={!page.hasMore} onClick={() => setPageNo(pageNo + 1)}>
            {t.mailcrm.common.next}
          </button>
        </div>
      )}
    </div>
  );
}

function Mark({ on, label }: { on: boolean; label: string }) {
  return (
    <td className="mc-center">
      {on ? (
        <span className="mc-yes" role="img" aria-label={label}>
          <Icon name="check" size={14} />
        </span>
      ) : (
        <span className="mc-muted" aria-hidden="true">
          —
        </span>
      )}
    </td>
  );
}
