/**
 * Warm-up ("ramp-up") of a mailbox's daily limit (docs/mailcrm.md §Warm-up). Port of Quickly's
 * compute_effective_daily_limit: start at `rampUpStart` on the day warm-up was turned on and add
 * `rampUpStep` a calendar day until the mailbox's max. While the mailbox is paused the date is held
 * at the pause day, and unpausing moves the start forward by the paused time (mailboxes.service),
 * so paused days never count.
 *
 * Pure, for the planner, the sender and the mailbox list alike.
 */

export interface RampInput {
  maxPerDay: number;
  rampUpEnabled: boolean;
  rampUpStart: number;
  rampUpStep: number;
  rampUpStartedAt: Date | string | null;
  rampUpPausedAt: Date | string | null;
  paused: boolean;
  createdAt: Date | string;
}

const DAY_MS = 86_400_000;

function utcDay(d: Date | string): number {
  const t = new Date(d);
  return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
}

export function effectiveDailyLimit(m: RampInput, on: Date = new Date()): number {
  if (!m.rampUpEnabled) return m.maxPerDay;
  const ref = m.paused && m.rampUpPausedAt ? m.rampUpPausedAt : on;
  const started = m.rampUpStartedAt ?? m.createdAt;
  const days = Math.max(0, Math.round((utcDay(ref) - utcDay(started)) / DAY_MS));
  return Math.min(days * Math.max(1, m.rampUpStep) + Math.max(1, m.rampUpStart), m.maxPerDay);
}

/** Warm-up is over once the limit reaches the max; Quickly then switched it off by itself. */
export function rampComplete(m: RampInput, on: Date = new Date()): boolean {
  return m.rampUpEnabled && effectiveDailyLimit(m, on) >= m.maxPerDay;
}

/** "Day N of warm-up" for the mailbox card; null when warm-up is off. */
export function rampDay(m: RampInput, on: Date = new Date()): number | null {
  if (!m.rampUpEnabled) return null;
  const ref = m.paused && m.rampUpPausedAt ? m.rampUpPausedAt : on;
  return Math.max(0, Math.round((utcDay(ref) - utcDay(m.rampUpStartedAt ?? m.createdAt)) / DAY_MS)) + 1;
}
