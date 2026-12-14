import { createHmac } from 'node:crypto';
import type { PoolClient } from 'pg';
import { logger } from '../../../config/logger';
import { pool, transaction } from '../../../db/pool';
import { ELIGIBLE_SQL, RELEASED_SQL } from '../campaign-lead-status';
import { enqueueJob, registerJob } from '../jobs';
import { onMailcrmLifecycle } from '../lifecycle';
import { effectiveDailyLimit, type RampInput } from '../ramp';
import { getSetting, instanceSalt, setSetting, SETTING } from '../settings.service';
import { addDays, isValidTimeZone, mailcrmNow, wallClock } from '../time';
import { nextBusinessDate, parseTime } from './placement';
import { LEGACY_HORIZON_DAYS, QUEUE_HORIZON_DAYS, queueMode, rebuildIn, type QueueMode } from './planner';
import { requestGlobalRecalc } from './requests';

/**
 * The queue audit and its self-repair (docs/mailcrm.md §Queue audit). Port of Quickly's
 * queue_audit.py and docs/QUEUE_FAILSAFE.md.
 *
 * Every 12 hours a durable `queue_audit` job checks the stored slots against the rules the planner
 * and the sender follow (the reason codes below). A finding opens or updates an incident; the first
 * clean audit resolves the open ones.
 *
 * In `repair` mode (Settings → Queue engine; `shadow`, the default, only reports) a v2 queue with
 * findings gets a TRIAL legacy rebuild: inside one transaction the whole queue is planned with the
 * legacy engine, audited again, and kept only if it scores strictly better; otherwise rolled back.
 * Three kept trials in 7 days, or a failed global rebuild with no later success, switch the engine
 * to legacy for good ("latched"); only the owner switches it back (POST /health/queue-mode).
 *
 * The audit never throws: an error becomes the critical code `queue_audit_error`.
 */

type Q = Pick<PoolClient, 'query'>;

export const REASON_CODES = [
  'duplicate_slot',
  'slot_non_sending_day',
  'slot_outside_hours',
  'slot_in_past',
  'slot_inbox_unassigned',
  'slot_inbox_paused',
  'slot_campaign_paused',
  'over_capacity',
  'min_gap_violation',
  'missing_next_step',
  'half_inbox_underuse',
  'slot_beyond_horizon',
  'idle_capacity_with_demand',
  'global_rebuild_stale',
  'global_rebuild_failed',
  'queue_audit_error',
  'mode_switched_to_legacy',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export const CRITICAL_CODES: ReadonlySet<string> = new Set([
  'duplicate_slot',
  'over_capacity',
  'missing_next_step',
  'slot_inbox_unassigned',
  'global_rebuild_failed',
  'queue_audit_error',
]);

export type AuditMode = 'shadow' | 'repair';

// Quickly's defaults (its QUICKLY_QUEUE_AUDIT_* env); fixed here rather than more env to set.
export const AUDIT_INTERVAL_MS = 12 * 3_600_000;
const HALF_INBOX_DAYS = 3;
const STALE_REBUILD_HOURS = 48;
const PAST_GRACE_MINUTES = 30;
const REPAIR_COOLDOWN_MINUTES = 30;
const REPAIR_GRACE_MINUTES = 15;
const FALLBACK_WINS = 3;
const FALLBACK_WINDOW_DAYS = 7;
const EFFICIENCY_MIN_ENROLLMENTS = 1000;
const EFFICIENCY_MIN_UTILIZATION = 50;
const EFFICIENCY_WINDOW_DAYS = 7;
const CAPACITY_LOOKAHEAD_DAYS = 7;

const MAX_CAMPAIGNS = 5000;
const MAX_MAILBOXES = 5000;
const MAX_LINKS = 20000;
const MAX_SLOT_SCAN = 50000;
const MAX_ELIGIBLE = 5000;
const MAX_SAMPLE = 5;
const MAX_BY_CODE = 16;
const MAX_DAYS = 8;
const INCIDENT_RETENTION_DAYS = 30;
const INCIDENT_MAX_ROWS = 500;
const INCIDENT_PRUNE_BATCH = 200;
const DAY_MS = 86_400_000;

export interface Efficiency {
  windowDays: number;
  capacity: number;
  placed: number;
  utilizationPct: number;
  unscheduledDue: number;
  eligibleEnrollments: number;
  volumeOk: boolean;
  bad: boolean;
}

export interface AuditReport {
  ok: boolean;
  violated: boolean;
  severity: 'ok' | 'warning' | 'critical';
  total: number;
  violations: Record<string, number>;
  codes: string[];
  truncated: boolean;
  generatedAt: string;
  efficiency?: Efficiency;
  repairPending?: boolean;
}

export async function auditMode(): Promise<AuditMode> {
  return (await getSetting<string>(SETTING.queueAuditMode, 'shadow')) === 'repair' ? 'repair' : 'shadow';
}

const horizonDaysFor = (mode: QueueMode): number => (mode === 'legacy' ? LEGACY_HORIZON_DAYS : QUEUE_HORIZON_DAYS);

const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

function parseIso(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !raw) return null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? null : new Date(t);
}

const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

function add(report: AuditReport, code: ReasonCode, count = 1): void {
  report.violations[code] = (report.violations[code] ?? 0) + count;
}

function finalize(report: AuditReport): AuditReport {
  const codes = Object.keys(report.violations).sort();
  report.codes = codes;
  report.total = Object.values(report.violations).reduce((a, b) => a + b, 0);
  report.violated = codes.length > 0;
  report.ok = !codes.length;
  report.severity = codes.some((c) => CRITICAL_CODES.has(c)) ? 'critical' : codes.length ? 'warning' : 'ok';
  return report;
}

