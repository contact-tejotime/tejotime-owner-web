"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { t, format, plural } from "@/i18n";
import KpiCard from "@/components/KpiCard";
import { Icon } from "@/components/icons";
import Skeleton, { SkeletonText } from "@/components/ui/skeletons/Skeleton";
import { CardSkeleton, ChartCardSkeleton, KpiGridSkeleton } from "@/components/ui/skeletons/CardSkeletons";
import { McActivityChart } from "@/components/charts/lazy";
import { mcFetch, errorMessage } from "./mc-api";
import { useInBrowser } from "./hooks";
import { browserTimeZone, dayHeading } from "./campaign-utils";
import { buildPresets, fillDays, mailcrmToday, ratePct, sumDays, type DateRange, type RangeChoice } from "./analytics-utils";
import { CampaignPicker, RangePicker } from "./AnalyticsControls";
import type { CampaignOption, DayTotals, LeaderboardPage, LeaderboardSort } from "./types";

const PAGE_SIZE = 50;
const SORTS: LeaderboardSort[] = ["sent", "replies", "clicks", "name"];

/**
 * MailCRM → Analytics (Quickly's Analytics page): the totals, the daily chart and the campaign
 * table for a date range, across every campaign or the ones picked. Days are the browser's days,
 * and "today" follows the development time offset, so the dates wait for the browser.
 */
export default function AnalyticsView({ timeOffsetDays }: { timeOffsetDays: number }) {
  const inBrowser = useInBrowser();
  if (!inBrowser) return <AnalyticsSkeleton />;
  return <AnalyticsBody timeOffsetDays={timeOffsetDays} />;
}

export function AnalyticsSkeleton() {
  return (
    <>
      <Skeleton height={36} radius={8} style={{ marginBottom: 14 }} />
      <KpiGridSkeleton count={3} />
      <ChartCardSkeleton />
      <CardSkeleton lines={6} />
    </>
  );
}

