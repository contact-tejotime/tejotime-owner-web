import { many } from '../../../db/pool';
import { effectiveDailyLimit, type RampInput } from '../ramp';
import { addDays, isValidTimeZone, mailcrmNow, wallClock, weekdayOf } from '../time';
import { nextBusinessDate } from './placement';

/**
 * "Validate queue" on the Schedule page (POST /schedule/validate-queue). Port of Quickly's
 * EmailScheduleValidator (smoke_test/validate_scheduled_emails.py), the on-demand check behind its
 * button. Unlike the 12-hourly audit (queue/audit.ts), it names what it found: per campaign,
 * per mailbox, with the worst numbers.
 *
 * Checks:
 *  - Schedule validation: each lead's steps (sent and planned) are spaced by the step's wait in
 *    sending days; a follow-up later than that counts only when its mailbox had room on the ideal day.
 *  - Inbox consistency: one lead, one mailbox.
 *  - Inbox daily limit: no mailbox planned past its (warm-up) limit on any day.
 *  - Inbox send rate: consecutive sends of a mailbox at least its wait apart.
 *  - Jitter distribution: the random extra delay looks uniform (a warning, not an error).
 *  - Efficiency: capacity against planned sends, per mailbox.
 *
 * Quickly loaded each lead's rows one query at a time; this reads the queue in a few bulk queries.
 */

const MAX_SLOTS = 100_000;
const JITTER_TOLERANCE_SECONDS = 10;

export interface ValidationIssue {
  checkName: string;
  severity: 'ERROR' | 'WARNING';
  leadEmail: string;
  campaignName: string;
  details: string;
}

export interface MailboxStat {
  days: number;
  capacity: number;
  used: number;
  empty: number;
  maxPerDay: number;
  rampUpEnabled: boolean;
}

export interface ValidationResult {
  ok: true;
  totalSlotsChecked: number;
  totalLeadsChecked: number;
  totalCapacity: number;
  totalEmptySlots: number;
  mailboxStats: Record<string, MailboxStat>;
  issues: ValidationIssue[];
  passes: { checkName: string; subject: string; details: string }[];
  hasErrors: boolean;
  truncated: boolean;
}

/** Quickly's looks_uniform_random: a chi-square band check on values 1..n. */
export function looksUniformRandom(values: number[], n: number): boolean {
  const m = values.length;
  if (m < 5) return false;
  const bins = Math.min(n, Math.max(5, Math.floor(Math.sqrt(m))));
  const counts = new Array<number>(bins).fill(0);
  const width = n / bins;
  for (const v of values) {
    if (v < 1 || v > n) return false;
    counts[Math.min(Math.floor((v - 1) / width), bins - 1)]! += 1;
  }
  const expected = m / bins;
  const chi2 = counts.reduce((a, c) => a + (c - expected) ** 2 / expected, 0);
  const df = bins - 1;
  return chi2 >= df - 2 * Math.sqrt(2 * df) && chi2 <= df + 2 * Math.sqrt(2 * df);
}

/** Sending days after `start` up to and including `end`. */
export function businessDaysBetween(start: string, end: string, sendingDays: number[]): number {
  if (end <= start) return 0;
  let n = 0;
  for (let d = addDays(start, 1); d <= end; d = addDays(d, 1)) if (sendingDays.includes(weekdayOf(d))) n++;
  return n;
}

interface SlotRow {
  campaign_lead_id: string;
  campaign_id: string;
  mailbox_id: string;
  step_position: number;
  scheduled_at: Date;
  scheduled_date: string;
}

interface MailboxRow {
  id: string;
  email: string;
  max_per_day: number;
  wait_minutes: number;
  jitter_seconds: number;
  ramp_up_enabled: boolean;
  ramp_up_start: number;
  ramp_up_step: number;
  ramp_up_started_at: Date | null;
  ramp_up_paused_at: Date | null;
  paused: boolean;
  created_at: Date;
}

const rampOf = (m: MailboxRow): RampInput => ({
  maxPerDay: m.max_per_day,
  rampUpEnabled: m.ramp_up_enabled,
  rampUpStart: m.ramp_up_start,
  rampUpStep: m.ramp_up_step,
  rampUpStartedAt: m.ramp_up_started_at,
  rampUpPausedAt: m.ramp_up_paused_at,
  paused: m.paused,
  createdAt: m.created_at,
});

