/**
 * Calendar dates ("2026-12-20", a deal's expected close date) to and from local Date objects.
 *
 * Never `new Date("2026-12-20")` or `toISOString()` for these: both work in UTC, so anyone west of
 * UTC sees the day before (CLAUDE.md §7, "the date is built with local date parts"). These build
 * and read the local year, month and day only. Import-free on purpose.
 */

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "2026-12-20" → local midnight of that day; null for anything that is not a real date. */
export function parseDateOnly(value: string | null | undefined): Date | null {
  const m = DATE_ONLY.exec(value ?? "");
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  // 2026-02-30 would roll over to March: not a real date.
  return date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d ? date : null;
}

/** A local Date → "2026-12-20" (its local day, whatever the time). */
export function toDateOnly(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The 42 days (six weeks, Sunday first) a month calendar shows for the month holding `month`. */
export function monthGrid(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const start = new Date(first.getFullYear(), first.getMonth(), 1 - first.getDay());
  return Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
}
