import { addDays, clockInZone, weekdayOf, zonedTimeToUtc } from './time';

/**
 * The backup schedule: a standard five-field cron expression (minute hour day-of-month month
 * day-of-week), read on the owner's clock (DEFAULT_TIMEZONE), as Quickly's "cron_expression".
 * Items are `*`, `n`, `a-b`, with an optional `/step`, separated by commas; months and weekdays may
 * be names (jan, mon). Weekday 0 and 7 are both Sunday. As in classic cron, when both day fields are
 * restricted a day matching EITHER runs.
 *
 * Our own small matcher rather than node-cron's, so the "next backup" shown in Settings is computed
 * by the same code that decides when it runs.
 */

interface Field {
  min: number;
  max: number;
  names?: string[];
}

const FIELDS: Field[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] },
  { min: 0, max: 7, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] },
];

export interface CronSpec {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>; // 0 = Sunday … 6
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

function value(raw: string, f: Field): number | null {
  const s = raw.toLowerCase();
  if (f.names) {
    const i = f.names.indexOf(s);
    if (i >= 0) return f === FIELDS[3] ? i + 1 : i;
  }
  if (!/^\d{1,2}$/.test(s)) return null;
  const n = Number(s);
  return n >= f.min && n <= f.max ? n : null;
}

function parseField(text: string, f: Field): Set<number> | null {
  const out = new Set<number>();
  for (const item of text.split(',')) {
    const m = /^([^/]+)(?:\/(\d{1,2}))?$/.exec(item);
    if (!m) return null;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) return null;
    let lo: number;
    let hi: number;
    if (m[1] === '*') {
      lo = f.min;
      hi = f.max;
    } else if (m[1]!.includes('-')) {
      const [a, b, extra] = m[1]!.split('-');
      if (extra !== undefined) return null;
      const va = value(a ?? '', f);
      const vb = value(b ?? '', f);
      if (va === null || vb === null || va > vb) return null;
      lo = va;
      hi = vb;
    } else {
      const v = value(m[1]!, f);
      if (v === null) return null;
      lo = v;
      hi = m[2] === undefined ? v : f.max;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out.size ? out : null;
}

/** The parsed expression, or null when it is not five valid fields. */
export function parseCron(expr: string): CronSpec | null {
  const parts = (expr ?? '').trim().split(/\s+/);
  if (parts.length !== 5 || parts.some((p) => !p)) return null;
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]!));
  if (sets.some((s) => s === null)) return null;
  const [mins, hrs, days, months, wds] = sets as Set<number>[];
  const weekdays = new Set([...wds!].map((d) => d % 7));
  return {
    minutes: [...mins!].sort((a, b) => a - b),
    hours: [...hrs!].sort((a, b) => a - b),
    days: days!,
    months: months!,
    weekdays,
    dayRestricted: parts[2] !== '*',
    weekdayRestricted: parts[4] !== '*',
  };
}

export const isValidCron = (expr: string): boolean => parseCron(expr) !== null;

function dayMatches(spec: CronSpec, date: string): boolean {
  const [, m, d] = date.split('-').map(Number) as [number, number, number];
  if (!spec.months.has(m)) return false;
  const dom = spec.days.has(d);
  const dow = spec.weekdays.has((weekdayOf(date) + 1) % 7); // weekdayOf: 0 = Monday
  if (spec.dayRestricted && spec.weekdayRestricted) return dom || dow;
  return dom && dow;
}

/** The first run strictly after `after`, or null when none falls in the next five years (31 February). */
export function nextCronRun(expr: string | CronSpec, after: Date, timeZone: string): Date | null {
  const spec = typeof expr === 'string' ? parseCron(expr) : expr;
  if (!spec) return null;
  const start = clockInZone(after, timeZone);
  for (let i = 0; i <= 366 * 5; i++) {
    const date = addDays(start.date, i);
    if (!dayMatches(spec, date)) continue;
    for (const h of spec.hours) {
      for (const m of spec.minutes) {
        const minutes = h * 60 + m;
        if (i === 0 && minutes <= start.minutes) continue;
        const at = zonedTimeToUtc(date, minutes, timeZone);
        if (at.getTime() > after.getTime()) return at;
      }
    }
  }
  return null;
}