function AnalyticsBody({ timeOffsetDays }: { timeOffsetDays: number }) {
  const a = t.mailcrm.analytics;
  const [presets] = useState(() => buildPresets(mailcrmToday(timeOffsetDays)));
  const [choice, setChoice] = useState<RangeChoice>("last7");
  const [range, setRange] = useState<DateRange>(presets.last7);
  const [picked, setPicked] = useState<CampaignOption[]>([]);
  const [tz] = useState(() => browserTimeZone() ?? undefined);

  const idsKey = picked.map((c) => c.id).join(",");
  const filterKey = `${range.start}|${range.end}|${tz ?? ""}|${idsKey}`;

  // ---- Totals and the chart ----
  const [summary, setSummary] = useState<{ key: string; range: DateRange; rows: DayTotals[] } | null>(null);
  const [summaryError, setSummaryError] = useState<{ key: string; message: string } | null>(null);
  useEffect(() => {
    let gone = false;
    const asked = { start: range.start, end: range.end };
    mcFetch<DayTotals[]>("analytics/summary", { query: { startDate: asked.start, endDate: asked.end, tz, campaignId: idsKey || undefined } })
      .then((rows) => {
        if (!gone) setSummary({ key: filterKey, range: asked, rows });
      })
      .catch((e) => {
        if (!gone) setSummaryError({ key: filterKey, message: errorMessage(e) });
      });
    return () => {
      gone = true;
    };
  }, [range.start, range.end, tz, idsKey, filterKey]);

  // While new figures load, the previous ones stay on screen, dimmed, rather than a blank chart.
  const days = useMemo(() => (summary ? fillDays(summary.rows, summary.range) : []), [summary]);
  const totals = sumDays(days);
  const stale = summary?.key !== filterKey;

  // ---- The campaign table ----
  const [sort, setSort] = useState<LeaderboardSort>("sent");
  const [pageNo, setPageNo] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const h = setTimeout(() => {
      setSearch(searchInput.trim());
      setPageNo(1);
    }, 250);
    return () => clearTimeout(h);
  }, [searchInput]);

  const boardKey = `${filterKey}|${sort}|${pageNo}|${search}`;
  const [board, setBoard] = useState<{ key: string; page: LeaderboardPage } | null>(null);
  const [boardError, setBoardError] = useState<{ key: string; message: string } | null>(null);
  useEffect(() => {
    let gone = false;
    mcFetch<LeaderboardPage>("analytics/campaigns", {
      query: { startDate: range.start, endDate: range.end, tz, campaignId: idsKey || undefined, sort, page: pageNo, pageSize: PAGE_SIZE, search: search || undefined },
    })
      .then((page) => {
        if (!gone) setBoard({ key: boardKey, page });
      })
      .catch((e) => {
        if (!gone) setBoardError({ key: boardKey, message: errorMessage(e) });
      });
    return () => {
      gone = true;
    };
  }, [range.start, range.end, tz, idsKey, sort, pageNo, search, boardKey]);

  const lastPage = Math.max(1, Math.ceil((board?.page.total ?? 0) / PAGE_SIZE));

  return (
    <div className="mc-analytics">
      <div className="mc-filter-row">
        <RangePicker
          presets={presets}
          choice={choice}
          range={range}
          onChange={(c, r) => {
            setChoice(c);
            setRange(r);
            setPageNo(1);
          }}
        />
        <CampaignPicker
          selected={picked}
          onChange={(next) => {
            setPicked(next);
            setPageNo(1);
          }}
        />
      </div>

      {summaryError?.key === filterKey && <div className="alert err">{summaryError.message}</div>}

      {summary ? (
        <div className={`kpi-grid mc-kpis ${stale ? "mc-stale" : ""}`}>
          <KpiCard label={a.kpis.sent} value={totals.sent.toLocaleString("en-IN")} sub={format(a.kpis.sentSub, { from: dayHeading(summary.range.start), to: dayHeading(summary.range.end) })} />
          <KpiCard label={a.kpis.replyRate} value={`${ratePct(totals.totalReplies, totals.sent)}%`} sub={plural(totals.totalReplies, a.kpis.repliesOne, a.kpis.replies)} />
          <KpiCard label={a.kpis.clickRate} value={`${ratePct(totals.emailsClicked, totals.sent)}%`} sub={plural(totals.emailsClicked, a.kpis.clicksOne, a.kpis.clicks)} />
        </div>
      ) : (
        <KpiGridSkeleton count={3} />
      )}

      <section className={`chart-card mc-chart-card ${stale && summary ? "mc-stale" : ""}`}>
        <h2>{a.chartTitle}</h2>
        {summary ? <McActivityChart data={days} rangeKey={summary.key} /> : <Skeleton height={260} radius={10} />}
      </section>

      <section className="section">
        <div className="mc-toolbar">
          <h2 className="mc-section-title">{a.board.title}</h2>
          <div className="mc-toolbar-end">
            <div className="search-box">
              <Icon name="search" size={14} />
              <input type="search" value={searchInput} onChange={(e) => setSearchInput(e.target.value)} placeholder={a.board.search} aria-label={a.board.search} />
            </div>
            <label className="mc-inline-field">
              <span>{a.board.sortLabel}</span>
              <select
                value={sort}
                onChange={(e) => {
                  setSort(e.target.value as LeaderboardSort);
                  setPageNo(1);
                }}
              >
                {SORTS.map((s) => (
                  <option key={s} value={s}>
                    {a.board.sort[s]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
        {boardError?.key === boardKey && <div className="alert err">{boardError.message}</div>}
        {!board ? (
          <SkeletonText lines={5} />
        ) : board.page.items.length === 0 ? (
          <div className="empty-note mc-empty">{search ? a.board.noMatch : a.board.empty}</div>
        ) : (
          <div className={`table-wrap ${board.key !== boardKey ? "mc-stale" : ""}`}>
            <table className="store-table mc-board">
              <thead>
                <tr>
                  <th>{a.board.cols.campaign}</th>
                  <th className="mc-num">{a.board.cols.leads}</th>
                  <th className="mc-num">{a.board.cols.sent}</th>
                  <th className="mc-num">{a.board.cols.pending}</th>
                  <th>{a.board.cols.progress}</th>
                  <th className="mc-num">{a.board.cols.replies}</th>
                  <th>{a.board.cols.replyRate}</th>
                  <th className="mc-num">{a.board.cols.openRate}</th>
                  <th className="mc-num">{a.board.cols.clickRate}</th>
                </tr>
              </thead>
              <tbody>
                {board.page.items.map((r) => {
                  const denom = r.allTimeSent + r.pending;
                  const progress = denom > 0 ? Math.round((r.allTimeSent / denom) * 100) : 0;
                  const replyRate = ratePct(r.replies, r.sent);
                  return (
                    <tr key={r.campaignId}>
                      <td className="nm">
                        <Link href={`/mailcrm/campaigns/${r.campaignId}?tab=analytics`}>{r.campaignName}</Link>
                      </td>
                      <td className="mc-num">{r.leads.toLocaleString("en-IN")}</td>
                      <td className="mc-num">{r.sent.toLocaleString("en-IN")}</td>
                      <td className="mc-num">{r.pending.toLocaleString("en-IN")}</td>
                      <td className="mc-bar-cell">
                        <div className="progress" aria-hidden="true">
                          <div className="progress-fill" style={{ width: `${progress}%` }} />
                        </div>
                        <span>{progress}%</span>
                      </td>
                      <td className="mc-num">{r.replies.toLocaleString("en-IN")}</td>
                      <td className="mc-bar-cell">
                        <div className="progress" aria-hidden="true">
                          <div className="progress-fill mc-fill-replies" style={{ width: `${Math.min(100, replyRate)}%` }} />
                        </div>
                        <span>{replyRate}%</span>
                      </td>
                      <td className="mc-num">{ratePct(r.emailsOpened, r.sent)}%</td>
                      <td className="mc-num">{ratePct(r.emailsClicked, r.sent)}%</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {board && board.page.total > PAGE_SIZE && (
          <div className="mc-pager">
            <button type="button" className="btn-ghost btn-small" disabled={pageNo <= 1} onClick={() => setPageNo(pageNo - 1)}>
              {t.mailcrm.common.previous}
            </button>
            <span>{format(t.mailcrm.common.pageOf, { page: pageNo, pages: lastPage })}</span>
            <button type="button" className="btn-ghost btn-small" disabled={pageNo >= lastPage} onClick={() => setPageNo(pageNo + 1)}>
              {t.mailcrm.common.next}
            </button>
            <span className="mc-muted">{plural(board.page.total, a.board.countOne, a.board.count)}</span>
          </div>
        )}
      </section>
    </div>
  );
}
