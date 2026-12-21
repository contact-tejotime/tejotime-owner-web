import {
  addDays,
  instantToLocal,
  isCalendarDate,
  localClock,
  localToInstant,
  sendTimeLabel,
  sendTimeMinutes,
  splitBatches,
  type BatchSlot,
  type ScheduleEntry,
} from '../../lib/wacrm-campaign';
import { nextBusinessDate, parseTime } from './queue/placement';
import { isValidTimeZone, weekdayOf } from './time';

export type { BatchSlot, ScheduleEntry };
export { instantToLocal, isCalendarDate, localToInstant };

/**
 * The batch schedule rules of MailCRM campaigns (owner, 2026-12-14; docs/mailcrm.md §5A.7). Pure:
 * no database, and `now` is passed in, so tests can pin every rule.
 *
 *   - A campaign's leads are cut into batches of its batch size (500 by default), in the order
 *     they were added.
 *   - Each batch has a date and time, or none (Manual: it waits for "Send now").
 *   - Default times are the campaign's window start, on its sending days only: Batch 1 today if
 *     today is a sending day and the window hasn't started yet, else the next sending day; each
 *     later batch the next sending day after the one before, at its time.
 *
 * Dates and times are local to the campaign's zone, the zone its sending window is read in. Days
 * are counted on the calendar, never as 24-hour steps, so daylight saving can't move a batch.
 * Weekdays are the campaign's numbering: 0 = Monday.
 */

export const DEFAULT_BATCH_SIZE = 500;
export const MAX_BATCH_SIZE = 10_000;

/** The zone a campaign's window and batches are read in: its own, or UTC (as the planner does). */
export const campaignZone = (tz: string | null | undefined): string => (tz && isValidTimeZone(tz) ? tz : 'UTC');

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
/** The API refuses an empty list; were one stored anyway, every day counts rather than none. */
const daysOrAll = (days: readonly number[]): readonly number[] => (days.length ? days : ALL_DAYS);

export function isSendingDay(date: string, days: readonly number[]): boolean {
  return daysOrAll(days).includes(weekdayOf(date));
}

/** The first sending day on or after `date`. */
export function sendingDayOnOrAfter(date: string, days: readonly number[]): string {
  let d = date;
  for (let i = 0; i < 7 && !isSendingDay(d, days); i++) d = addDays(d, 1);
  return d;
}

/** Batch 1's default: today at `time` if today is a sending day and `time` is still to come, else the next sending day. */
export function firstBatchSlot(tz: string, now: Date, time: string, days: readonly number[]): BatchSlot {
  const { date, minutes } = localClock(now, tz);
  const today = isSendingDay(date, days) && minutes < sendTimeMinutes(time);
  return { date: today ? date : sendingDayOnOrAfter(addDays(date, 1), days), time: sendTimeLabel(time) };
}

/** The next sending day after `prev`'s day, at `prev`'s time. */
export function nextSendingSlot(prev: BatchSlot, days: readonly number[]): BatchSlot {
  return { date: sendingDayOnOrAfter(addDays(prev.date, 1), days), time: sendTimeLabel(prev.time) };
}

export interface BatchContext {
  tz: string;
  now: Date;
  /** The campaign's sending window start, 'HH:MM': every default time. */
  windowStart: string;
  sendingDays: readonly number[];
}

/** What a new batch follows: the campaign's last batch, as stored. */
export interface PrevBatch {
  slot: BatchSlot | null;
  releasedAt: Date | null;
}

/**
 * The time a new batch gets.
 *   - After a Manual batch not yet sent: Manual too.
 *   - After a batch with a time: the next sending day after it, at its time. A batch already sent
 *     counts from the day it went (Send now may have sent it days early), at its time or the
 *     window start. Were that day already past, the first sending day still to come, at that time.
 *   - Otherwise (the campaign's first batch, or one after a batch that went with no time): Batch 1's
 *     default.
 */
export function newBatchSlot(prev: PrevBatch | null, ctx: BatchContext): ScheduleEntry {
  if (prev && !prev.releasedAt && !prev.slot) return null;
  let anchor: BatchSlot | null = null;
  if (prev?.releasedAt) anchor = { date: localClock(prev.releasedAt, ctx.tz).date, time: prev.slot?.time ?? ctx.windowStart };
  else if (prev?.slot) anchor = prev.slot;
  if (!anchor) return firstBatchSlot(ctx.tz, ctx.now, ctx.windowStart, ctx.sendingDays);
  const next = nextSendingSlot(anchor, ctx.sendingDays);
  return localToInstant(next, ctx.tz) > ctx.now ? next : firstBatchSlot(ctx.tz, ctx.now, anchor.time, ctx.sendingDays);
}