// ---- Loading ----

interface CampaignRow {
  id: string;
  paused: boolean;
  sending_days: number[] | null;
  sending_hours_start: string;
  sending_hours_end: string;
  timezone: string | null;
  custom_sequence_mode: string;
}

interface MailboxRow {
  id: string;
  paused: boolean;
  detached: boolean;
  max_per_day: number;
  wait_minutes: number;
  jitter_seconds: number;
  ramp_up_enabled: boolean;
  ramp_up_start: number;
  ramp_up_step: number;
  ramp_up_started_at: Date | null;
  ramp_up_paused_at: Date | null;
  created_at: Date;
}

interface SlotRow {
  id: string;
  campaign_lead_id: string;
  campaign_id: string;
  mailbox_id: string;
  step_position: number;
  scheduled_at: Date;
  position_in_day: number;
}

const zoneOf = (tz: string | null): string => (tz && isValidTimeZone(tz) ? tz : 'UTC');
const daysOf = (c: CampaignRow): number[] => c.sending_days ?? [0, 1, 2, 3, 4];

function ramp(m: MailboxRow): RampInput {
  return {
    maxPerDay: m.max_per_day,
    rampUpEnabled: m.ramp_up_enabled,
    rampUpStart: m.ramp_up_start,
    rampUpStep: m.ramp_up_step,
    rampUpStartedAt: m.ramp_up_started_at,
    rampUpPausedAt: m.ramp_up_paused_at,
    paused: m.paused,
    createdAt: m.created_at,
  };
}

const limitOn = (m: MailboxRow, date: string): number => effectiveDailyLimit(ramp(m), new Date(`${date}T00:00:00Z`));
const stopped = (m: MailboxRow | undefined): boolean => !m || m.paused || m.detached;

/** The send gate's own window test (send-worker step 4), so the audit cannot drift from it. */
function inWindow(at: Date, c: CampaignRow): { ok: boolean; nonSendingDay: boolean } {
  const local = wallClock(at, zoneOf(c.timezone));
  if (!daysOf(c).includes(local.weekday)) return { ok: false, nonSendingDay: true };
  const ok = local.seconds >= parseTime(c.sending_hours_start) * 60 && local.seconds <= parseTime(c.sending_hours_end) * 60;
  return { ok, nonSendingDay: false };
}

async function rows<T>(db: Q, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query(sql, params)).rows as T[];
}

async function count(db: Q, sql: string, params: unknown[] = []): Promise<number> {
  return Number((await db.query(sql, params)).rows[0]?.n ?? 0);
}

// ---- The audit ----

export interface RunAuditOptions {
  /** Off for the repair trial: its audit is not a run of its own. */
  recordState?: boolean;
  /** Score with this horizon instead of the current engine's (the legacy trial). */
  horizonDays?: number;
}

/** Check the queue's invariants. Never throws; an error is reported as `queue_audit_error`. */
export async function runAudit(db: Q = pool, opts: RunAuditOptions = {}): Promise<AuditReport> {
  const recordState = opts.recordState ?? true;
  try {
    const report = await auditOnce(db, opts.horizonDays);
    if (recordState) await recordAuditState(report);
    return report;
  } catch (err) {
    logger.error({ err }, 'MailCRM queue audit failed');
    const report = finalize({
      ok: false,
      violated: true,
      severity: 'critical',
      total: 0,
      violations: { queue_audit_error: 1 },
      codes: [],
      truncated: false,
      generatedAt: iso(new Date()),
    });
    if (recordState) await recordAuditState(report).catch(() => undefined);
    return report;
  }
}

