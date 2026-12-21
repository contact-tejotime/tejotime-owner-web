import type { PoolClient } from 'pg';
import { logger } from '../../config/logger';
import { many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { splitBatches } from '../../lib/wacrm-campaign';
import {
  MAX_BATCH_SIZE,
  autoBatchSize,
  campaignZone,
  cutByEligible,
  instantToLocal,
  localToInstant,
  mailcrmBatchStatus,
  newBatchSlot,
  newBatchSlots,
  parseSlot,
  planAutoBatches,
  planBatches,
  rescheduleRestOnSendingDays,
  sendingDayOnOrAfter,
  usablePerDay,
  windowSends,
  windowStartLabel,
  type BatchContext,
  type BatchSlot,
  type MailcrmBatchStatus,
  type PrevBatch,
  type ScheduleEntry,
} from './batch-schedule';
import { ELIGIBLE_SQL } from './campaign-lead-status';
import { enqueueJob, registerJob } from './jobs';
import { onMailcrmLifecycle } from './lifecycle';
import { holdQueueLock } from './queue/lock';
import { parseTime } from './queue/placement';
import { requestAutoReplan, requestReserveLeads } from './queue/requests';
import { effectiveDailyLimit, type RampInput } from './ramp';
import { addDays, mailcrmNow, wallClock, wallSecondsToUtc } from './time';

/**
 * Campaign batches (0060, owner 2026-12-14; docs/mailcrm.md §5A.7). Every campaign cuts its leads
 * into batches of its batch size, in the order they were added; each batch has a date and time, or
 * none (Manual). A batch's leads get queue slots only once it is released: by the minute sweep once
 * its time has come and the campaign is running, or by "Send now". Then they send at the mailboxes'
 * own pace, like any lead. Batches don't wait for each other (as WACRM's since 2026-12-14): a
 * batch goes at its time whatever the earlier ones are doing, and the planner takes released leads
 * earliest batch first.
 *
 * Every write to a campaign's batches holds that campaign's batch lock, so two imports can't
 * overfill one batch, and the sweep never releases a batch while an import is still adding to it
 * (the import's leads would be released but never handed to the planner).
 *
 * Automatic batches (0064, owner 2026-12-21; docs/mailcrm.md §5A.8): with `batch_auto` on, the
 * re-plan job below works out every batch's size and time from the mailboxes' daily limits and the
 * steps, so a day's first emails and follow-ups together stay within the limit. With it off, the
 * typed batch size and editable times above are used as before.
 */

interface CampaignFacts {
  id: string;
  paused: boolean;
  batch_size: number;
  batch_auto: boolean;
  timezone: string | null;
  sending_days: number[];
  sending_hours_start: string;
  sending_hours_end: string;
}

interface BatchRow {
  id: string;
  batch_no: number;
  scheduled_at: Date | null;
  released_at: Date | null;
  released_by: 'time' | 'manual' | 'existing' | null;
}

type Db = Pick<PoolClient, 'query'>;

/** Held until the transaction ends. Taken after the queue lock wherever both are held. */
export async function lockBatches(db: Db, campaignId: string): Promise<void> {
  await db.query(`select pg_advisory_xact_lock(hashtext('mailcrm_batches:' || $1::text))`, [campaignId]);
}

const FACTS_SQL = `select id, paused, batch_size, batch_auto, timezone, sending_days, sending_hours_start, sending_hours_end
                     from mailcrm_campaign where id = $1`;

async function campaignFacts(db: Db | null, id: string): Promise<CampaignFacts> {
  const row = db ? (await db.query<CampaignFacts>(FACTS_SQL, [id])).rows[0] : await one<CampaignFacts>(FACTS_SQL, [id]);
  if (!row) throw Errors.notFound('Campaign not found');
  return row;
}

const contextOf = (c: CampaignFacts, now: Date): BatchContext => ({
  tz: campaignZone(c.timezone),
  now,
  windowStart: c.sending_hours_start,
  sendingDays: c.sending_days,
});

const prevOf = (b: BatchRow | undefined, tz: string): PrevBatch | null =>
  b ? { slot: b.scheduled_at ? instantToLocal(b.scheduled_at, tz) : null, releasedAt: b.released_at } : null;

const toInstant = (slot: ScheduleEntry, tz: string): Date | null => (slot ? localToInstant(slot, tz) : null);

/** New batch rows numbered after `afterNo`; their ids in order. */
async function insertBatches(db: Db, campaignId: string, afterNo: number, slots: ScheduleEntry[], tz: string): Promise<string[]> {
  if (!slots.length) return [];
  const { rows } = await db.query<{ id: string; batch_no: number }>(
    `insert into mailcrm_campaign_batch (campaign_id, batch_no, scheduled_at)
     select $1, t.n, t.at from unnest($2::int[], $3::timestamptz[]) as t(n, at)
     returning id, batch_no`,
    [campaignId, slots.map((_, i) => afterNo + i + 1), slots.map((s) => toInstant(s, tz))],
  );
  return rows.sort((a, b) => a.batch_no - b.batch_no).map((r) => r.id);
}

/** Put each enrollment (in order) into the batch at the same index. Rows already there are left alone. */
async function setBatches(db: Db, ids: string[], batchIds: string[]): Promise<void> {
  if (!ids.length) return;
  await db.query(
    `update mailcrm_campaign_lead cl set batch_id = t.b, updated_at = now()
       from unnest($1::uuid[], $2::uuid[]) as t(id, b) where cl.id = t.id and cl.batch_id is distinct from t.b`,
    [ids, batchIds],
  );
}

/**
 * Cut `leadIds` (in order) into batches: lead i goes into batch `batchIndex[i]`, and batch k has the
 * time `slots[k]`. The campaign's batches not yet sent are reused in their order (their ids stay, so
 * the Leads tab's batch filter keeps working) with their times set to the new ones; extra batches
 * are added after the last; batches left empty, released ones emptied by the re-plan included, are
 * removed and the rest numbered again.
 */
async function recutOpenBatches(db: Db, campaignId: string, leadIds: string[], batchIndex: number[], slots: ScheduleEntry[], tz: string): Promise<void> {
  const open = (
    await db.query<BatchRow>(
      `select id, batch_no, scheduled_at, released_at, released_by from mailcrm_campaign_batch
        where campaign_id = $1 and released_at is null order by batch_no`,
      [campaignId],
    )
  ).rows;
  const reused = open.slice(0, slots.length);
  const retimed = reused
    .map((b, k) => ({ id: b.id, at: toInstant(slots[k] ?? null, tz), was: b.scheduled_at }))
    .filter((x) => (x.at?.getTime() ?? null) !== (x.was?.getTime() ?? null));
  if (retimed.length) {
    await db.query(
      `update mailcrm_campaign_batch b set scheduled_at = t.at, updated_at = now()
         from unnest($1::uuid[], $2::timestamptz[]) as t(id, at) where b.id = t.id`,
      [retimed.map((x) => x.id), retimed.map((x) => x.at)],
    );
  }
  const maxNo = Number(
    (await db.query<{ n: number | null }>('select max(batch_no) as n from mailcrm_campaign_batch where campaign_id = $1', [campaignId])).rows[0]?.n ?? 0,
  );
  const added = await insertBatches(db, campaignId, maxNo, slots.slice(reused.length), tz);
  const targets = [...reused.map((b) => b.id), ...added];
  await setBatches(db, leadIds, batchIndex.map((k) => targets[k]!));
  await tidyBatches(db, campaignId);
}

// ---- Assigning new leads ------------------------------------------------------------------------

/**
 * Put just-enrolled leads into batches, in the order they were added (`seq`): first the open batch
 * (the campaign's last batch, when not yet sent and not full), then new batches of the batch size,
 * each timed after the one before (batch-schedule.ts newBatchSlot). Runs in the enrolling
 * transaction, so the leads and their batches commit together.
 */
export async function assignToBatches(db: Db, campaignId: string, campaignLeadIds: string[]): Promise<void> {
  if (!campaignLeadIds.length) return;
  await lockBatches(db, campaignId);
  const c = await campaignFacts(db, campaignId);
  const ctx = contextOf(c, await mailcrmNow());
  const ordered = (
    await db.query<{ id: string }>('select id from mailcrm_campaign_lead where id = any($1::uuid[]) order by seq', [campaignLeadIds])
  ).rows.map((r) => r.id);
  const last = (
    await db.query<BatchRow & { n: number }>(
      `select b.id, b.batch_no, b.scheduled_at, b.released_at, b.released_by,
              (select count(*) from mailcrm_campaign_lead x where x.batch_id = b.id)::int as n
         from mailcrm_campaign_batch b where b.campaign_id = $1 order by b.batch_no desc limit 1`,
      [campaignId],
    )
  ).rows[0];
  const room = last && !last.released_at ? c.batch_size - last.n : 0;
  const { intoOpen, newSizes } = planBatches(room, ordered.length, c.batch_size);
  const newIds = await insertBatches(db, campaignId, last?.batch_no ?? 0, newBatchSlots(prevOf(last, ctx.tz), newSizes.length, ctx), ctx.tz);
  const target: string[] = [];
  for (let i = 0; i < intoOpen; i++) target.push(last!.id);
  newSizes.forEach((size, k) => {
    for (let i = 0; i < size; i++) target.push(newIds[k]!);
  });
  await setBatches(db, ordered, target);
}

// ---- Reading ------------------------------------------------------------------------------------

export interface BatchDto {
  id: string;
  number: number;
  leads: number;
  /** Leads that have had their first email of this campaign. */
  firstSent: number;
  /** Leads that can be sent to and haven't had their first email yet. */
  waiting: number;
  scheduledAt: string | null;
  /** Local to the campaign's zone; null for a Manual batch. */
  date: string | null;
  time: string | null;
  releasedAt: string | null;
  releasedBy: 'time' | 'manual' | 'existing' | null;
  status: MailcrmBatchStatus;
  /** For a Manual batch, the time "Set a time" starts on. */
  suggested: BatchSlot | null;
}

export interface BatchesDto {
  campaignId: string;
  batchSize: number;
  /** The zone the times are in: the campaign's, or UTC when it has none (as its window). */
  timezone: string;
  campaignState: 'not_started' | 'paused' | 'running';
  batches: BatchDto[];
  /** The batch that goes next: the earliest time not yet released, else the first Manual one. */
  next: { id: string; number: number; scheduledAt: string | null } | null;
  /** Leads in batches not yet released. */
  waitingLeads: number;
  /** Automatic batches (0064): whether they are on, and the figures the size comes from. */
  auto: AutoSummary;
}

export interface AutoSummary {
  on: boolean;
  /** Leads a batch takes once the mailboxes are fully warmed up: usablePerDay ÷ emailsPerLead. */
  batchSize: number;
  /** Sends a day the campaign's sending mailboxes allow (their limits, held to what their window fits). */
  dailyLimit: number;
  /** The share of it batches plan into (AUTO_BATCH_HEADROOM). */
  usablePerDay: number;
  /** One email per step. */
  emailsPerLead: number;
}

export async function listBatches(campaignId: string): Promise<BatchesDto> {
  const c = await campaignFacts(null, campaignId);
  const inputs = await autoInputs(null, c.id);
  const dailyLimit = inputs.mailboxes.reduce((n, m) => n + steadyCapacity(m, c), 0);
  const emailsPerLead = inputs.stepWaits === null ? 0 : inputs.stepWaits.length + 1;
  const now = await mailcrmNow();
  const ctx = contextOf(c, now);
  const started = await one<{ yes: boolean }>('select exists (select 1 from mailcrm_email_log where campaign_id = $1) as yes', [campaignId]);
  const rows = await many<BatchRow & { leads: string; first_sent: string; waiting: string }>(
    `select b.id, b.batch_no, b.scheduled_at, b.released_at, b.released_by,
            count(cl.id) as leads,
            count(cl.id) filter (where sent.yes) as first_sent,
            count(cl.id) filter (where not sent.yes and ${ELIGIBLE_SQL}) as waiting
       from mailcrm_campaign_batch b
       join mailcrm_campaign c on c.id = b.campaign_id
       left join mailcrm_campaign_lead cl on cl.batch_id = b.id
       left join mailcrm_lead l on l.id = cl.lead_id
       left join lateral (
         select exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id) as yes
       ) sent on true
      where b.campaign_id = $1
      group by b.id
      order by b.batch_no`,
    [campaignId],
  );
  const batches: BatchDto[] = rows.map((b, i) => {
    const local = b.scheduled_at ? instantToLocal(b.scheduled_at, ctx.tz) : null;
    let suggested: BatchSlot | null = null;
    if (!b.released_at && !b.scheduled_at) {
      const before = prevOf(rows[i - 1], ctx.tz);
      // A Manual batch after a Manual batch would suggest Manual again; start from today instead.
      suggested = newBatchSlot(before && !before.releasedAt && !before.slot ? null : before, ctx);
    }
    return {
      id: b.id,
      number: b.batch_no,
      leads: Number(b.leads),
      firstSent: Number(b.first_sent),
      waiting: Number(b.waiting),
      scheduledAt: b.scheduled_at ? b.scheduled_at.toISOString() : null,
      date: local?.date ?? null,
      time: local?.time ?? null,
      releasedAt: b.released_at ? b.released_at.toISOString() : null,
      releasedBy: b.released_by,
      status: mailcrmBatchStatus({ released: !!b.released_at, waitingFirst: Number(b.waiting), hasTime: !!b.scheduled_at }, c.paused),
      suggested,
    };
  });
  const open = batches.filter((b) => !b.releasedAt);
  const timed = open.filter((b) => b.scheduledAt).sort((a, b) => a.scheduledAt!.localeCompare(b.scheduledAt!) || a.number - b.number);
  const nextBatch = timed[0] ?? open[0] ?? null;
  return {
    campaignId,
    batchSize: c.batch_size,
    timezone: ctx.tz,
    campaignState: !c.paused ? 'running' : started?.yes ? 'paused' : 'not_started',
    batches,
    next: nextBatch ? { id: nextBatch.id, number: nextBatch.number, scheduledAt: nextBatch.scheduledAt } : null,
    waitingLeads: open.reduce((n, b) => n + b.leads, 0),
    auto: {
      on: c.batch_auto,
      batchSize: autoBatchSize(dailyLimit, emailsPerLead),
      dailyLimit,
      usablePerDay: usablePerDay(dailyLimit),
      emailsPerLead,
    },
  };
}

// ---- Editing ------------------------------------------------------------------------------------

async function batchForUpdate(db: Db, campaignId: string, batchId: string): Promise<BatchRow> {
  const { rows } = await db.query<BatchRow>(
    `select id, batch_no, scheduled_at, released_at, released_by from mailcrm_campaign_batch
      where id = $1 and campaign_id = $2 for update`,
    [batchId, campaignId],
  );
  if (!rows[0]) throw Errors.notFound('Batch not found');
  return rows[0];
}

const autoTimes = () =>
  new AppError(
    409,
    'BATCH_AUTO',
    "Batch times are worked out automatically. Turn off 'Plan batches automatically' in the campaign's Settings to set them by hand.",
  );

const alreadySent = (b: BatchRow) =>
  new AppError(409, 'BATCH_RELEASED', `Batch ${b.batch_no} has already gone, so its time can't change and it can't be sent again.`);

/**
 * A batch's time, or Manual (date and time both null). `rest`: also put every later batch not yet
 * sent on the next sending days after it, one a day, at its time ("Save and reschedule the rest").
 * A batch already released can't change (409 BATCH_RELEASED).
 */
export async function editBatchTime(
  campaignId: string,
  batchId: string,
  body: { date: string | null; time: string | null; rest?: boolean },
): Promise<BatchesDto> {
  const slot = parseSlot(body.date, body.time);
  if (slot === undefined) {
    throw Errors.validation('Give a date and a time, or neither to make the batch Manual', [{ field: 'date', message: 'Not a date and time' }]);
  }
  let due = false;
  await transaction(async (db) => {
    await lockBatches(db, campaignId);
    const c = await campaignFacts(db, campaignId);
    if (c.batch_auto) throw autoTimes();
    const tz = campaignZone(c.timezone);
    const b = await batchForUpdate(db, campaignId, batchId);
    if (b.released_at) throw alreadySent(b);
    const changes: Array<{ id: string; at: Date | null }> = [{ id: b.id, at: toInstant(slot, tz) }];
    if (body.rest && slot) {
      const later = (
        await db.query<BatchRow>(
          `select id, batch_no, scheduled_at, released_at, released_by from mailcrm_campaign_batch
            where campaign_id = $1 and batch_no > $2 and released_at is null order by batch_no`,
          [campaignId, b.batch_no],
        )
      ).rows;
      const list = rescheduleRestOnSendingDays([slot, ...later.map((x) => prevOf(x, tz)!.slot)], 0, c.sending_days);
      later.forEach((x, k) => changes.push({ id: x.id, at: toInstant(list[k + 1] ?? null, tz) }));
    }
    await db.query(
      `update mailcrm_campaign_batch b set scheduled_at = t.at, updated_at = now()
         from unnest($1::uuid[], $2::timestamptz[]) as t(id, at) where b.id = t.id`,
      [changes.map((x) => x.id), changes.map((x) => x.at)],
    );
    const now = await mailcrmNow();
    due = !c.paused && changes.some((x) => x.at !== null && x.at <= now);
  });
  // A time set in the past goes at once rather than at the next minute's sweep.
  if (due) await requestBatchRelease();
  return listBatches(campaignId);
}

/** The enrollments of these batches that the planner may place now. */
async function eligibleIn(db: Db, batchIds: string[]): Promise<string[]> {
  if (!batchIds.length) return [];
  return (
    await db.query<{ id: string }>(
      `select cl.id from mailcrm_campaign_lead cl
         join mailcrm_lead l on l.id = cl.lead_id
         join mailcrm_campaign c on c.id = cl.campaign_id
        where cl.batch_id = any($1::uuid[]) and ${ELIGIBLE_SQL}
        order by cl.seq`,
      [batchIds],
    )
  ).rows.map((r) => r.id);
}

/**
 * "Send now": release the batch at once, Manual or timed (early), and hand its leads to the
 * planner. Only while the campaign runs (409 CAMPAIGN_NOT_RUNNING): a paused campaign sends nothing.
 * `queued`: how many of its leads went to the planner (those that can be sent to).
 */
export async function sendBatchNow(campaignId: string, batchId: string): Promise<BatchesDto & { queued: number }> {
  const ids = await transaction(async (db) => {
    await lockBatches(db, campaignId);
    const c = await campaignFacts(db, campaignId);
    const b = await batchForUpdate(db, campaignId, batchId);
    if (b.released_at) throw alreadySent(b);
    if (c.paused) {
      const { rows } = await db.query<{ yes: boolean }>('select exists (select 1 from mailcrm_email_log where campaign_id = $1) as yes', [campaignId]);
      throw new AppError(
        409,
        'CAMPAIGN_NOT_RUNNING',
        rows[0]?.yes ? 'The campaign is paused. Resume it first, then send the batch.' : 'The campaign has not started. Start it first, then send the batch.',
      );
    }
    await db.query(`update mailcrm_campaign_batch set released_at = $2, released_by = 'manual', updated_at = now() where id = $1`, [
      b.id,
      await mailcrmNow(),
    ]);
    return eligibleIn(db, [b.id]);
  });
  if (ids.length) await requestReserveLeads(campaignId, ids);
  return { ...(await listBatches(campaignId)), queued: ids.length };
}

// ---- Batch size, time zone, removals ------------------------------------------------------------

/**
 * A new batch size: the leads of batches not yet sent are cut again, in the order they were added.
 * Those batches keep their numbers and times in order; extra batches get times after the last of
 * them, and batches left empty are removed. Batches already sent keep their leads.
 */
export async function resizeBatches(db: Db, campaignId: string, batchSize: number): Promise<void> {
  await lockBatches(db, campaignId);
  const c = await campaignFacts(db, campaignId);
  const ctx = contextOf(c, await mailcrmNow());
  const open = (
    await db.query<BatchRow>(
      `select id, batch_no, scheduled_at, released_at, released_by from mailcrm_campaign_batch
        where campaign_id = $1 and released_at is null order by batch_no`,
      [campaignId],
    )
  ).rows;
  if (!open.length) return;
  const leads = (
    await db.query<{ id: string }>(
      `select cl.id from mailcrm_campaign_lead cl join mailcrm_campaign_batch b on b.id = cl.batch_id
        where cl.campaign_id = $1 and b.released_at is null order by b.batch_no, cl.seq`,
      [campaignId],
    )
  ).rows.map((r) => r.id);
  const sizes = splitBatches(leads.length, batchSize);
  // The batches kept have their own times; the extra ones follow the last of them.
  const kept = open.slice(0, sizes.length).map((b) => prevOf(b, ctx.tz)!.slot);
  const extra = newBatchSlots(prevOf(open[open.length - 1], ctx.tz), Math.max(0, sizes.length - open.length), ctx);
  const batchIndex: number[] = [];
  sizes.forEach((size, k) => {
    for (let i = 0; i < size; i++) batchIndex.push(k);
  });
  await recutOpenBatches(db, campaignId, leads, batchIndex, [...kept, ...extra], ctx.tz);
}

/** A new time zone: every batch not yet sent keeps its local date and time, as WACRM's do. */
export async function rezoneBatches(db: Db, campaignId: string, fromTz: string | null, toTz: string | null): Promise<void> {
  const from = campaignZone(fromTz);
  const to = campaignZone(toTz);
  if (from === to) return;
  await lockBatches(db, campaignId);
  const rows = (
    await db.query<{ id: string; scheduled_at: Date }>(
      `select id, scheduled_at from mailcrm_campaign_batch
        where campaign_id = $1 and released_at is null and scheduled_at is not null`,
      [campaignId],
    )
  ).rows;
  if (!rows.length) return;
  await db.query(
    `update mailcrm_campaign_batch b set scheduled_at = t.at, updated_at = now()
       from unnest($1::uuid[], $2::timestamptz[]) as t(id, at) where b.id = t.id`,
    [rows.map((r) => r.id), rows.map((r) => localToInstant(instantToLocal(r.scheduled_at, from), to))],
  );
}

/**
 * After leads leave a campaign: batches left with no leads are removed, and the rest numbered
 * 1, 2, 3… again in their order. Queue slots never point at a batch, so renumbering moves nothing.
 */
export async function tidyBatches(db: Db, campaignId: string): Promise<void> {
  await lockBatches(db, campaignId);
  await db.query(
    `delete from mailcrm_campaign_batch b
      where b.campaign_id = $1 and not exists (select 1 from mailcrm_campaign_lead cl where cl.batch_id = b.id)`,
    [campaignId],
  );
  // One statement: the deferrable unique (campaign_id, batch_no) is checked at its end (0060).
  await db.query(
    `update mailcrm_campaign_batch b set batch_no = o.rn, updated_at = now()
       from (select id, row_number() over (order by batch_no)::int as rn from mailcrm_campaign_batch where campaign_id = $1) o
      where o.id = b.id and b.batch_no <> o.rn`,
    [campaignId],
  );
}

// ---- Automatic batches (0064) --------------------------------------------------------------------

interface AutoMailbox {
  id: string;
  max_per_day: number;
  wait_minutes: number;
  ramp_up_enabled: boolean;
  ramp_up_start: number;
  ramp_up_step: number;
  ramp_up_started_at: Date | null;
  ramp_up_paused_at: Date | null;
  paused: boolean;
  created_at: Date;
}

const rampOf = (m: AutoMailbox): RampInput => ({
  maxPerDay: m.max_per_day,
  rampUpEnabled: m.ramp_up_enabled,
  rampUpStart: m.ramp_up_start,
  rampUpStep: m.ramp_up_step,
  rampUpStartedAt: m.ramp_up_started_at,
  rampUpPausedAt: m.ramp_up_paused_at,
  paused: m.paused,
  createdAt: m.created_at,
});

type Window = Pick<CampaignFacts, 'sending_hours_start' | 'sending_hours_end'>;

/** A mailbox's sends on a full day once warmed up: its limit, held to what the campaign's window fits. */
const steadyCapacity = (m: AutoMailbox, w: Window): number =>
  Math.min(m.max_per_day, windowSends(w.sending_hours_start, w.sending_hours_end, m.wait_minutes));

/**
 * What the automatic plan reads: the campaign's sending mailboxes (not paused, not detached: the
 * planner's own list, planner.ts loadScheduling) and the waits of its steps after the first (null
 * when it has no step).
 */
async function autoInputs(db: Db | null, campaignId: string): Promise<{ mailboxes: AutoMailbox[]; stepWaits: number[] | null }> {
  const read = async <T extends object>(sql: string): Promise<T[]> =>
    db ? (await db.query<T>(sql, [campaignId])).rows : many<T>(sql, [campaignId]);
  const mailboxes = await read<AutoMailbox>(
    `select m.id, m.max_per_day, m.wait_minutes, m.ramp_up_enabled, m.ramp_up_start, m.ramp_up_step,
            m.ramp_up_started_at, m.ramp_up_paused_at, m.paused, m.created_at
       from mailcrm_campaign_mailbox cm join mailcrm_mailbox m on m.id = cm.mailbox_id
      where cm.campaign_id = $1 and not m.paused and not m.detached
      order by cm.position, m.id`,
  );
  const steps = await read<{ wait_days: number }>('select wait_days from mailcrm_step where campaign_id = $1 order by position');
  return { mailboxes, stepWaits: steps.length ? steps.slice(1).map((x) => x.wait_days) : null };
}

/** The automatic batch size of a campaign now: its mailboxes' full days ÷ its emails per lead (0 with no step or no mailbox). */
export async function autoBatchSizeFor(db: Db | null, campaignId: string): Promise<number> {
  const c = await campaignFacts(db, campaignId);
  const { mailboxes, stepWaits } = await autoInputs(db, campaignId);
  if (stepWaits === null) return 0;
  return Math.min(MAX_BATCH_SIZE, autoBatchSize(mailboxes.reduce((n, m) => n + steadyCapacity(m, c), 0), stepWaits.length + 1));
}

/** Sends already planned per mailbox per local date, shared by the campaigns of one re-plan pass. */
type LoadBook = Map<string, Map<string, number>>;

const bookGet = (book: LoadBook, mailboxId: string, date: string): number => book.get(mailboxId)?.get(date) ?? 0;
const bookAdd = (book: LoadBook, mailboxId: string, date: string, n: number): void => {
  let m = book.get(mailboxId);
  if (!m) book.set(mailboxId, (m = new Map()));
  m.set(date, (m.get(date) ?? 0) + n);
};

/**
 * Re-plan one automatic campaign's batches, inside the pass's transaction (the queue lock is held).
 * `projected` holds the sends earlier campaigns of this pass have just planned on shared mailboxes,
 * and gets this campaign's. Returns how many leads were taken back and whether a batch is due now.
 */
async function replanCampaign(db: PoolClient, campaignId: string, now: Date, projected: LoadBook): Promise<{ takenBack: number; due: boolean }> {
  // The campaign row before the batch lock, the order a campaign edit takes them in (its update,
  // then resizeBatches / rezoneBatches): the re-plan writes batch_size below.
  await db.query('select 1 from mailcrm_campaign where id = $1 for no key update', [campaignId]);
  await lockBatches(db, campaignId);
  const c = await campaignFacts(db, campaignId);
  if (!c.batch_auto) return { takenBack: 0, due: false };
  const { mailboxes, stepWaits } = await autoInputs(db, campaignId);
  // No step: nothing would be sent, so there is nothing to plan around.
  if (stepWaits === null) return { takenBack: 0, due: false };
  const tz = campaignZone(c.timezone);
  const clock = wallClock(now, tz);
  const today = clock.date;
  const nowMinute = Math.floor(clock.seconds / 60);
  const dayStart = wallSecondsToUtc(today, 0, tz);
  const dayEnd = wallSecondsToUtc(addDays(today, 1), 0, tz);

  // 1. The backlog. A lead whose batch went by its time on an earlier day and still hasn't had its
  // first email (none sent, none due by the end of today) was left behind by a day that was full:
  // it goes back into the plan, and its slots go. A batch sent by hand (Send now) is left as it is.
  const back = (
    await db.query<{ id: string }>(
      `select cl.id from mailcrm_campaign_lead cl
         join mailcrm_lead l on l.id = cl.lead_id
         join mailcrm_campaign c on c.id = cl.campaign_id
         join mailcrm_campaign_batch b on b.id = cl.batch_id
        where cl.campaign_id = $1
          and b.released_at < $2 and b.released_by in ('time', 'existing')
          and ${ELIGIBLE_SQL}
          and not exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id)
          and not exists (select 1 from mailcrm_queue_slot s where s.campaign_lead_id = cl.id and s.scheduled_at < $3)`,
      [campaignId, dayStart, dayEnd],
    )
  ).rows.map((r) => r.id);
  if (back.length) await db.query('delete from mailcrm_queue_slot where campaign_lead_id = any($1::uuid[])', [back]);

  // 2. The leads to cut: the taken-back ones and every lead of a batch not yet released, in the order
  // they were added. Only those that can be sent to count toward a batch's size.
  const leads = (
    await db.query<{ id: string; ok: boolean }>(
      `select cl.id, ${ELIGIBLE_SQL} as ok
         from mailcrm_campaign_lead cl
         join mailcrm_lead l on l.id = cl.lead_id
         join mailcrm_campaign c on c.id = cl.campaign_id
         left join mailcrm_campaign_batch b on b.id = cl.batch_id
        where cl.campaign_id = $1 and ((b.id is not null and b.released_at is null) or cl.id = any($2::uuid[]))
        order by cl.seq`,
      [campaignId, back],
    )
  ).rows;

  // The size a full day holds, kept as the campaign's batch size: Settings shows it, and it is the
  // starting size if Auto is turned off.
  const steady = autoBatchSize(
    mailboxes.reduce((n, m) => n + steadyCapacity(m, c), 0),
    stepWaits.length + 1,
  );
  if (steady >= 1) {
    await db.query('update mailcrm_campaign set batch_size = $2 where id = $1 and batch_size <> $2', [campaignId, Math.min(steady, MAX_BATCH_SIZE)]);
  }
  if (!leads.length) return { takenBack: back.length, due: false };

  // 3. The load already on the campaign's mailboxes: planned slots per local date (an overdue one
  // counts on today, when it will go) and today's sends, plus what earlier campaigns of this pass
  // have just planned.
  const ids = mailboxes.map((m) => m.id);
  const planned: LoadBook = new Map();
  const sentToday = new Map<string, number>();
  if (ids.length) {
    const slots = await db.query<{ mailbox_id: string; d: string; n: number }>(
      `select mailbox_id, to_char(greatest(scheduled_date, $2::date), 'YYYY-MM-DD') as d, count(*)::int as n
         from mailcrm_queue_slot where mailbox_id = any($1::uuid[]) group by 1, 2`,
      [ids, today],
    );
    for (const r of slots.rows) bookAdd(planned, r.mailbox_id, r.d, r.n);
    const sent = await db.query<{ mailbox_id: string; n: number }>(
      `select mailbox_id, count(*)::int as n from mailcrm_email_log
        where mailbox_id = any($1::uuid[]) and sent_at >= $2 and sent_at < $3 group by 1`,
      [ids, dayStart, dayEnd],
    );
    for (const r of sent.rows) sentToday.set(r.mailbox_id, r.n);
  }
  // A mailbox's sends on a date: its warm-up limit of that date (read as the planner reads it), held
  // to its window; today, to what has been sent plus the grid minutes still ahead.
  const capOf = (m: AutoMailbox, date: string): number => {
    const limit = effectiveDailyLimit(rampOf(m), new Date(`${date}T00:00:00Z`));
    const grid =
      date === today
        ? (sentToday.get(m.id) ?? 0) + windowSends(c.sending_hours_start, c.sending_hours_end, m.wait_minutes, nowMinute)
        : windowSends(c.sending_hours_start, c.sending_hours_end, m.wait_minutes);
    return Math.max(0, Math.min(limit, grid));
  };
  const capacityOn = (date: string) => mailboxes.reduce((n, m) => n + capOf(m, date), 0);
  const loadOn = (date: string) =>
    mailboxes.reduce(
      (n, m) => n + bookGet(planned, m.id, date) + bookGet(projected, m.id, date) + (date === today ? (sentToday.get(m.id) ?? 0) : 0),
      0,
    );

  // 4. The first day: today while the window is still open, and never before the day after the last
  // batch went (one batch a day).
  let firstDay = nowMinute < parseTime(c.sending_hours_end) ? today : addDays(today, 1);
  const last = (
    await db.query<{ at: Date | null }>('select max(released_at) as at from mailcrm_campaign_batch where campaign_id = $1', [campaignId])
  ).rows[0]?.at;
  if (last) {
    const after = addDays(wallClock(last, tz).date, 1);
    if (after > firstDay) firstDay = after;
  }
  const eligible = leads.map((l) => l.ok);
  const plan = planAutoBatches({
    leads: eligible.filter(Boolean).length,
    firstDay,
    sendingDays: c.sending_days,
    stepWaits,
    capacityOn,
    loadOn,
  });
  // Leads none of which can be sent to still need a batch: one on the first day, which sends nothing.
  const batches = plan.batches.length ? plan.batches : [{ date: sendingDayOnOrAfter(firstDay, c.sending_days), size: 0 }];
  const time = windowStartLabel(c.sending_hours_start);
  const slots: ScheduleEntry[] = batches.map((b) => (b.date ? { date: b.date, time } : null));

  // 5. Cut and time the batches.
  await recutOpenBatches(
    db,
    campaignId,
    leads.map((l) => l.id),
    cutByEligible(eligible, batches.map((b) => b.size)),
    slots,
    tz,
  );

  // 6. What this campaign adds goes into the shared book, spread over its mailboxes by their room,
  // so a later campaign on the same mailbox plans around it. A paused campaign sends nothing, so
  // it holds no room for itself.
  if (!c.paused) {
    for (const [date, n] of plan.added) {
      const total = capacityOn(date);
      if (total <= 0) continue;
      for (const m of mailboxes) bookAdd(projected, m.id, date, (n * capOf(m, date)) / total);
    }
  }
  const due = !c.paused && slots.some((sl) => sl !== null && localToInstant(sl, tz) <= now);
  return { takenBack: back.length, due };
}

/**
 * Re-plan the batches of every campaign with automatic batches, in priority order, in one
 * transaction under the queue lock (the take-back deletes slots, and a rebuild must not plan them
 * again meanwhile). Safe to run any number of times: the same state gives the same plan, and only
 * what changed is written. A batch whose time has come goes at once.
 */
export async function replanAutoBatches(): Promise<{ campaigns: number; takenBack: number }> {
  const now = await mailcrmNow();
  let due = false;
  const result = await transaction(async (db) => {
    await holdQueueLock(db);
    const campaigns = (
      await db.query<{ id: string }>('select id from mailcrm_campaign where batch_auto order by priority, created_at, id')
    ).rows;
    const projected: LoadBook = new Map();
    let takenBack = 0;
    for (const { id } of campaigns) {
      const r = await replanCampaign(db, id, now, projected);
      takenBack += r.takenBack;
      due ||= r.due;
    }
    return { campaigns: campaigns.length, takenBack };
  });
  if (result.takenBack) logger.info(result, 'MailCRM automatic batches took back leads left behind');
  if (due) await requestBatchRelease();
  return result;
}

registerJob('replan_auto_batches', async () => {
  await replanAutoBatches();
});

// ---- The release sweep --------------------------------------------------------------------------

const DUE_SQL = `
  from mailcrm_campaign_batch b join mailcrm_campaign c on c.id = b.campaign_id
 where b.released_at is null and b.scheduled_at is not null and b.scheduled_at <= $1 and not c.paused`;

/**
 * Release every batch whose time has come, in a running campaign, and hand its leads to the
 * planner. One conditional UPDATE per campaign is the claim, so two passes (or two processes) never
 * release a batch twice. A paused or not-started campaign's due batches wait, and go the moment
 * it is resumed (updateCampaign asks for a pass).
 */
export async function releaseDueBatches(now?: Date): Promise<{ released: number }> {
  const at = now ?? (await mailcrmNow());
  const due = await many<{ campaign_id: string }>(`select distinct b.campaign_id ${DUE_SQL} limit 500`, [at]);
  let released = 0;
  for (const { campaign_id: campaignId } of due) {
    const ids = await transaction(async (db) => {
      await lockBatches(db, campaignId);
      const { rows } = await db.query<{ id: string }>(
        `update mailcrm_campaign_batch x set released_at = $1, released_by = 'time', updated_at = now()
          where x.id in (select b.id ${DUE_SQL} and b.campaign_id = $2)
          returning x.id`,
        [at, campaignId],
      );
      released += rows.length;
      return eligibleIn(db, rows.map((r) => r.id));
    });
    if (ids.length) await requestReserveLeads(campaignId, ids);
  }
  if (released) {
    logger.info({ released }, 'MailCRM released campaign batches');
    // The next automatic batch counts from the day this one went.
    await requestAutoReplan('batches_released');
  }
  return { released };
}

registerJob('release_due_batches', async () => {
  await releaseDueBatches();
});

/** Ask for a release pass now (after Resume, or a time set in the past). */
export async function requestBatchRelease(): Promise<void> {
  await enqueueJob('release_due_batches', {}, { dedupeKey: 'release_due_batches' });
}

// Each minute, a pass is queued only when a batch is due: an indexed look, so an idle minute costs
// one query and no job row.
const SWEEP_MS = 60_000;
let sweepTimer: NodeJS.Timeout | null = null;
const sweep = async () => {
  try {
    const any = await one<{ yes: boolean }>(`select exists (select 1 ${DUE_SQL}) as yes`, [await mailcrmNow()]);
    if (any?.yes) await requestBatchRelease();
  } catch (err) {
    logger.warn({ err }, 'MailCRM could not check for due batches');
  }
};

// Automatic batches are re-planned after every change that can move a send; hourly as well, so
// a quiet campaign's plan moves on with the clock (a day that went by, a lead left behind).
const REPLAN_MS = 60 * 60_000;
let replanTimer: NodeJS.Timeout | null = null;
const askForReplan = () =>
  void requestAutoReplan('hourly').catch((err) => logger.warn({ err }, 'MailCRM could not queue the batch re-plan'));

onMailcrmLifecycle({
  start: () => {
    void sweep();
    sweepTimer = setInterval(() => void sweep(), SWEEP_MS);
    askForReplan();
    replanTimer = setInterval(askForReplan, REPLAN_MS);
  },
  stop: () => {
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
    if (replanTimer) clearInterval(replanTimer);
    replanTimer = null;
  },
});
