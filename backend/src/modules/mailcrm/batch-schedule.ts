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
