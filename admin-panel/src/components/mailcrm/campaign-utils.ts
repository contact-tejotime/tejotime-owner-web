import { t, format, plural } from "@/i18n";
import type { Campaign, CampaignInput } from "./types";

/** A campaign's tabs, in order (the page reads ?tab=). */
export const CAMPAIGN_TABS = ["analytics", "sequences", "leads", "batches", "queue", "settings"] as const;
export type CampaignTab = (typeof CAMPAIGN_TABS)[number];

/** 0 = Monday … 6 = Sunday, the backend's numbering. */
export const DAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

export function dayLabel(d: number): string {
  return t.mailcrm.campaigns.days[DAY_KEYS[d]];
}

/** "Mon–Fri", "Mon, Wed, Fri", "Every day". */
export function daysSummary(days: number[]): string {
  const s = [...days].sort((a, b) => a - b);
  if (s.length === 7) return t.mailcrm.campaigns.everyDay;
  const run = s.length > 2 && s.every((d, i) => i === 0 || d === s[i - 1] + 1);
  if (run) return `${dayLabel(s[0])}–${dayLabel(s[s.length - 1])}`;
  return s.map(dayLabel).join(", ");
}

/**
 * Quickly's defaults for a new campaign: Mon–Fri 09:00–17:00, stop on reply, tracking off. Unlike
 * Quickly it starts paused, i.e. not started (owner, 2026-12-11): leads added while it is being
 * written are not queued, and nothing is sent until Start.
 */
export function newCampaignDraft(): CampaignInput {
  return {
    name: "",
    mailboxIds: [],
    sendingDays: [0, 1, 2, 3, 4],
    sendingHoursStart: "09:00",
    sendingHoursEnd: "17:00",
    timezone: browserTimeZone(),
    stopOnReply: true,
    paused: true,
    priority: 0,
    trackOpens: false,
    trackClicks: false,
    addUnsubscribeHeader: true,
    addOneClickUnsubscribe: true,
    sendFirstAsText: false,
    sendAllAsText: false,
    customSequenceMode: "wait_for_all",
    batchSize: DEFAULT_BATCH_SIZE,
    batchAuto: true,
  };
}

/** The backend's default and limit (backend batch-schedule.ts). */
export const DEFAULT_BATCH_SIZE = 500;
export const MAX_BATCH_SIZE = 10_000;

export function campaignToInput(c: Campaign): CampaignInput {
  return {
    name: c.name,
    mailboxIds: [...c.mailboxIds],
    sendingDays: [...c.sendingDays],
    sendingHoursStart: c.sendingHoursStart,
    sendingHoursEnd: c.sendingHoursEnd,
    timezone: c.timezone,
    stopOnReply: c.stopOnReply,
    paused: c.paused,
    priority: c.priority,
    trackOpens: c.trackOpens,
    trackClicks: c.trackClicks,
    addUnsubscribeHeader: c.addUnsubscribeHeader,
    addOneClickUnsubscribe: c.addOneClickUnsubscribe,
    sendFirstAsText: c.sendFirstAsText,
    sendAllAsText: c.sendAllAsText,
    customSequenceMode: c.customSequenceMode,
    batchSize: c.batchSize,
    batchAuto: c.batchAuto,
  };
}

export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** "UTC+05:30" for a zone, now. */
export function utcOffset(zone: string, at = new Date()): string {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    if (!part || part === "GMT") return "UTC+00:00";
    return part.replace("GMT", "UTC");
  } catch {
    return "";
  }
}

let zoneCache: string[] | null = null;

/** Every IANA zone the browser knows, UTC first. */
export function allTimeZones(): string[] {
  if (zoneCache) return zoneCache;
  let zones: string[] = [];
  try {
    zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    zones = [];
  }
  zoneCache = ["UTC", ...zones.filter((z) => z !== "UTC")];
  return zoneCache;
}

/** At most `limit` zones whose name or offset contains the search, as Quickly's picker did. */
export function searchTimeZones(q: string, limit = 100): { zone: string; offset: string }[] {
  const needle = q.trim().toLowerCase().replace(/\s+/g, "_");
  const out: { zone: string; offset: string }[] = [];
  for (const zone of allTimeZones()) {
    const offset = utcOffset(zone);
    if (!needle || zone.toLowerCase().includes(needle) || offset.toLowerCase().includes(needle)) out.push({ zone, offset });
    if (out.length >= limit) break;
  }
  return out;
}

export type CampaignState = "notStarted" | "paused" | "completed" | "needsWriting" | "draft" | "active";

/**
 * Not started: paused and nothing ever sent (owner, 2026-12-11). A new campaign is created paused,
 * and Start is the same change as Resume (`paused: false`), which queues its leads. A campaign
 * paused before its first email reads "Not started" too, which is what it is.
 */
export const notStarted = (c: Campaign): boolean => c.paused && c.stats.emailsSent === 0;

/**
 * The list's status, by Quickly's rules plus Not started: Not started; Paused; Completed (nothing
 * left queued, something sent); Needs writing (every lead still waits for a custom email); Draft (no
 * lead the queue can send to); else Active.
 *
 * Fix: Quickly tests `totalLeads === needsCustomEmail`, but `totalLeads` counts only leads the
 * queue can send to (active or contacted), never one waiting for a custom email. So "Needs
 * writing" showed only when two unrelated counts happened to match, and a campaign whose leads
 * all wait for writing read "Draft".
 */
export function campaignState(c: Campaign): CampaignState {
  const s = c.stats;
  if (notStarted(c)) return "notStarted";
  if (c.paused) return "paused";
  if (s.scheduled === 0 && s.emailsSent > 0) return "completed";
  if (s.needsCustomEmail > 0 && s.totalLeads === 0) return "needsWriting";
  if (s.totalLeads === 0) return "draft";
  return "active";
}