async function auditOnce(db: Q, horizonOverride?: number): Promise<AuditReport> {
  const now = await mailcrmNow();
  const realNow = Date.now();
  const today = now.toISOString().slice(0, 10);
  const horizon = horizonOverride ?? horizonDaysFor(await queueMode());
  const pastCutoff = now.getTime() - PAST_GRACE_MINUTES * 60_000;
  const report: AuditReport = {
    ok: true,
    violated: false,
    severity: 'ok',
    total: 0,
    violations: {},
    codes: [],
    truncated: false,
    generatedAt: iso(new Date(realNow)),
  };

  const campaigns = await rows<CampaignRow>(
    db,
    `select id, paused, sending_days, sending_hours_start, sending_hours_end, timezone, custom_sequence_mode
       from mailcrm_campaign order by created_at, id limit $1`,
    [MAX_CAMPAIGNS],
  );
  const mailboxes = await rows<MailboxRow>(
    db,
    `select id, paused, detached, max_per_day, wait_minutes, jitter_seconds, ramp_up_enabled, ramp_up_start, ramp_up_step,
            ramp_up_started_at, ramp_up_paused_at, created_at
       from mailcrm_mailbox order by created_at, id limit $1`,
    [MAX_MAILBOXES],
  );
  const links = await rows<{ campaign_id: string; mailbox_id: string }>(
    db,
    'select campaign_id, mailbox_id from mailcrm_campaign_mailbox limit $1',
    [MAX_LINKS],
  );
  const campaignsById = new Map(campaigns.map((c) => [c.id, c]));
  const mailboxesById = new Map(mailboxes.map((m) => [m.id, m]));
  const linksByCampaign = new Map<string, Set<string>>();
  const campaignsByMailbox = new Map<string, Set<string>>();
  for (const l of links) {
    if (!linksByCampaign.has(l.campaign_id)) linksByCampaign.set(l.campaign_id, new Set());
    linksByCampaign.get(l.campaign_id)!.add(l.mailbox_id);
    if (!campaignsByMailbox.has(l.mailbox_id)) campaignsByMailbox.set(l.mailbox_id, new Set());
    campaignsByMailbox.get(l.mailbox_id)!.add(l.campaign_id);
  }

  const totalSlots = await count(db, 'select count(*) as n from mailcrm_queue_slot');
  const slots = await rows<SlotRow>(
    db,
    `select id, campaign_lead_id, campaign_id, mailbox_id, step_position, scheduled_at, position_in_day
       from mailcrm_queue_slot order by id limit $1`,
    [MAX_SLOT_SCAN],
  );
  const truncated =
    slots.length >= MAX_SLOT_SCAN ||
    totalSlots > slots.length ||
    campaigns.length >= MAX_CAMPAIGNS ||
    mailboxes.length >= MAX_MAILBOXES ||
    links.length >= MAX_LINKS;
  report.truncated = truncated;
  const linksComplete = links.length < MAX_LINKS;

  const key = (mailboxId: string, date: string) => `${mailboxId}|${date}`;
  const usedByMailboxDay = new Map<string, number>();
  const timesByMailboxDay = new Map<string, number[]>();
  const pending = new Set<string>();
  const perKey = new Map<string, number>();

  for (const s of slots) {
    const c = campaignsById.get(s.campaign_id);
    if (!c) continue;
    const at = new Date(s.scheduled_at);
    const localDay = wallClock(at, zoneOf(c.timezone)).date;
    const offset = daysBetween(today, localDay);
    const k = `${s.campaign_lead_id}|${s.step_position}`;
    pending.add(k);
    perKey.set(k, (perKey.get(k) ?? 0) + 1);

    const w = inWindow(at, c);
    if (!w.ok) add(report, w.nonSendingDay ? 'slot_non_sending_day' : 'slot_outside_hours');
    if (at.getTime() < pastCutoff) add(report, 'slot_in_past');
    if (linksComplete && !linksByCampaign.get(c.id)?.has(s.mailbox_id)) add(report, 'slot_inbox_unassigned');
    const m = mailboxesById.get(s.mailbox_id);
    if (m && (m.paused || m.detached)) add(report, 'slot_inbox_paused');
    if (c.paused) add(report, 'slot_campaign_paused');
    if (offset > horizon) add(report, 'slot_beyond_horizon');
    if (localDay >= today) {
      const mk = key(s.mailbox_id, localDay);
      usedByMailboxDay.set(mk, (usedByMailboxDay.get(mk) ?? 0) + 1);
      if (!timesByMailboxDay.has(mk)) timesByMailboxDay.set(mk, []);
      timesByMailboxDay.get(mk)!.push(at.getTime());
    }
  }

  const duplicates = [...perKey.values()].filter((n) => n > 1).length;
  if (duplicates) add(report, 'duplicate_slot', duplicates);

  for (const [mk, used] of usedByMailboxDay) {
    const [mailboxId, date] = mk.split('|') as [string, string];
    const m = mailboxesById.get(mailboxId);
    if (m && used > limitOn(m, date)) add(report, 'over_capacity');
  }

  // The planner chains each send at least `wait` after the previous one's real (jittered) time.
  for (const [mk, times] of timesByMailboxDay) {
    const m = mailboxesById.get(mk.split('|')[0]!);
    if (!m || !m.wait_minutes || times.length < 2) continue;
    const gap = m.wait_minutes * 60_000;
    times.sort((a, b) => a - b);
    for (let i = 1; i < times.length; i++) if (times[i]! - times[i - 1]! < gap) add(report, 'min_gap_violation');
  }

  const failedRebuilds = await count(
    db,
    `select count(*) as n from mailcrm_job
      where kind = 'recalculate_global' and status = 'failed' and created_at >= now() - interval '24 hours'`,
  );
  if (failedRebuilds) add(report, 'global_rebuild_failed');

  if (totalSlots) {
    // Fix: the daily horizon top-up keeps a quiet queue current, so it counts as fresh too.
    const fresh = [
      parseIso(await getSetting<string | null>(SETTING.globalRecalcFinishedAt, null)),
      parseIso(await getSetting<string | null>(SETTING.horizonExtendedAt, null)),
    ]
      .filter((d): d is Date => !!d)
      .map((d) => d.getTime());
    const latest = fresh.length ? Math.max(...fresh) : null;
    if (latest === null || latest < realNow - STALE_REBUILD_HOURS * 3_600_000) add(report, 'global_rebuild_stale');
  }

  let unscheduledDue = 0;
  if (!truncated) {
    const steps = await rows<{ id: string; campaign_id: string; position: number; wait_days: number; sequence_type: string }>(
      db,
      'select id, campaign_id, position, wait_days, sequence_type from mailcrm_step limit $1',
      [MAX_LINKS],
    );
    const stepAt = new Map(steps.map((s) => [`${s.campaign_id}|${s.position}`, s]));
    const activeIds = campaigns.filter((c) => !c.paused && linksByCampaign.get(c.id)?.size).map((c) => c.id);
    const missingByCampaign = new Map<string, number>();
    if (activeIds.length) {
      const eligible = await rows<{ id: string; campaign_id: string; last_sent: number; last_sent_at: Date | null }>(
        db,
        `select cl.id, cl.campaign_id, coalesce(max(e.step_position), -1)::int as last_sent, max(e.sent_at) as last_sent_at
           from mailcrm_campaign_lead cl
           join mailcrm_lead l on l.id = cl.lead_id
           join mailcrm_campaign c on c.id = cl.campaign_id
           left join mailcrm_email_log e on e.lead_id = cl.lead_id and e.campaign_id = cl.campaign_id
          where cl.campaign_id = any($1::uuid[]) and ${ELIGIBLE_SQL} and ${RELEASED_SQL}
          group by cl.id, cl.campaign_id
          order by cl.id
          limit $2`,
        [activeIds, MAX_ELIGIBLE],
      );
      // ASAP campaigns plan a personalized step only once that lead's copy exists (planner.stepsPerLead).
      const written = new Set(
        (
          await rows<{ campaign_lead_id: string; step_id: string }>(
            db,
            'select campaign_lead_id, step_id from mailcrm_custom_email where campaign_lead_id = any($1::uuid[])',
            [eligible.map((e) => e.id)],
          )
        ).map((r) => `${r.campaign_lead_id}|${r.step_id}`),
      );
      const capacityCache = new Map<string, boolean>();
      for (const r of eligible) {
        const c = campaignsById.get(r.campaign_id);
        if (!c) continue;
        const next = r.last_sent + 1;
        const step = stepAt.get(`${r.campaign_id}|${next}`);
        if (!step) continue;
        if (pending.has(`${r.id}|${next}`)) continue;
        if (step.sequence_type === 'personalized' && c.custom_sequence_mode === 'asap' && !written.has(`${r.id}|${step.id}`)) continue;
        if (r.last_sent_at) {
          // A follow-up past the rolling horizon is unscheduled on purpose.
          const sentDay = wallClock(new Date(r.last_sent_at), zoneOf(c.timezone)).date;
          const due = nextBusinessDate(sentDay, daysOf(c), step.wait_days ?? 0);
          if (daysBetween(today, due) > horizon) continue;
        }
        if (!capacityCache.has(r.campaign_id)) {
          let free = false;
          for (const mailboxId of linksByCampaign.get(r.campaign_id) ?? []) {
            const m = mailboxesById.get(mailboxId);
            if (stopped(m)) continue;
            for (let d = 0; d < CAPACITY_LOOKAHEAD_DAYS && !free; d++) {
              const day = addDays(today, d);
              if ((usedByMailboxDay.get(key(mailboxId, day)) ?? 0) < limitOn(m!, day)) free = true;
            }
            if (free) break;
          }
          capacityCache.set(r.campaign_id, free);
        }
        if (!capacityCache.get(r.campaign_id)) continue;
        missingByCampaign.set(r.campaign_id, (missingByCampaign.get(r.campaign_id) ?? 0) + 1);
        add(report, 'missing_next_step');
      }
    }
    unscheduledDue = [...missingByCampaign.values()].reduce((a, b) => a + b, 0);

    // Some mailboxes full while one that could take this demand sits idle.
    const demand = new Set([...missingByCampaign.entries()].filter(([, n]) => n > 0).map(([id]) => id));
    if (demand.size) {
      let saturated = false;
      for (let d = 0; d < HALF_INBOX_DAYS && !saturated; d++) {
        const day = addDays(today, d);
        for (const m of mailboxes) {
          if (stopped(m)) continue;
          const used = usedByMailboxDay.get(key(m.id, day)) ?? 0;
          if (used > 0 && used >= limitOn(m, day)) {
            saturated = true;
            break;
          }
        }
      }
      if (saturated) {
        for (const [mailboxId, campaignIds] of campaignsByMailbox) {
          if (stopped(mailboxesById.get(mailboxId))) continue;
          if (![...campaignIds].some((id) => demand.has(id))) continue;
          let load = 0;
          for (let d = 0; d < HALF_INBOX_DAYS; d++) load += usedByMailboxDay.get(key(mailboxId, addDays(today, d))) ?? 0;
          if (load === 0) add(report, 'half_inbox_underuse');
        }
      }
    }
  }

  const activeMailboxIds = new Set<string>();
  for (const c of campaigns) if (!c.paused) for (const id of linksByCampaign.get(c.id) ?? []) activeMailboxIds.add(id);
  report.efficiency = await efficiency(db, {
    mailboxes,
    activeMailboxIds,
    usedByMailboxDay,
    key,
    today,
    unscheduledDue: truncated ? 0 : unscheduledDue,
    truncated,
  });
  if (report.efficiency.bad) add(report, 'idle_capacity_with_demand');

  return finalize(report);
}

