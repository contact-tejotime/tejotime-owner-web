import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * WACRM Campaigns — the rules, pure (docs/wacrm.md "Campaigns"). No DB, no env, no clock of its
 * own: every function takes `now`, so tests/unit/wacrm-campaign.test.ts pins each rule.
 *
 * A campaign is one approved template to many stores, split into batches of N and sent a batch
 * at a time, so a sender's daily limit is never blown in one go. These are the decisions that
 * must not drift between the wizard, the send, the retry and the daily sweep:
 *   - how stores split into batches (splitBatches; the admin panel's preview mirrors it,
 *     admin-panel/src/wacrm/lib/campaign-batches.ts, checked by `npm run test:wacrm-campaigns`);
 *   - who is left out (campaignExclusions);
 *   - how much of the daily cap is left (dailyQuota / pickWithinQuota);
 *   - when a send re-uses the header file an earlier send uploaded (reusableHeader);
 *   - which failures may be retried, and when (retryVerdict);
 *   - each batch's date and time (defaultSchedule / extendSchedule / rescheduleFrom, 0059);
 *   - what a batch's status reads as (batchStatus).
 */

// ---- Batches -----------------------------------------------------------------------------------

/** Most stores in one campaign, like a broadcast (broadcasts.service.ts MAX_STORES). */
export const MAX_CAMPAIGN_STORES = 5000;

/**
 * The sizes of the batches `total` stores split into: full batches of `size`, then the rest.
 * 1,100 at 200 → [200, 200, 200, 200, 200, 100]. No stores → no batches.
 */
export function splitBatches(total: number, size: number): number[] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('The batch size must be a whole number of at least 1.');
  const n = Math.max(0, Math.floor(total));
  const out: number[] = [];
  for (let left = n; left > 0; left -= size) out.push(Math.min(size, left));
  return out;
}

/**
 * Days the batches take at one batch a day (the default schedule, 0059), a batch bigger than the
 * daily cap spread over as many days as it needs (the sweep tops it up as the 24 hours roll).
 */
export function estimatedDays(batches: readonly number[], dailyCap: number): number {
  const cap = Math.max(1, Math.floor(dailyCap));
  return batches.reduce((days, b) => days + Math.max(1, Math.ceil(b / cap)), 0);
}

// ---- Who is left out ---------------------------------------------------------------------------

/**
 * Why a store is left out of a campaign. The first five are WhatsApp Messaging's own
 * (whatsapp-marketing/audience.ts, judged before this); `already_received` is the campaign's own:
 * the store already got THIS template (sent, delivered, read or replied), by WhatsApp Messaging, a
 * broadcast, an earlier campaign or the inbox.
 */
export type CampaignExclusion = 'opted_out' | 'invalid' | 'other_country' | 'duplicate' | 'demo' | 'already_received';
export const CAMPAIGN_EXCLUSIONS: readonly CampaignExclusion[] = [
  'opted_out',
  'invalid',
  'duplicate',
  'other_country',
  'already_received',
  'demo',
];

export function emptyExclusionCounts(): Record<CampaignExclusion, number> {
  return { opted_out: 0, invalid: 0, duplicate: 0, other_country: 0, already_received: 0, demo: 0 };
}

/**
 * The stores a campaign keeps, in order, and why each of the rest is left out. A store already
 * judged out (opted out, invalid, duplicate…) keeps that reason; "already received" applies only
 * to stores that could otherwise be messaged, and only with the toggle on (the default).
 */
export function campaignExclusions(
  judged: readonly { id: string; exclusion: string | null }[],
  alreadyReceived: ReadonlySet<string>,
  skipAlreadyReceived: boolean,
): { included: string[]; reasons: Map<string, CampaignExclusion>; counts: Record<CampaignExclusion, number> } {
  const included: string[] = [];
  const reasons = new Map<string, CampaignExclusion>();
  const counts = emptyExclusionCounts();
  for (const j of judged) {
    let reason = (j.exclusion as CampaignExclusion | null) ?? null;
    if (!reason && skipAlreadyReceived && alreadyReceived.has(j.id)) reason = 'already_received';
    if (reason) {
      reasons.set(j.id, reason);
      counts[reason] += 1;
    } else {
      included.push(j.id);
    }
  }
  return { included, reasons, counts };
}

