import { getSetting, SETTING } from './settings.service';

/**
 * MailCRM's one clock (docs/mailcrm.md §Dev tools). Storage is UTC; sending windows are read in the
 * campaign's timezone; and Settings → Dev "time offset" shifts MailCRM's idea of today by whole days
 * so a tester can see tomorrow's sends today. Quickly applied the offset in some places and not
 * others; here every "now" in the module comes from mailcrmNow().
 */

const DAY_MS = 86_400_000;

export async function timeOffsetDays(): Promise<number> {
  const v = await getSetting<number>(SETTING.timeOffsetDays, 0);
  return Number.isFinite(v) ? Math.trunc(v) : 0;
}

export async function mailcrmNow(): Promise<Date> {
  return new Date(Date.now() + (await timeOffsetDays()) * DAY_MS);
}

/** Synchronous form for code that already read the offset once for a whole pass. */
export function nowWithOffset(offsetDays: number): Date {
  return new Date(Date.now() + offsetDays * DAY_MS);
}

// Building an Intl formatter costs far more than using one, and the planner converts thousands of
// instants per rebuild: one formatter per timezone, kept for the life of the process.
const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall clock of an instant in a timezone, to the second; weekday 0 = Monday. */
export function wallClock(instant: Date, timeZone: string): { date: string; seconds: number; weekday: number } {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    seconds: Number(get('hour')) * 3600 + Number(get('minute')) * 60 + Number(get('second')),
    weekday: WEEKDAYS.indexOf(get('weekday')),
  };
}

/** The calendar date (YYYY-MM-DD) of an instant in a timezone. */
export function dateInZone(instant: Date, timeZone: string): string {
  return wallClock(instant, timeZone).date;
}

/** Minutes since local midnight of an instant in a timezone, and that day's weekday (0 = Monday). */
export function clockInZone(instant: Date, timeZone: string): { date: string; minutes: number; weekday: number } {
  const c = wallClock(instant, timeZone);
  return { date: c.date, minutes: Math.floor(c.seconds / 60), weekday: c.weekday };
}

/** The UTC instant of a wall-clock time (date + minutes) in a timezone; DST-safe by correction. */
export function zonedTimeToUtc(date: string, minutes: number, timeZone: string): Date {
  return wallSecondsToUtc(date, minutes * 60, timeZone);
}

/** As zonedTimeToUtc, to the second (the planner's jittered send times). */
export function wallSecondsToUtc(date: string, seconds: number, timeZone: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d) + seconds * 1000;
  // Two passes: the offset at the guess, then at the corrected instant (handles DST edges).
  let t = guess;
  for (let i = 0; i < 2; i++) {
    const c = wallClock(new Date(t), timeZone);
    const [cy, cm, cd] = c.date.split('-').map(Number) as [number, number, number];
    const shown = Date.UTC(cy, cm - 1, cd) + c.seconds * 1000;
    t += guess - shown;
  }
  return new Date(t);
}

/**
 * The sending day an instant falls on, in a campaign's zone: its local date, and the instants of that
 * local midnight and the next. The sender counts a mailbox's daily limit over this day, the same day
 * the planner fills (planner.ts preseed), not the UTC day Quickly used (2026-12-21): with a New York
 * campaign the UTC day starts at 19:00 there, so the evening's planned sends counted toward the next
 * UTC day, the limit was reached early and mail planned for that day was held back.
 */
export function sendDayBounds(now: Date, timeZone: string): { date: string; start: Date; end: Date } {
  const date = wallClock(now, timeZone).date;
  return { date, start: wallSecondsToUtc(date, 0, timeZone), end: wallSecondsToUtc(addDays(date, 1), 0, timeZone) };
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** 0 = Monday … 6 = Sunday, the campaign `sending_days` numbering (Quickly's Python weekday()). */
export function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