/** Capacity in use against the work waiting for it; low use only matters at real volume. */
async function efficiency(
  db: Q,
  a: {
    mailboxes: MailboxRow[];
    activeMailboxIds: Set<string>;
    usedByMailboxDay: Map<string, number>;
    key: (mailboxId: string, date: string) => string;
    today: string;
    unscheduledDue: number;
    truncated: boolean;
  },
): Promise<Efficiency> {
  let capacity = 0;
  let placed = 0;
  for (let d = 0; d < EFFICIENCY_WINDOW_DAYS; d++) {
    const day = addDays(a.today, d);
    for (const m of a.mailboxes) {
      if (!a.activeMailboxIds.has(m.id)) continue;
      placed += a.usedByMailboxDay.get(a.key(m.id, day)) ?? 0;
      if (!stopped(m)) capacity += limitOn(m, day);
    }
  }
  const eligibleEnrollments = await count(
    db,
    `select count(*) as n from mailcrm_campaign_lead cl
       join mailcrm_lead l on l.id = cl.lead_id
       join mailcrm_campaign c on c.id = cl.campaign_id
      where ${ELIGIBLE_SQL} and ${RELEASED_SQL}`,
  );
  const utilizationPct = capacity ? Math.round((100 * placed) / capacity) : 100;
  const volumeOk = !a.truncated && eligibleEnrollments >= EFFICIENCY_MIN_ENROLLMENTS;
  return {
    windowDays: EFFICIENCY_WINDOW_DAYS,
    capacity,
    placed,
    utilizationPct,
    unscheduledDue: a.unscheduledDue,
    eligibleEnrollments,
    volumeOk,
    bad: volumeOk && a.unscheduledDue > 0 && utilizationPct < EFFICIENCY_MIN_UTILIZATION,
  };
}