// ---- The daily cap -----------------------------------------------------------------------------

/**
 * What is left of the daily cap for a batch. Meta's limit counts UNIQUE numbers reached by a
 * template in a rolling 24 hours (a failed message reaches nobody: recentPhones), so a number
 * already reached in that window costs nothing more: only the batch's NEW numbers are `needed`.
 */
export function dailyQuota(
  cap: number,
  recentPhones: ReadonlySet<string>,
  batchPhones: readonly string[],
): { cap: number; used: number; remaining: number; needed: number; fits: boolean } {
  const used = recentPhones.size;
  const remaining = Math.max(0, cap - used);
  const fresh = new Set(batchPhones.filter((p) => !recentPhones.has(p)));
  return { cap, used, remaining, needed: fresh.size, fits: fresh.size <= remaining };
}

/**
 * "Send only N now": the recipients, in order, whose new numbers fit in `allowance`. A number
 * already sent to in the window (or earlier in this pick) rides free, so it is taken even after
 * the allowance runs out.
 */
export function pickWithinQuota<T extends { phone: string }>(items: readonly T[], recentPhones: ReadonlySet<string>, allowance: number): T[] {
  const out: T[] = [];
  const taken = new Set<string>();
  let fresh = 0;
  for (const it of items) {
    if (recentPhones.has(it.phone) || taken.has(it.phone)) {
      out.push(it);
      continue;
    }
    if (fresh >= allowance) continue;
    fresh += 1;
    taken.add(it.phone);
    out.push(it);
  }
  return out;
}

// ---- The header file ---------------------------------------------------------------------------

/**
 * How long a campaign re-uses the media id that its last send uploaded to Meta. Meta keeps an
 * uploaded file for 30 days. The margin covers a batch still being sent, or retried, days after it
 * was queued, because every message carries the id from its batch.
 */
export const HEADER_REUSE_DAYS = 25;