/** Times for `count` new batches after `prev`, each following the one before. */
export function newBatchSlots(prev: PrevBatch | null, count: number, ctx: BatchContext): ScheduleEntry[] {
  const out: ScheduleEntry[] = [];
  let before = prev;
  for (let i = 0; i < count; i++) {
    const slot = newBatchSlot(before, ctx);
    out.push(slot);
    before = { slot, releasedAt: null };
  }
  return out;
}

/**
 * "Save and reschedule the rest": every entry after `i` on the next sending day after the one
 * before it, at entry `i`'s time. A Manual entry `i` has no day to count from, so nothing changes.
 * The caller passes only batches not yet sent.
 */
export function rescheduleRestOnSendingDays(list: readonly ScheduleEntry[], i: number, days: readonly number[]): ScheduleEntry[] {
  const from = list[i];
  if (!from) return [...list];
  const out = [...list];
  let prev: BatchSlot = from;
  for (let k = i + 1; k < out.length; k++) {
    prev = nextSendingSlot(prev, days);
    out[k] = prev;
  }
  return out;
}

/**
 * Where `count` new leads go: up to `room` into the campaign's open batch (its last one, when not
 * yet sent and not full), the rest into new batches of `batchSize`.
 */
export function planBatches(room: number, count: number, batchSize: number): { intoOpen: number; newSizes: number[] } {
  const n = Math.max(0, Math.floor(count));
  const intoOpen = Math.min(Math.max(0, Math.floor(room)), n);
  return { intoOpen, newSizes: splitBatches(n - intoOpen, Math.max(1, Math.floor(batchSize))) };
}

export type MailcrmBatchStatus = 'scheduled' | 'manual' | 'sending' | 'done' | 'paused';

/**
 * A batch's status, worked out when read:
 *   done       released, and every lead that can be sent to has had its first email
 *   paused     the campaign is paused (or not started) and the batch still has leads to send to
 *   sending    released: its leads' first emails go at the mailboxes' pace
 *   scheduled  not released, with a time: it goes by itself then
 *   manual     not released, no time: it waits for "Send now"
 */
export function mailcrmBatchStatus(
  b: { released: boolean; waitingFirst: number; hasTime: boolean },
  campaignPaused: boolean,
): MailcrmBatchStatus {
  if (b.released && b.waitingFirst === 0) return 'done';
  if (campaignPaused) return 'paused';
  if (b.released) return 'sending';
  return b.hasTime ? 'scheduled' : 'manual';
}

/** A batch time from a request: both set, or both null (Manual). Anything else is not a time. */
export function parseSlot(date: string | null, time: string | null): ScheduleEntry | undefined {
  if (date === null && time === null) return null;
  if (date === null || time === null) return undefined;
  if (!isCalendarDate(date)) return undefined;
  try {
    return { date, time: sendTimeLabel(time) };
  } catch {
    return undefined;
  }
}

// ---- Automatic batches (0064, owner 2026-12-21; docs/mailcrm.md §5A.8) ----------------------------
//
// Every lead of a campaign gets one email per step, so a batch on day d also sends on the days its
// follow-ups fall on. One batch a day of B leads with S steps sends B × S a day once the follow-ups
// have started (the owner's 500 × 5 = 2,500 against a mailbox allowed 990). Automatic batches are
// sized so that S of them fit in a day, and each goes on the first day all of its emails fit.

/**
 * The share of a day's sends automatic batches plan into. The rest is kept free: a day planned to
 * exactly the limit pushes any follow-up that slips (a send held back, a restart) into the next
 * day, which is full too, and so on for good.
 */
export const AUTO_BATCH_HEADROOM = 0.9;

/** A batch that fits on no day within this many sending days after the one before goes Manual, with the rest. */
export const AUTO_SEARCH_SENDING_DAYS = 366;

/** Sends a day automatic batches may plan into. */
export const usablePerDay = (capacity: number): number => Math.max(0, Math.floor(Math.max(0, capacity) * AUTO_BATCH_HEADROOM));

/** The batch size when every day has `capacity` sends: S batches' emails fit in one day's usable share. */
export function autoBatchSize(capacity: number, emailsPerLead: number): number {
  if (emailsPerLead < 1) return 0;
  return Math.floor(usablePerDay(capacity) / emailsPerLead);
}

/**
 * The sends a mailbox's window holds in a day: the planner's grid (placement.ts), window start +
 * (n − 1) × wait, up to the window's end. With `nowMinute` (today), only the grid minutes still
 * ahead, from a minute after now as the planner plans them.
 */
export function windowSends(hoursStart: string, hoursEnd: string, waitMinutes: number, nowMinute?: number): number {
  const start = parseTime(hoursStart);
  const end = parseTime(hoursEnd);
  const wait = Math.max(1, Math.trunc(waitMinutes || 0));
  if (end < start) return 0;
  const from = nowMinute === undefined ? start : Math.max(start, nowMinute + 1);
  if (from > end) return 0;
  const first = start + Math.ceil((from - start) / wait) * wait;
  return first > end ? 0 : Math.floor((end - first) / wait) + 1;
}