// ---- State: the last run and a ring of per-day counters ----

export interface AuditDay {
  runs: number;
  violations: number;
  repairs: number;
  byCode: Record<string, number>;
}

export interface AuditState {
  lastRunAt: string | null;
  lastResult: 'ok' | 'violations' | null;
  days: Record<string, AuditDay>;
}

export async function readAuditState(): Promise<AuditState> {
  const raw = await getSetting<Partial<AuditState> | null>(SETTING.queueAuditState, null);
  const days: Record<string, AuditDay> = {};
  const src = raw && typeof raw.days === 'object' && raw.days ? raw.days : {};
  for (const k of Object.keys(src).sort().slice(-MAX_DAYS)) {
    const d = (src as Record<string, Partial<AuditDay>>)[k];
    if (!d || typeof d !== 'object') continue;
    const byCode: Record<string, number> = {};
    for (const [code, n] of Object.entries(d.byCode ?? {}).slice(0, MAX_BY_CODE)) {
      if ((REASON_CODES as readonly string[]).includes(code)) byCode[code] = Number(n) || 0;
    }
    days[k] = { runs: Number(d.runs) || 0, violations: Number(d.violations) || 0, repairs: Number(d.repairs) || 0, byCode };
  }
  return {
    lastRunAt: typeof raw?.lastRunAt === 'string' ? raw.lastRunAt : null,
    lastResult: raw?.lastResult === 'ok' || raw?.lastResult === 'violations' ? raw.lastResult : null,
    days,
  };
}

const blankDay = (): AuditDay => ({ runs: 0, violations: 0, repairs: 0, byCode: {} });

async function recordAuditState(report: AuditReport): Promise<void> {
  const state = await readAuditState();
  const day = new Date().toISOString().slice(0, 10);
  const row = state.days[day] ?? blankDay();
  row.runs += 1;
  if (report.violated) {
    row.violations += 1;
    for (const [code, n] of Object.entries(report.violations)) row.byCode[code] = (row.byCode[code] ?? 0) + n;
    row.byCode = Object.fromEntries(Object.entries(row.byCode).slice(0, MAX_BY_CODE));
  }
  const days = Object.fromEntries(
    Object.keys(state.days)
      .sort()
      .slice(-MAX_DAYS)
      .map((k) => [k, state.days[k]!]),
  );
  days[day] = row;
  await setSetting(SETTING.queueAuditState, {
    lastRunAt: report.generatedAt,
    lastResult: report.violated ? 'violations' : 'ok',
    days,
  } satisfies AuditState);
}

/** Kept trials only: a rejected trial changed nothing. */
async function bumpRepairs(): Promise<void> {
  const state = await readAuditState();
  const day = new Date().toISOString().slice(0, 10);
  const row = state.days[day] ?? blankDay();
  row.repairs += 1;
  state.days[day] = row;
  await setSetting(SETTING.queueAuditState, state);
}

// ---- Snapshot (stored on incidents; ids hashed with this install's salt) ----

const hashId = (salt: string, id: string): string => createHmac('sha256', salt).update(id).digest('hex').slice(0, 12);

function dayBucket(offset: number): string {
  if (offset < 0) return 'past';
  if (offset === 0) return 'today';
  return offset <= 7 ? `d${offset}` : 'later';
}