export const STATE_BADGE: Record<CampaignState, string> = {
  notStarted: "badge-inactive",
  paused: "badge-amber",
  completed: "badge-blue",
  needsWriting: "badge-purple",
  draft: "badge-inactive",
  active: "badge-active",
};

export function stateLabel(s: CampaignState): string {
  return t.mailcrm.campaigns.state[s];
}

/**
 * The progress bar's fill and its caption. Pausing clears the queue, so a paused campaign is
 * measured against its leads instead of sent ÷ (sent + queued), which would read 100%.
 */
export function progressOf(c: Campaign): { fraction: number; caption: string } {
  const s = c.stats;
  const p = t.mailcrm.campaigns.progress;
  const state = campaignState(c);
  if (state === "notStarted") return { fraction: 0, caption: plural(s.totalLeads, p.notStartedOne, p.notStarted) };
  if (state === "paused") {
    return {
      fraction: s.totalLeads ? Math.min(1, s.emailsSent / s.totalLeads) : 0,
      caption: plural(s.totalLeads, p.pausedOne, p.paused, { sent: s.emailsSent }),
    };
  }
  if (state === "completed") return { fraction: 1, caption: format(p.complete, { sent: s.emailsSent }) };
  const denom = s.emailsSent + s.scheduled;
  const fraction = denom ? s.emailsSent / denom : 0;
  return { fraction, caption: format(p.running, { sent: s.emailsSent, total: denom, pct: Math.round(fraction * 100) }) };
}

/** "3 replied · 1 bounced · 2 unsub · 4 needs custom", under the bar. */
export function reasonLine(c: Campaign): string {
  const s = c.stats;
  const p = t.mailcrm.campaigns.progress;
  const parts: string[] = [];
  if (s.replies) parts.push(format(p.replied, { n: s.replies }));
  if (s.bounced) parts.push(format(p.bounced, { n: s.bounced }));
  if (s.unsubscribed) parts.push(format(p.unsubscribed, { n: s.unsubscribed }));
  if (s.needsCustomEmail) parts.push(format(p.needsCustom, { n: s.needsCustomEmail }));
  return parts.join(" · ");
}

export function percent(fraction: number): string {
  return `${Math.round(fraction * 1000) / 10}%`;
}

/** "Step 1", with the backend's 0-based position. */
export function stepLabel(position: number): string {
  return format(t.mailcrm.sequences.stepN, { n: position + 1 });
}

/** A date key "YYYY-MM-DD" as "Wed, 4 Mar 2026". */
export function dayHeading(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** Today's and tomorrow's date keys in `zone`, for the Today / Tomorrow tags. */
export function todayKeys(zone: string): { today: string; tomorrow: string } {
  const key = (d: Date) => {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
    } catch {
      return d.toISOString().slice(0, 10);
    }
  };
  const now = new Date();
  return { today: key(now), tomorrow: key(new Date(now.getTime() + 86_400_000)) };
}

/** "1:05 pm" in `zone`. */
export function timeIn(iso: string, zone: string): string {
  const opts: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit", hour12: true };
  try {
    return new Date(iso).toLocaleTimeString("en-IN", { ...opts, timeZone: zone });
  } catch {
    return new Date(iso).toLocaleTimeString("en-IN", opts);
  }
}

/** Group rows by a date key, keeping their order. */
export function groupByDate<T>(rows: T[], key: (r: T) => string): { date: string; rows: T[] }[] {
  const out: { date: string; rows: T[] }[] = [];
  for (const r of rows) {
    const d = key(r);
    const last = out[out.length - 1];
    if (last && last.date === d) last.rows.push(r);
    else out.push({ date: d, rows: [r] });
  }
  return out;
}

/** A body that looks like HTML (Quickly's check when a step's format is "auto"). */
export function looksLikeHtml(s: string): boolean {
  return /<\/?[a-z][\s\S]*?>/i.test(s);
}

/**
 * A full HTML document for a sandboxed preview iframe. Plain text is escaped and kept as written.
 * Nothing inside can run: the iframe has an empty sandbox.
 */
export function previewDocument(body: string, isHtml: boolean): string {
  const content = isHtml
    ? body
    : `<pre style="white-space:pre-wrap;font:14px/1.55 -apple-system,Segoe UI,Roboto,sans-serif;margin:0">${escapeHtml(body)}</pre>`;
  return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:16px;font:14px/1.55 -apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;word-wrap:break-word}img{max-width:100%}</style></head><body>${content}</body></html>`;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---- Badge colours shared by the campaign Leads tab, the Leads page, the lead page and the Unibox ----

/** An enrollment status: active green, contacted blue, bounced and wrong person red. */
export function enrollmentBadge(s: string): string {
  if (s === "active") return "badge-active";
  if (s === "contacted" || s === "replied") return "badge-blue";
  if (s === "bounced" || s === "wrong_person" || s === "invalid") return "badge-red";
  if (s === "unsubscribed") return "badge-amber";
  if (s === "needs_custom_email") return "badge-purple";
  return "badge-inactive";
}

/** A reply's interest label. */
export function interestBadge(s: string): string {
  if (s === "interested") return "badge-active";
  if (s === "not_interested") return "badge-red";
  if (s === "out_of_office") return "badge-amber";
  return "badge-inactive";
}

/** Quickly's provider colours: Google blue, Microsoft orange, unknown grey, anything else purple. */
export function providerBadge(provider: string): string {
  if (provider === "Google Workspace") return "badge-blue";
  if (provider === "Office 365") return "badge-amber";
  if (provider === "Unknown") return "badge-inactive";
  return "badge-purple";
}
