import { t } from "@/i18n";
import type { DayTotals } from "./types";

/**
 * Analytics helpers shared by MailCRM → Analytics and a campaign's Analytics tab (Quickly's
 * Analytics.jsx and CampaignAnalyticsTab): the date presets, the zero-filled days the chart plots,
 * the rates, and the chart's zoom window.
 */

export const PRESET_KEYS = ["last7", "lastWeek", "last30", "lastMonth", "last90"] as const;
export type PresetKey = (typeof PRESET_KEYS)[number];
export type RangeChoice = PresetKey | "custom";

export interface DateRange {
  start: string;
  end: string;
}

/** "YYYY-MM-DD" of a date on the browser's calendar. */
export function localIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Today on MailCRM's clock: the browser's date moved by the development time offset (Settings → Dev). */
export function mailcrmToday(offsetDays: number, now: Date = new Date()): Date {
  const d = new Date(now);
  d.setDate(d.getDate() + offsetDays);
  return d;
}

/** Quickly's presets: the last 7 days, last week (Mon–Sun), the last 30 days, last month, the last 90 days. */
export function buildPresets(today: Date): Record<PresetKey, DateRange> {
  const shift = (days: number) => {
    const d = new Date(today);
    d.setDate(d.getDate() + days);
    return localIso(d);
  };
  const monday = (d: Date) => {
    const x = new Date(d);
    const day = x.getDay();
    x.setDate(x.getDate() - (day === 0 ? 6 : day - 1));
    return x;
  };
  const lastWeekEnd = monday(today);
  lastWeekEnd.setDate(lastWeekEnd.getDate() - 1);
  const todayIso = localIso(today);
  return {
    last7: { start: shift(-6), end: todayIso },
    lastWeek: { start: localIso(monday(lastWeekEnd)), end: localIso(lastWeekEnd) },
    last30: { start: shift(-29), end: todayIso },
    lastMonth: {
      start: localIso(new Date(today.getFullYear(), today.getMonth() - 1, 1)),
      end: localIso(new Date(today.getFullYear(), today.getMonth(), 0)),
    },
    last90: { start: shift(-89), end: todayIso },
  };
}

export function presetLabel(key: RangeChoice): string {
  return t.mailcrm.analytics.presets[key];
}

/** A calendar day after `iso`, by the calendar (no clock, so no daylight-saving surprises). */
function nextDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return next.toISOString().slice(0, 10);
}

const zero = (date: string): DayTotals => ({
  date,
  sent: 0,
  emailsOpened: 0,
  emailsClicked: 0,
  totalOpens: 0,
  uniqueOpens: 0,
  totalClicks: 0,
  uniqueClicks: 0,
  totalReplies: 0,
});

/** Every day from start to end, with zeros where nothing happened (the API returns active days only). */
export function fillDays(rows: DayTotals[], range: DateRange, maxDays = 3660): DayTotals[] {
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const out: DayTotals[] = [];
  for (let day = range.start; day <= range.end && out.length < maxDays; day = nextDay(day)) out.push(byDate.get(day) ?? zero(day));
  return out;
}

export function sumDays(days: DayTotals[]): Omit<DayTotals, "date"> {
  const s = { sent: 0, emailsOpened: 0, emailsClicked: 0, totalOpens: 0, uniqueOpens: 0, totalClicks: 0, uniqueClicks: 0, totalReplies: 0 };
  for (const d of days) {
    s.sent += d.sent;
    s.emailsOpened += d.emailsOpened;
    s.emailsClicked += d.emailsClicked;
    s.totalOpens += d.totalOpens;
    s.uniqueOpens += d.uniqueOpens;
    s.totalClicks += d.totalClicks;
    s.uniqueClicks += d.uniqueClicks;
    s.totalReplies += d.totalReplies;
  }
  return s;
}

/** Quickly's whole-percent rate against emails sent: 0 when nothing was sent. */
export function ratePct(n: number, sent: number): number {
  return sent > 0 ? Math.round((n / sent) * 100) : 0;
}

/** The days the chart shows, as indexes into the full range. */
export interface ZoomWindow {
  start: number;
  end: number;
}

export const MIN_ZOOM_DAYS = 3;

/**
 * Quickly's wheel zoom: in by a quarter, out by a third, around the day under the pointer (or the
 * middle), never fewer than 3 days, never past either end.
 */
export function zoomWindow(prev: ZoomWindow, length: number, zoomIn: boolean, pivot?: number | null): ZoomWindow {
  if (length <= MIN_ZOOM_DAYS - 1) return { start: 0, end: Math.max(0, length - 1) };
  const size = prev.end - prev.start + 1;
  const at = pivot ?? Math.floor((prev.start + prev.end) / 2);
  const nextSize = Math.max(MIN_ZOOM_DAYS, Math.min(length, Math.round(size * (zoomIn ? 0.75 : 1.35))));
  const ratio = size > 1 ? (at - prev.start) / (size - 1) : 0.5;
  let start = Math.round(at - ratio * (nextSize - 1));
  let end = start + nextSize - 1;
  if (start < 0) {
    start = 0;
    end = nextSize - 1;
  }
  if (end >= length) {
    end = length - 1;
    start = Math.max(0, length - nextSize);
  }
  return { start, end };
}