export async function buildSnapshot(report: AuditReport): Promise<Record<string, unknown>> {
  const salt = await instanceSalt();
  const now = await mailcrmNow();
  const today = now.toISOString().slice(0, 10);
  const mode = await queueMode();
  const counts = (
    await pool.query<{ campaigns: string; mailboxes: string; slots: string; enrollments: string; backlog: string }>(
      `select (select count(*) from mailcrm_campaign) as campaigns,
              (select count(*) from mailcrm_mailbox) as mailboxes,
              (select count(*) from mailcrm_queue_slot) as slots,
              (select count(*) from mailcrm_campaign_lead) as enrollments,
              (select count(*) from mailcrm_job where status in ('queued', 'running')) as backlog`,
    )
  ).rows[0]!;
  const slotRows = (
    await pool.query<SlotRow & { timezone: string | null; enrollment_status: string; interest_status: string | null }>(
      `select s.campaign_lead_id, s.campaign_id, s.mailbox_id, s.step_position, s.scheduled_at, s.position_in_day,
              c.timezone, cl.enrollment_status, cl.interest_status
         from mailcrm_queue_slot s
         join mailcrm_campaign c on c.id = s.campaign_id
         join mailcrm_campaign_lead cl on cl.id = s.campaign_lead_id
        order by s.id limit 5000`,
    )
  ).rows;
  const byBucket: Record<string, number> = {};
  const byStep: Record<string, number> = {};
  const sample: Record<string, unknown>[] = [];
  for (const s of slotRows) {
    const offset = daysBetween(today, wallClock(new Date(s.scheduled_at), zoneOf(s.timezone)).date);
    const b = dayBucket(offset);
    byBucket[b] = (byBucket[b] ?? 0) + 1;
    byStep[String(s.step_position)] = (byStep[String(s.step_position)] ?? 0) + 1;
    if (sample.length < MAX_SAMPLE) {
      sample.push({
        leadHash: hashId(salt, s.campaign_lead_id),
        campaignHash: hashId(salt, s.campaign_id),
        mailboxHash: hashId(salt, s.mailbox_id),
        stepPosition: s.step_position,
        dayOffset: offset,
        position: s.position_in_day,
        status: s.enrollment_status,
        interest: s.interest_status,
      });
    }
  }
  const finishedAt = parseIso(await getSetting<string | null>(SETTING.globalRecalcFinishedAt, null));
  const eff = report.efficiency;
  return {
    generatedAt: iso(new Date()),
    counts: {
      campaigns: Number(counts.campaigns),
      mailboxes: Number(counts.mailboxes),
      slots: Number(counts.slots),
      enrollments: Number(counts.enrollments),
    },
    queue: {
      mode,
      horizonDays: horizonDaysFor(mode),
      auditTruncated: report.truncated,
      repairPending: !!report.repairPending,
      globalRecalcAgeHours: finishedAt ? Math.round((Date.now() - finishedAt.getTime()) / 360_000) / 10 : null,
      durableBacklog: Number(counts.backlog),
      eligibleEnrollments: eff?.eligibleEnrollments ?? 0,
      capacityWindow: eff?.capacity ?? 0,
      placedWindow: eff?.placed ?? 0,
      utilizationPct: eff?.utilizationPct ?? 0,
      unscheduledDue: eff?.unscheduledDue ?? 0,
      volumeOk: !!eff?.volumeOk,
    },
    slots: {
      total: Number(counts.slots),
      scanned: slotRows.length,
      byDayBucket: byBucket,
      byStepPosition: byStep,
      duplicates: report.violations.duplicate_slot ?? 0,
      missingNextStep: report.violations.missing_next_step ?? 0,
    },
    sample,
  };
}

// ---- Incidents ----

export interface IncidentDto {
  id: string;
  codes: string[];
  severity: string;
  status: string;
  summary: Record<string, unknown>;
  detectedAt: string;
  resolvedAt: string | null;
  updatedAt: string;
}

interface IncidentRow {
  id: string;
  codes: string[];
  severity: string;
  status: string;
  summary: Record<string, unknown>;
  detected_at: Date;
  resolved_at: Date | null;
  updated_at: Date;
}

const incidentDto = (r: IncidentRow): IncidentDto => ({
  id: r.id,
  codes: r.codes,
  severity: r.severity,
  status: r.status,
  summary: r.summary,
  detectedAt: new Date(r.detected_at).toISOString(),
  resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
  updatedAt: new Date(r.updated_at).toISOString(),
});

const sameCodes = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** One open incident per set of codes: seen again, it is updated in place. */
async function upsertIncident(report: AuditReport, mode: QueueMode, snapshot: Record<string, unknown>): Promise<string> {
  const open = (
    await pool.query<IncidentRow>(
      `select * from mailcrm_queue_incident where status = 'open' order by detected_at desc limit 20`,
    )
  ).rows;
  const match = open.find((i) => sameCodes(i.codes, report.codes));
  if (match) {
    await pool.query(
      `update mailcrm_queue_incident
          set severity = $2, summary = summary || $3::jsonb, updated_at = now()
        where id = $1`,
      [match.id, report.severity, JSON.stringify({ mode, lastSeenAt: report.generatedAt, counts: report.violations, after: snapshot })],
    );
    return match.id;
  }
  const r = await pool.query<{ id: string }>(
    `insert into mailcrm_queue_incident (codes, severity, summary, status) values ($1, $2, $3::jsonb, 'open') returning id`,
    [report.codes, report.severity, JSON.stringify({ mode, firstSeenAt: report.generatedAt, counts: report.violations, before: snapshot })],
  );
  return r.rows[0]!.id;
}

async function mergeIncidentSummary(id: string, patch: Record<string, unknown>): Promise<void> {
  await pool.query(`update mailcrm_queue_incident set summary = summary || $2::jsonb, updated_at = now() where id = $1`, [
    id,
    JSON.stringify(patch),
  ]);
}

async function resolveOpenIncidents(snapshot: Record<string, unknown>): Promise<number> {
  const r = await pool.query(
    `update mailcrm_queue_incident
        set status = 'resolved', resolved_at = now(), updated_at = now(),
            summary = summary || jsonb_build_object('resolvedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'after', $1::jsonb)
      where id in (select id from mailcrm_queue_incident where status = 'open' order by detected_at desc limit 50)`,
    [JSON.stringify(snapshot)],
  );
  return r.rowCount ?? 0;
}

async function pruneIncidents(): Promise<void> {
  await pool.query(
    `delete from mailcrm_queue_incident where id in (
       select id from mailcrm_queue_incident where detected_at < now() - make_interval(days => $1)
        order by detected_at limit $2)`,
    [INCIDENT_RETENTION_DAYS, INCIDENT_PRUNE_BATCH],
  );
  const total = Number((await pool.query<{ n: string }>('select count(*) as n from mailcrm_queue_incident')).rows[0]?.n ?? 0);
  const excess = Math.min(Math.max(total - INCIDENT_MAX_ROWS, 0), INCIDENT_PRUNE_BATCH);
  if (excess) {
    await pool.query(
      `delete from mailcrm_queue_incident where id in (select id from mailcrm_queue_incident order by detected_at limit $1)`,
      [excess],
    );
  }
}

