// Each campaign batch's date and time (client, 2026-12-11; docs/wacrm.md §8a, migration 0059).
//
// A hand copy of the backend's schedule rules (backend/src/lib/wacrm-campaign.ts: firstBatchDate,
// defaultSchedule, rescheduleFrom, extendSchedule), for the wizard's defaults and the page's
// "Reschedule the rest". `npm run test:wacrm-campaigns` runs both over one case table, so they
// cannot drift. Import-free on purpose (no dayjs, no React, no "@/"), so that check can load it.
//
// Times are a local calendar date ("YYYY-MM-DD") and time ("HH:MM") in the campaign's time zone:
// the server turns them into instants. This file never converts zones; it only asks the browser's
// Intl what the date and time are in a zone right now.

/** A batch's default time of day. */
export const DEFAULT_BATCH_TIME = "10:00";

export interface BatchSlot {
  date: string;
  time: string;
}

/** A batch's entry: its slot, or null = by hand ("Send now"). */
export type ScheduleEntry = BatchSlot | null;

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isCalendarDate(value: string): boolean {
  const m = YMD.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

export function isTime(value: string): boolean {
  return HHMM.test(value);
}

/** "YYYY-MM-DD" plus `n` calendar days. */
export function addDays(date: string, n: number): string {
  const m = YMD.exec(date);
  if (!m) throw new RangeError(`Not a date: ${date}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)).toISOString().slice(0, 10);
}

function minutesOf(time: string): number {
  const m = HHMM.exec(time);
  if (!m) throw new RangeError(`Not a time: ${time}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** The local date and time of `now` in `tz`. */
export function localNow(tz: string, now: Date): BatchSlot {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

/** Batch 1's default day: today if `time` is still to come in `tz`, else tomorrow. */
export function firstBatchDate(tz: string, now: Date, time: string = DEFAULT_BATCH_TIME): string {
  const local = localNow(tz, now);
  return minutesOf(local.time) < minutesOf(time) ? local.date : addDays(local.date, 1);
}

/** Batch 1 on firstBatchDate at 10:00, each later batch a day after the one before. */
export function defaultSchedule(count: number, tz: string, now: Date, time: string = DEFAULT_BATCH_TIME): BatchSlot[] {
  const first = firstBatchDate(tz, now, time);
  return Array.from({ length: Math.max(0, Math.floor(count)) }, (_, i) => ({ date: addDays(first, i), time }));
}

/** "Reschedule the rest": every entry after `i` a day apart from entry `i`, at its time. */
export function rescheduleFrom(list: readonly ScheduleEntry[], i: number): ScheduleEntry[] {
  const from = list[i];
  if (!from) return [...list];
  return list.map((e, k) => (k <= i ? e : { date: addDays(from.date, k - i), time: from.time }));
}

/** The schedule fitted to `count` batches; new batches follow the last timed one, a day per batch number. */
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

/**
 * Why a batch may not go at the time it shows. Batches go in order, so:
 *   after_by_hand   an earlier batch is by hand: this one waits until someone sends that one
 *   after_earlier   an earlier batch is set later than this one: this one goes after it
 *   passed          its time has passed: it goes as soon as it can (`first`: nothing before it is left)
 */
export type ScheduleNote =
  | { kind: "after_by_hand"; batch: number }
  | { kind: "after_earlier"; batch: number }
  | { kind: "passed"; first: boolean };

/**
 * A note per batch, for the wizard's list and the campaign page. `rows[i]` is batch i + 1: its entry
 * and whether it has gone (started, done or cancelled: no note). `now` is the local date and time in
 * the campaign's zone (localNow).
 */
export function scheduleNotes(rows: readonly { entry: ScheduleEntry; gone: boolean }[], now: BatchSlot): (ScheduleNote | null)[] {
  const key = (s: BatchSlot) => `${s.date} ${s.time}`;
  const nowKey = key(now);
  let byHand: number | null = null;
  let latest: { batch: number; key: string } | null = null;
  let anyLeftBefore = false;
  return rows.map((row, i) => {
    if (row.gone) return null;
    const { entry } = row;
    let note: ScheduleNote | null = null;
    if (entry) {
      if (byHand !== null) note = { kind: "after_by_hand", batch: byHand };
      else if (latest && latest.key > key(entry)) note = { kind: "after_earlier", batch: latest.batch };
      else if (key(entry) <= nowKey) note = { kind: "passed", first: !anyLeftBefore };
    }
    if (!entry && byHand === null) byHand = i + 1;
    if (entry && (!latest || key(entry) > latest.key)) latest = { batch: i + 1, key: key(entry) };
    anyLeftBefore = true;
    return note;
  });
}

/**
 * The wizard's schedule for `count` batches: the defaults (made at `defaultsAt`, the moment the
 * Batches step opened, so what it shows is what "Create campaign" sends) until the owner edits one,
 * then the edited list fitted to the count.
 */
export function fitSchedule(edited: readonly ScheduleEntry[], count: number, tz: string, defaultsAt: Date): ScheduleEntry[] {
  return edited.length === 0 ? defaultSchedule(count, tz, defaultsAt) : extendSchedule(edited, count);
}

/** Is every entry a real date and time (or by hand)? */
export function scheduleValid(list: readonly ScheduleEntry[]): boolean {
  return list.every((e) => e === null || (isCalendarDate(e.date) && isTime(e.time)));
}