/** The media id in a sent message's header (buildSendComponents' shape), if the header is a `kind`. */
export function headerMediaIdOf(components: unknown, kind: 'image' | 'video' | 'document'): string | null {
  if (!Array.isArray(components)) return null;
  const header = components.find((c) => (c as { type?: unknown } | null)?.type === 'header') as
    | { parameters?: { type?: unknown; [k: string]: unknown }[] }
    | undefined;
  const param = header?.parameters?.[0];
  if (!param || param.type !== kind) return null;
  const id = (param[kind] as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' && id ? id : null;
}

/**
 * The media id to send this campaign's header with, without uploading the file again, or null for a
 * fresh upload. Reused while the last send's upload is under HEADER_REUSE_DAYS old and was the same
 * file:
 *   - `wantKey` is the key of the file this send would upload, when it is our own: the campaign's
 *     file (fixed at creation), or its template's sample, which an edit can replace. Compared with
 *     the key the last send recorded.
 *   - `wantKey` null means a public link. The campaign keeps its link for good, and each upload
 *     copies it under a new key, so there is nothing to compare: any upload of this campaign's was it.
 * Each upload is a call that can fail: on 2026-12-14 Meta refused every upload from our number with
 * HTTP 500 #131000, and Send now failed while the file Batch 1 had uploaded was still on Meta.
 */
export function reusableHeader(
  last: { sentAt: Date; key: string | null; mediaId: string | null } | null,
  wantKey: string | null,
  now: Date,
): string | null {
  if (!last?.mediaId) return null;
  if (now.getTime() - last.sentAt.getTime() >= HEADER_REUSE_DAYS * 24 * 60 * 60 * 1000) return null;
  if (wantKey !== null && last.key !== wantKey) return null;
  return last.mediaId;
}

// ---- Retrying a failure ------------------------------------------------------------------------

/** Sends queued for one store in one campaign, at most (the first send counts). */
export const MAX_CAMPAIGN_ATTEMPTS = 3;
/** How long Meta's 131026 and 131049 must be left before a retry. */
export const RETRY_WAIT_MS = 24 * 60 * 60 * 1000;

/** Meta codes that are about the number: no retry; mark it invalid or edit the contact instead. */
const NUMBER_CODES: ReadonlySet<string> = new Set(['133010', '131021', '100']);
/**
 * Codes about the template or its values ("bad parameters"): the same message would fail again,
 * so no retry. Fixed in the template or the store's details, then sent in a new campaign.
 */
const TEMPLATE_CODES: ReadonlySet<string> = new Set([
  '132000',
  '132001',
  '132005',
  '132007',
  '132012',
  '132015',
  '132016',
  '131008',
  '131009',
]);
/** Meta's throttling: the sender already put these back in the queue (up to 3 tries, 30 s apart). */
const THROTTLE_CODES: ReadonlySet<string> = new Set(['130429', '131056']);
/**
 * Ours: the send may have reached Meta before it broke, so it is never resent without asking, and
 * the daily limit still counts its number (campaigns.service.ts recentPhones).
 */
export const MAYBE_DELIVERED_CODES: ReadonlySet<string> = new Set(['network', 'interrupted']);

export type RetryReason =
  | 'not_failed'
  | 'delivered'
  | 'max_attempts'
  | 'undeliverable'
  | 'wait_24h'
  | 'quality'
  | 'bad_number'
  | 'bad_template'
  | 'opted_out'
  | 'maybe_delivered'
  | 'throttled'
  | 'retryable';

export interface RetryVerdict {
  /** now: may be retried; after: from `at`; never: not in this campaign. */
  kind: 'now' | 'after' | 'never';
  at?: Date;
  reason: RetryReason;
  /** Part of "Retry all retryable". 131048 and a send that may have arrived are only retried one by one. */
  inRetryAll: boolean;
  /** What the page offers instead of (or as well as) a retry. */
  action?: 'mark_invalid' | 'check_quality' | 'fix_template';
  /** The failure is final: the store is Undeliverable in this campaign (131026 twice). */
  undeliverable?: boolean;
}

export interface RetryInput {
  /** wacrm_campaign_recipient.state */
  state: string;
  /** The current whatsapp_message's status (null before a first send). */
  messageStatus: string | null;
  errorCode: string | null;
  failedAt: Date | null;
  /** Sends queued so far for this store in this campaign. */
  attempts: number;
  /** The current message reached the store (delivered, read or replied) at some point. */
  everDelivered: boolean;
  /** How many of this store's messages in this campaign failed with 131026, this one included. */
  undeliverableFailures: number;
}

/**
 * May this store's failure be sent again, and when? The rules (docs/wacrm.md "Campaigns"):
 *   - never a store that was delivered, and never more than 3 sends per store per campaign;
 *   - 131026 (undeliverable): one retry once 24 h have passed; a second 131026 is final;
 *   - 131049 (Meta's per-person marketing limit): only after at least 24 h;
 *   - 131048 (spam rate limit): never automatically; the page asks to check quality, and the row
 *     can still be retried on its own, but not with "Retry all retryable";
 *   - 130429 / 131056 (throughput): the sender already retried them; what still failed is retryable;
 *   - a bad number, a bad template value, or a store that stopped our marketing: no retry;
 *   - network / interrupted: the message may have arrived, so only one by one;
 *   - anything else: retryable now.
 * Retries are manual (client 2026-12-11): this only says which ones the page may offer.
 */
export function retryVerdict(r: RetryInput, now: Date): RetryVerdict {
  if (r.state === 'undeliverable') return { kind: 'never', reason: 'undeliverable', inRetryAll: false, undeliverable: true };
  if (r.state !== 'sent' || r.messageStatus !== 'failed') return { kind: 'never', reason: 'not_failed', inRetryAll: false };
  if (r.everDelivered) return { kind: 'never', reason: 'delivered', inRetryAll: false };
  const code = r.errorCode ?? 'unknown';

  if (code === '131026' && r.undeliverableFailures >= 2) {
    return { kind: 'never', reason: 'undeliverable', inRetryAll: false, undeliverable: true };
  }
  if (r.attempts >= MAX_CAMPAIGN_ATTEMPTS) return { kind: 'never', reason: 'max_attempts', inRetryAll: false };
  if (code === '131050') return { kind: 'never', reason: 'opted_out', inRetryAll: false };
  if (NUMBER_CODES.has(code)) return { kind: 'never', reason: 'bad_number', inRetryAll: false, action: 'mark_invalid' };
  if (TEMPLATE_CODES.has(code)) return { kind: 'never', reason: 'bad_template', inRetryAll: false, action: 'fix_template' };

  if (code === '131026' || code === '131049') {
    const at = new Date((r.failedAt ?? now).getTime() + RETRY_WAIT_MS);
    if (now.getTime() < at.getTime()) {
      return { kind: 'after', at, reason: 'wait_24h', inRetryAll: true, ...(code === '131026' ? { action: 'mark_invalid' as const } : {}) };
    }
    return { kind: 'now', reason: 'retryable', inRetryAll: true, ...(code === '131026' ? { action: 'mark_invalid' as const } : {}) };
  }
  if (code === '131048') return { kind: 'now', reason: 'quality', inRetryAll: false, action: 'check_quality' };
  if (MAYBE_DELIVERED_CODES.has(code)) return { kind: 'now', reason: 'maybe_delivered', inRetryAll: false };
  if (THROTTLE_CODES.has(code)) return { kind: 'now', reason: 'throttled', inRetryAll: true };
  return { kind: 'now', reason: 'retryable', inRetryAll: true };
}

// ---- The schedule ------------------------------------------------------------------------------
//
// Each batch has its own date and time (client, 2026-12-11; 0059): by default 10:00 in the
// campaign's time zone, Batch 1 today (tomorrow once 10:00 has passed), then a day apart. A batch
// with no time is sent by hand. Times are written as a local calendar date and a time of day, so
// 10:00 stays 10:00 across a daylight-saving change. The admin panel's wizard makes its defaults
// with a hand copy of these (admin-panel/src/wacrm/lib/campaign-schedule.ts), checked against them
// by `npm run test:wacrm-campaigns`.

/** A batch's default time of day. */
export const DEFAULT_BATCH_TIME = '10:00';

/** When a batch goes: a local calendar date ('YYYY-MM-DD') and time ('HH:MM') in the campaign's zone. */
export interface BatchSlot {
  date: string;
  time: string;
}

/** A batch's entry in a schedule: its slot, or null = by hand ("Send now"). */
export type ScheduleEntry = BatchSlot | null;

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A time of day as minutes after local midnight: 'HH:MM' or Postgres' 'HH:MM:SS'. */
export function sendTimeMinutes(sendTime: string): number {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(sendTime.trim());
  if (!m) throw new RangeError(`Not a time: ${sendTime}`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new RangeError(`Not a time: ${sendTime}`);
  return h * 60 + min;
}

/** 'HH:MM' from a time ('HH:MM' or 'HH:MM:SS'). */
export function sendTimeLabel(sendTime: string): string {
  const mins = sendTimeMinutes(sendTime);
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

/** Is `tz` an IANA time zone this server knows? */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Is this a real calendar date written 'YYYY-MM-DD'? 2026-02-30 is not. */
export function isCalendarDate(value: string): boolean {
  const m = YMD.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** 'YYYY-MM-DD' plus `n` calendar days. No clock, so no daylight saving. */
export function addDays(date: string, n: number): string {
  const m = YMD.exec(date);
  if (!m) throw new RangeError(`Not a date: ${date}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)).toISOString().slice(0, 10);
}

/** The local calendar date ('YYYY-MM-DD') and minutes after local midnight of an instant. */
export function localClock(now: Date, tz: string): { date: string; minutes: number } {
  const d = dayjs(now).tz(tz);
  return { date: d.format('YYYY-MM-DD'), minutes: d.hour() * 60 + d.minute() };
}

/** Batch 1's default day: today if `time` is still to come in `tz`, else tomorrow (client, 2026-12-11). */
export function firstBatchDate(tz: string, now: Date, time: string = DEFAULT_BATCH_TIME): string {
  const { date, minutes } = localClock(now, tz);
  return minutes < sendTimeMinutes(time) ? date : addDays(date, 1);
}

/** The wizard's default: Batch 1 on firstBatchDate at 10:00, each later batch a day after the one before. */
export function defaultSchedule(count: number, tz: string, now: Date, time: string = DEFAULT_BATCH_TIME): BatchSlot[] {
  const first = firstBatchDate(tz, now, time);
  return Array.from({ length: Math.max(0, Math.floor(count)) }, (_, i) => ({ date: addDays(first, i), time }));
}

/**
 * "Reschedule the rest": every entry after `i` a day apart from entry `i`, at its time. Editing one
 * batch changes only that batch (client, 2026-12-11); this is the owner's explicit "and the rest".
 * A by-hand entry `i` has no day to count from, so nothing changes.
 */
export function rescheduleFrom(list: readonly ScheduleEntry[], i: number): ScheduleEntry[] {
  const from = list[i];
  if (!from) return [...list];
  return list.map((e, k) => (k <= i ? e : { date: addDays(from.date, k - i), time: from.time }));
}

/**
 * A schedule fitted to `count` batches: each batch number keeps its entry, extra entries are cut,
 * and a new batch follows the last batch with a time, a day apart per batch number, at its time.
 * With no timed entry at all, new batches are by hand too.
 *
 * Used when the batch size changes in the wizard (earlier edits are kept), and by "Create
 * campaign" when the count moved since the wizard (a store opted out meanwhile).
 */
export function extendSchedule(list: readonly ScheduleEntry[], count: number): ScheduleEntry[] {
  const n = Math.max(0, Math.floor(count));
  const out: ScheduleEntry[] = list.slice(0, n);
  let lastTimed = -1;
  for (let k = out.length - 1; k >= 0; k--) {
    if (out[k]) {
      lastTimed = k;
      break;
    }
  }
  const anchor = lastTimed >= 0 ? out[lastTimed] : null;
  for (let k = out.length; k < n; k++) out.push(anchor ? { date: addDays(anchor.date, k - lastTimed), time: anchor.time } : null);
  return out;
}

/** A local date and time in `tz` as an instant. */
export function localToInstant(slot: BatchSlot, tz: string): Date {
  return dayjs.tz(`${slot.date} ${sendTimeLabel(slot.time)}`, tz).toDate();
}

/** An instant as a local date and time in `tz`: what the edit inputs show. */
export function instantToLocal(at: Date, tz: string): BatchSlot {
  const d = dayjs(at).tz(tz);
  return { date: d.format('YYYY-MM-DD'), time: d.format('HH:mm') };
}

/**
 * "Create retry batch": the new batch goes the day after the last batch, at its time, but never
 * before Batch 1's default day would be now (a retry batch after a finished campaign must not go the
 * moment it is made). After a by-hand last batch it is by hand too.
 */
export function retryBatchSlot(last: BatchSlot | null, tz: string, now: Date): BatchSlot | null {
  if (!last) return null;
  const next = addDays(last.date, 1);
  const earliest = firstBatchDate(tz, now, last.time);
  return { date: next > earliest ? next : earliest, time: sendTimeLabel(last.time) };
}

// ---- Statuses ----------------------------------------------------------------------------------

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'completed' | 'cancelled';
export type CampaignBatchStatus = 'pending' | 'scheduled' | 'sending' | 'done' | 'paused' | 'cancelled';

/**
 * A batch's status, worked out when read so a pause or a new time never leaves a stale one:
 *   sending    a message of it is queued or going out
 *   done       nothing of it is left to send (some may have failed: that is the counts' job)
 *   cancelled  the campaign was cancelled before any of it went
 *   paused     the campaign is paused with some of it left
 *   scheduled  some of it is left and it has a time: it goes by itself at that time (0059)
 *   pending    some of it is left and it has no time: it waits for "Send now"
 */
export function batchStatus(
  c: { recipients: number; pending: number; inFlight: number; cancelled: number },
  campaignStatus: CampaignStatus,
  hasTime: boolean,
): CampaignBatchStatus {
  if (c.inFlight > 0) return 'sending';
  if (c.pending === 0) return c.recipients > 0 && c.cancelled === c.recipients ? 'cancelled' : 'done';
  if (campaignStatus === 'cancelled') return 'cancelled';
  if (campaignStatus === 'paused') return 'paused';
  return hasTime ? 'scheduled' : 'pending';
}