export async function listIncidents(limit = 20): Promise<IncidentDto[]> {
  return (
    await pool.query<IncidentRow>('select * from mailcrm_queue_incident order by detected_at desc, id desc limit $1', [limit])
  ).rows.map(incidentDto);
}

/** A mode change, recorded as an info event (resolved at once, never counted as open). */
export async function recordModeSwitch(from: QueueMode, to: QueueMode, source: string, extra: Record<string, unknown> = {}): Promise<void> {
  await pool.query(
    `insert into mailcrm_queue_incident (codes, severity, summary, status, resolved_at)
     values ($1, 'info', $2::jsonb, 'resolved', now())`,
    [to === 'legacy' ? ['mode_switched_to_legacy'] : [], JSON.stringify({ event: 'mode_switch', from, to, source, ...extra })],
  );
}

// ---- Repair ----

/** Lower is better: broken rules (not the horizon bound), then unscheduled demand, then fewer placed. */
export function healthScore(report: AuditReport): [number, number, number] {
  const rules = Object.entries(report.violations)
    .filter(([code]) => code !== 'slot_beyond_horizon')
    .reduce((a, [, n]) => a + n, 0);
  return [rules, report.efficiency?.unscheduledDue ?? 0, -(report.efficiency?.placed ?? 0)];
}

/** Strictly better (a tie is not an improvement). */
export function scoreBetter(after: [number, number, number], before: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (after[i] !== before[i]) return after[i]! < before[i]!;
  return false;
}

/** A rebuild is queued, running or just finished: its queue still shows the old placement. */
async function repairPending(): Promise<boolean> {
  const active = Number(
    (
      await pool.query<{ n: string }>(
        `select count(*) as n from mailcrm_job
          where kind in ('recalculate_global', 'recalculate_campaign') and status in ('queued', 'running')`,
      )
    ).rows[0]?.n ?? 0,
  );
  if (active) return true;
  const finished = parseIso(await getSetting<string | null>(SETTING.globalRecalcFinishedAt, null));
  return !!finished && Date.now() - finished.getTime() < REPAIR_GRACE_MINUTES * 60_000;
}

async function trialDue(): Promise<boolean> {
  const last = parseIso(await getSetting<string | null>(SETTING.queueAuditLastRepairAt, null));
  return !last || Date.now() - last.getTime() >= REPAIR_COOLDOWN_MINUTES * 60_000;
}

export interface TrialResult {
  applied: boolean;
  before: number[];
  after: number[] | null;
  slots: number | null;
  error: string | null;
}

class RejectTrial extends Error {}

/** Plan the whole queue with the legacy engine in one transaction; keep it only if it scores better. */
async function trialLegacyRebuild(before: AuditReport): Promise<TrialResult> {
  const result: TrialResult = { applied: false, before: healthScore(before), after: null, slots: null, error: null };
  try {
    await transaction(async (db) => {
      const stats = await rebuildIn(db, { mode: 'legacy' });
      const after = await runAudit(db, { recordState: false, horizonDays: LEGACY_HORIZON_DAYS });
      result.after = healthScore(after);
      result.slots = stats.totalSlots;
      result.applied = scoreBetter(healthScore(after), healthScore(before));
      if (!result.applied) throw new RejectTrial();
    });
  } catch (err) {
    if (!(err instanceof RejectTrial)) {
      logger.error({ err }, 'MailCRM queue audit: legacy trial failed');
      result.error = err instanceof Error ? err.name : 'Error';
    }
  }
  if (result.applied) await setSetting(SETTING.globalRecalcFinishedAt, new Date().toISOString());
  return result;
}

function winStamps(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string') : [];
}

export async function recentLegacyWins(): Promise<number> {
  const cutoff = Date.now() - FALLBACK_WINDOW_DAYS * DAY_MS;
  return winStamps(await getSetting<unknown>(SETTING.queueAuditLegacyWins, [])).filter((s) => (parseIso(s)?.getTime() ?? 0) >= cutoff)
    .length;
}

async function recordLegacyWin(): Promise<number> {
  const cutoff = Date.now() - FALLBACK_WINDOW_DAYS * DAY_MS;
  const stamps = winStamps(await getSetting<unknown>(SETTING.queueAuditLegacyWins, [])).filter(
    (s) => (parseIso(s)?.getTime() ?? 0) >= cutoff,
  );
  stamps.push(iso(new Date()));
  await setSetting(SETTING.queueAuditLegacyWins, stamps.slice(-50));
  return stamps.length;
}

/** A recent failed global rebuild with no later success, and not before the owner's last switch back. */
async function repairFailed(): Promise<boolean> {
  const r = (
    await pool.query<{ failed: Date | null; completed: Date | null }>(
      `select (select max(created_at) from mailcrm_job
                where kind = 'recalculate_global' and status = 'failed' and created_at >= now() - interval '24 hours') as failed,
              (select max(finished_at) from mailcrm_job
                where kind = 'recalculate_global' and status = 'completed' and finished_at is not null) as completed`,
    )
  ).rows[0];
  if (!r?.failed) return false;
  const failed = new Date(r.failed).getTime();
  if (r.completed && new Date(r.completed).getTime() >= failed) return false;
  const cleared = parseIso(await getSetting<string | null>(SETTING.queueAuditLatchClearedAt, null));
  return !cleared || failed > cleared.getTime();
}