export async function validateQueue(): Promise<ValidationResult> {
  const now = await mailcrmNow();
  const issues: ValidationIssue[] = [];
  const passes: ValidationResult['passes'] = [];
  const err = (checkName: string, leadEmail: string, campaignName: string, details: string) =>
    issues.push({ checkName, severity: 'ERROR', leadEmail, campaignName, details });
  const warn = (checkName: string, leadEmail: string, campaignName: string, details: string) =>
    issues.push({ checkName, severity: 'WARNING', leadEmail, campaignName, details });

  const slots = await many<SlotRow>(
    `select campaign_lead_id, campaign_id, mailbox_id, step_position, scheduled_at, to_char(scheduled_date, 'YYYY-MM-DD') as scheduled_date
       from mailcrm_queue_slot order by scheduled_at, id limit $1`,
    [MAX_SLOTS],
  );
  const truncated = slots.length >= MAX_SLOTS;
  const mailboxes = await many<MailboxRow>(
    `select id, email, max_per_day, wait_minutes, jitter_seconds, ramp_up_enabled, ramp_up_start, ramp_up_step,
            ramp_up_started_at, ramp_up_paused_at, paused, created_at
       from mailcrm_mailbox order by email`,
  );
  const mailboxById = new Map(mailboxes.map((m) => [m.id, m]));
  const limitOn = (m: MailboxRow, date: string) => effectiveDailyLimit(rampOf(m), new Date(`${date}T00:00:00Z`));

  // Load per mailbox and day (the slot's own planned date, in its campaign's clock).
  const perMailboxDay = new Map<string, Map<string, number>>();
  for (const s of slots) {
    const days = perMailboxDay.get(s.mailbox_id) ?? new Map<string, number>();
    days.set(s.scheduled_date, (days.get(s.scheduled_date) ?? 0) + 1);
    perMailboxDay.set(s.mailbox_id, days);
  }

  // ---- Per campaign: spacing and one mailbox per lead ----
  const campaignIds = [...new Set(slots.map((s) => s.campaign_id))];
  let leadsChecked = 0;
  if (campaignIds.length) {
    const campaigns = await many<{ id: string; name: string; sending_days: number[] | null; timezone: string | null }>(
      'select id, name, sending_days, timezone from mailcrm_campaign where id = any($1::uuid[])',
      [campaignIds],
    );
    const steps = await many<{ campaign_id: string; position: number; wait_days: number }>(
      'select campaign_id, position, wait_days from mailcrm_step where campaign_id = any($1::uuid[])',
      [campaignIds],
    );
    const waitOf = new Map(steps.map((s) => [`${s.campaign_id}|${s.position}`, s.wait_days]));
    const leadIds = [...new Set(slots.map((s) => s.campaign_lead_id))];
    const sent = await many<{ campaign_lead_id: string; step_position: number; sent_at: Date; mailbox_id: string | null }>(
      `select cl.id as campaign_lead_id, e.step_position, e.sent_at, e.mailbox_id
         from mailcrm_email_log e
         join mailcrm_campaign_lead cl on cl.campaign_id = e.campaign_id and cl.lead_id = e.lead_id
        where cl.id = any($1::uuid[])`,
      [leadIds],
    );
    const sentByLead = new Map<string, typeof sent>();
    for (const r of sent) sentByLead.set(r.campaign_lead_id, [...(sentByLead.get(r.campaign_lead_id) ?? []), r]);
    const slotsByLead = new Map<string, SlotRow[]>();
    for (const s of slots) slotsByLead.set(s.campaign_lead_id, [...(slotsByLead.get(s.campaign_lead_id) ?? []), s]);

    for (const c of campaigns) {
      const tz = c.timezone && isValidTimeZone(c.timezone) ? c.timezone : 'UTC';
      const sendingDays = c.sending_days?.length ? c.sending_days : [0, 1, 2, 3, 4];
      const today = wallClock(now, tz).date;
      const stepCount = steps.filter((s) => s.campaign_id === c.id).length;
      let spacing = 0;
      let mixed = 0;
      for (const [clId, leadSlots] of slotsByLead) {
        if (leadSlots[0]!.campaign_id !== c.id) continue;
        leadsChecked++;
        const timeline = [
          ...(sentByLead.get(clId) ?? []).map((e) => ({
            type: 'sent' as const,
            position: e.step_position,
            date: wallClock(new Date(e.sent_at), tz).date,
            mailboxId: e.mailbox_id,
          })),
          ...leadSlots.map((s) => ({ type: 'scheduled' as const, position: s.step_position, date: s.scheduled_date, mailboxId: s.mailbox_id })),
        ].sort((a, b) => a.position - b.position);
        for (let i = 1; i < timeline.length; i++) {
          const prev = timeline[i - 1]!;
          const curr = timeline[i]!;
          if (curr.position >= stepCount) {
            spacing++;
            continue;
          }
          const expected = waitOf.get(`${c.id}|${curr.position}`) ?? 0;
          const actual = businessDaysBetween(prev.date, curr.date, sendingDays);
          if (actual < expected) spacing++;
          else if (actual > expected && curr.type === 'scheduled') {
            // Later than the wait asks: a problem only if its mailbox had room on the ideal day.
            const ideal = nextBusinessDate(prev.date, sendingDays, expected);
            const m = curr.mailboxId ? mailboxById.get(curr.mailboxId) : undefined;
            if (ideal >= today && m) {
              const used = perMailboxDay.get(m.id)?.get(ideal) ?? 0;
              if (used < limitOn(m, ideal)) spacing++;
            }
          }
        }
        const used = new Set(timeline.map((t) => t.mailboxId).filter((id): id is string => !!id));
        if (used.size > 1) mixed++;
      }
      if (spacing) {
        err('Schedule Validation', `${spacing} slot(s)`, c.name, `${spacing} slot(s) have incorrect spacing between sequences.`);
      }
      if (mixed) {
        err('Inbox Consistency', `${mixed} lead(s)`, c.name, `${mixed} lead(s) are being contacted from multiple inboxes.`);
      }
      if (!spacing && !mixed) passes.push({ checkName: 'Schedule Validation', subject: c.name, details: 'spacing and inbox consistency OK' });
    }
  }

  // ---- Per mailbox: daily limit, send rate, jitter, efficiency ----
  const slotsByMailbox = new Map<string, SlotRow[]>();
  for (const s of slots) slotsByMailbox.set(s.mailbox_id, [...(slotsByMailbox.get(s.mailbox_id) ?? []), s]);
  let totalCapacity = 0;
  let totalUsed = 0;
  const mailboxStats: Record<string, MailboxStat> = {};
  for (const m of mailboxes) {
    const list = slotsByMailbox.get(m.id);
    if (!list?.length) continue;
    const days = perMailboxDay.get(m.id)!;

    let violatingDays = 0;
    let maxOverrun = 0;
    let capacity = 0;
    for (const [date, n] of days) {
      const limit = limitOn(m, date);
      capacity += limit;
      if (n > limit) {
        violatingDays++;
        maxOverrun = Math.max(maxOverrun, n - limit);
      }
    }
    if (violatingDays) {
      const desc = m.ramp_up_enabled ? `effective daily limit (ramp-up; ceiling ${m.max_per_day}/day)` : `${m.max_per_day} emails/day`;
      err('Inbox Daily Limit', m.email, 'Multiple campaigns', `${violatingDays} day(s) exceed the ${desc}. Worst overrun: +${maxOverrun} email(s).`);
    }

    const times = list.map((s) => new Date(s.scheduled_at).getTime()).sort((a, b) => a - b);
    if (m.wait_minutes > 0 && times.length > 1) {
      let bad = 0;
      let smallest = Infinity;
      for (let i = 1; i < times.length; i++) {
        const gap = (times[i]! - times[i - 1]!) / 60_000;
        if (gap < m.wait_minutes) {
          bad++;
          smallest = Math.min(smallest, gap);
        }
      }
      if (bad) {
        err(
          'Inbox Send Rate',
          m.email,
          'Multiple campaigns',
          `${bad} pair(s) of slots violate the ${m.wait_minutes}-minute send rate. Smallest gap found: ${smallest.toFixed(1)} minute(s).`,
        );
      }
    }

    if (m.jitter_seconds > 0) {
      const byDay = new Map<string, number[]>();
      for (const s of list) byDay.set(s.scheduled_date, [...(byDay.get(s.scheduled_date) ?? []), new Date(s.scheduled_at).getTime()]);
      const samples: number[] = [];
      for (const dayTimes of byDay.values()) {
        dayTimes.sort((a, b) => a - b);
        for (let i = 1; i < dayTimes.length; i++) {
          const extra = (dayTimes[i]! - dayTimes[i - 1]!) / 1000 - m.wait_minutes * 60;
          if (extra >= 0 && extra <= m.jitter_seconds + JITTER_TOLERANCE_SECONDS) samples.push(extra);
        }
      }
      if (samples.length >= 5) {
        const n = m.jitter_seconds;
        const values = samples.map((x) => {
          const xc = Math.min(x, n);
          if (xc <= 0) return 1;
          if (xc >= n) return n;
          return Math.min(n, Math.max(1, Math.floor((xc / n) * n) + 1));
        });
        if (looksUniformRandom(values, n)) {
          passes.push({ checkName: 'Jitter Distribution', subject: m.email, details: `jitter distribution looks uniform on 1..${n} (${samples.length} samples)` });
        } else {
          warn(
            'Jitter Distribution',
            m.email,
            'Multiple campaigns',
            `Discretized jitter (1..n=${n}) does not look uniformly random (chi-square band check). max_jitter_seconds=${n}. ${samples.length} consecutive same-day slot pairs.`,
          );
        }
      }
    }

    const used = list.length;
    totalCapacity += capacity;
    totalUsed += used;
    mailboxStats[m.email] = { days: days.size, capacity, used, empty: capacity - used, maxPerDay: m.max_per_day, rampUpEnabled: m.ramp_up_enabled };
  }

  return {
    ok: true,
    totalSlotsChecked: slots.length,
    totalLeadsChecked: leadsChecked,
    totalCapacity,
    totalEmptySlots: totalCapacity - totalUsed,
    mailboxStats,
    issues,
    passes,
    hasErrors: issues.some((i) => i.severity === 'ERROR'),
    truncated,
  };
}