/**
 * The local dates a batch on `day` sends on: its first emails that day, then each follow-up `wait`
 * sending days after the one before, as the planner places them (placement.ts nextBusinessDate). A
 * 0-day wait puts two emails on one day.
 */
export function batchChain(day: string, stepWaits: readonly number[], sendingDays: readonly number[]): string[] {
  const days = [...daysOrAll(sendingDays)];
  const out = [day];
  let prev = day;
  for (const wait of stepWaits) {
    prev = nextBusinessDate(prev, days, wait);
    out.push(prev);
  }
  return out;
}

export interface AutoPlanInput {
  /** Leads to place: the ones that can be sent to, in the order they were added. */
  leads: number;
  /** The first batch goes on this date, or the first sending day after it. */
  firstDay: string;
  sendingDays: readonly number[];
  /** `wait_days` of every step after the first, in order. */
  stepWaits: readonly number[];
  /** Sends the campaign's mailboxes can make on a local date (warm-up and window included). */
  capacityOn: (date: string) => number;
  /** Sends already planned on those mailboxes that date (and already sent, today). */
  loadOn: (date: string) => number;
}

export interface AutoPlan {
  /** Each batch's local date (null = Manual) and how many leads it takes, in order. */
  batches: Array<{ date: string | null; size: number }>;
  /** The sends the plan adds, per date: the next campaign on the same mailboxes plans around them. */
  added: Map<string, number>;
}

/**
 * Automatic batches, one per sending day at most:
 *   - a batch's size is the usable share of the smallest day it sends on ÷ emails per lead (the last
 *     batch takes what is left), so during warm-up the early batches are smaller by themselves;
 *   - it goes on the first sending day after the batch before (from `firstDay` for the first) on
 *     which every one of its emails fits: already planned + this batch ≤ the usable share, on every
 *     day of its chain. A batch never shrinks to squeeze in; it waits for a day with room;
 *   - with no room within AUTO_SEARCH_SENDING_DAYS (no mailbox can send), the rest go into one
 *     Manual batch rather than onto a made-up date.
 */
export function planAutoBatches(input: AutoPlanInput): AutoPlan {
  const added = new Map<string, number>();
  const batches: AutoPlan['batches'] = [];
  let remaining = Math.max(0, Math.floor(input.leads));
  if (!remaining) return { batches, added };
  const emails = input.stepWaits.length + 1;
  const usableCache = new Map<string, number>();
  const usable = (d: string) => {
    let u = usableCache.get(d);
    if (u === undefined) usableCache.set(d, (u = usablePerDay(input.capacityOn(d))));
    return u;
  };
  const load = (d: string) => input.loadOn(d) + (added.get(d) ?? 0);
  const next = (d: string) => sendingDayOnOrAfter(addDays(d, 1), input.sendingDays);

  let day = sendingDayOnOrAfter(input.firstDay, input.sendingDays);
  while (remaining > 0) {
    let placed = false;
    for (let tries = 0; tries < AUTO_SEARCH_SENDING_DAYS; tries++, day = next(day)) {
      const perDay = new Map<string, number>();
      for (const d of batchChain(day, input.stepWaits, input.sendingDays)) perDay.set(d, (perDay.get(d) ?? 0) + 1);
      let size = remaining;
      for (const d of perDay.keys()) size = Math.min(size, Math.floor(usable(d) / emails));
      if (size < 1) continue;
      let fits = true;
      for (const [d, n] of perDay) {
        if (load(d) + n * size > usable(d)) {
          fits = false;
          break;
        }
      }
      if (!fits) continue;
      for (const [d, n] of perDay) added.set(d, (added.get(d) ?? 0) + n * size);
      batches.push({ date: day, size });
      remaining -= size;
      placed = true;
      break;
    }
    if (!placed) {
      batches.push({ date: null, size: remaining });
      break;
    }
    day = next(day);
  }
  return { batches, added };
}

/**
 * Which batch each lead goes into, in order: a batch takes leads until it holds `sizes[k]` that can
 * be sent to; a lead that can't be sent to rides along in the batch it falls in, so it never takes a
 * place a sendable lead needs. Every lead gets a batch (the last one takes the rest).
 */
export function cutByEligible(eligible: readonly boolean[], sizes: readonly number[]): number[] {
  const out: number[] = [];
  let k = 0;
  let n = 0;
  for (const ok of eligible) {
    if (ok && n >= (sizes[k] ?? Infinity) && k < sizes.length - 1) {
      k++;
      n = 0;
    }
    out.push(k);
    if (ok) n++;
  }
  return out;
}

/** "HH:MM" of the window start, as the planner reads it (an unreadable value is 09:00). */
export function windowStartLabel(hoursStart: string): string {
  const m = parseTime(hoursStart);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