export async function isLatched(): Promise<boolean> {
  return (await getSetting<unknown>(SETTING.queueAuditLegacyLatched, false)) === true;
}

async function maybeFallback(mode: QueueMode, incidentCodes: string[], trial: TrialResult | null): Promise<boolean> {
  if (mode !== 'v2' || (await isLatched())) return false;
  const wins = await recentLegacyWins();
  let trigger: string;
  if (wins >= FALLBACK_WINS) trigger = 'legacy_better';
  else if (await repairFailed()) trigger = 'repair_failed';
  else return false;
  await setSetting(SETTING.queueMode, 'legacy');
  await setSetting(SETTING.queueAuditLegacyLatched, true);
  await recordModeSwitch(mode, 'legacy', 'audit_fallback', { trigger, legacyWins: wins, reasonCodes: incidentCodes, trial });
  logger.warn({ trigger, wins }, 'MailCRM queue audit switched the engine to legacy');
  return true;
}

/** Owner switch (POST /health/queue-mode). Going back to v2 clears the latch. */
export async function setQueueMode(requested: QueueMode): Promise<{ ok: true; mode: QueueMode; changed: boolean }> {
  const current = await queueMode();
  const changed = current !== requested;
  if (changed) await setSetting(SETTING.queueMode, requested);
  if (requested === 'v2') {
    await setSetting(SETTING.queueAuditLegacyLatched, false);
    await setSetting(SETTING.queueAuditLatchClearedAt, new Date().toISOString());
  }
  if (changed) {
    await recordModeSwitch(current, requested, 'owner');
    // Fix: Quickly waited for the next change to replan; the new engine plans the queue now.
    await requestGlobalRecalc('queue_mode');
  }
  return { ok: true, mode: requested, changed };
}

/** The durable handler: audit, record, repair (v2 + repair mode), then maybe latch to legacy. */
export async function handleAuditJob(): Promise<AuditReport> {
  const mode = await queueMode();
  try {
    const report = await runAudit();
    if (report.violated) {
      report.repairPending = await repairPending();
      const snapshot = await buildSnapshot(report);
      const incidentId = await upsertIncident(report, mode, snapshot);
      await pruneIncidents();
      let trial: TrialResult | null = null;
      if (mode === 'v2' && !report.repairPending && (await auditMode()) === 'repair' && (await trialDue())) {
        trial = await trialLegacyRebuild(report);
        let wins = await recentLegacyWins();
        if (trial.applied) {
          wins = await recordLegacyWin();
          await bumpRepairs();
        }
        await setSetting(SETTING.queueAuditLastRepairAt, new Date().toISOString());
        await mergeIncidentSummary(incidentId, { trial, legacyWins: wins });
      }
      if (mode === 'v2' && !report.repairPending) await maybeFallback(mode, report.codes, trial);
    } else {
      await resolveOpenIncidents(await buildSnapshot(report));
      await pruneIncidents();
    }
    return report;
  } catch (err) {
    logger.error({ err }, 'MailCRM queue audit job failed');
    await pool
      .query(
        `insert into mailcrm_queue_incident (codes, severity, summary, status) values ($1, 'critical', $2::jsonb, 'open')`,
        [['queue_audit_error'], JSON.stringify({ mode, errorType: 'audit_job_error', at: iso(new Date()) })],
      )
      .catch(() => undefined);
    throw err;
  }
}

/** What Health and Settings → Queue engine show. */
export async function queueHealth(): Promise<{
  mode: QueueMode;
  auditMode: AuditMode;
  latched: boolean;
  lastAuditAt: string | null;
  lastResult: string | null;
  repairs: number;
  legacyWins: number;
  unresolvedIncidents: number;
  lastIncident: { detectedAt: string; codes: string[]; resolved: boolean } | null;
  legacyAvailable: true;
}> {
  const state = await readAuditState();
  const open = Number(
    (await pool.query<{ n: string }>(`select count(*) as n from mailcrm_queue_incident where status = 'open'`)).rows[0]?.n ?? 0,
  );
  const last = (
    await pool.query<IncidentRow>('select * from mailcrm_queue_incident order by detected_at desc, id desc limit 1')
  ).rows[0];
  return {
    mode: await queueMode(),
    auditMode: await auditMode(),
    latched: await isLatched(),
    lastAuditAt: state.lastRunAt,
    lastResult: state.lastResult,
    repairs: Object.values(state.days).reduce((a, d) => a + d.repairs, 0),
    legacyWins: await recentLegacyWins(),
    unresolvedIncidents: open,
    lastIncident: last
      ? { detectedAt: new Date(last.detected_at).toISOString(), codes: last.codes, resolved: last.status !== 'open' }
      : null,
    legacyAvailable: true,
  };
}

registerJob('queue_audit', async () => {
  await handleAuditJob();
});

let auditTimer: NodeJS.Timeout | null = null;
const askForAudit = () =>
  void enqueueJob('queue_audit', {}, { dedupeKey: 'queue_audit' }).catch((err) =>
    logger.warn({ err }, 'MailCRM could not queue the queue audit'),
  );

onMailcrmLifecycle({
  start: () => {
    auditTimer = setInterval(askForAudit, AUDIT_INTERVAL_MS);
  },
  stop: () => {
    if (auditTimer) clearInterval(auditTimer);
    auditTimer = null;
  },
});
