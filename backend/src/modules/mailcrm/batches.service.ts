import type { PoolClient } from 'pg';
import { logger } from '../../config/logger';
import { many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { splitBatches } from '../../lib/wacrm-campaign';
import {
  campaignZone,
  instantToLocal,
  localToInstant,
  mailcrmBatchStatus,
  newBatchSlot,
  newBatchSlots,
  parseSlot,
  planBatches,
  rescheduleRestOnSendingDays,
  type BatchContext,
  type BatchSlot,
  type MailcrmBatchStatus,
  type PrevBatch,
  type ScheduleEntry,
} from './batch-schedule';
import { ELIGIBLE_SQL } from './campaign-lead-status';
import { enqueueJob, registerJob } from './jobs';
import { onMailcrmLifecycle } from './lifecycle';
import { requestReserveLeads } from './queue/requests';
import { mailcrmNow } from './time';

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
 */

interface CampaignFacts {
  id: string;
  paused: boolean;
  batch_size: number;
  timezone: string | null;
  sending_days: number[];
  sending_hours_start: string;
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

const FACTS_SQL = 'select id, paused, batch_size, timezone, sending_days, sending_hours_start from mailcrm_campaign where id = $1';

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

/** Put each enrollment (in order) into the batch at the same index. */
async function setBatches(db: Db, ids: string[], batchIds: string[]): Promise<void> {
  if (!ids.length) return;
  await db.query(
    `update mailcrm_campaign_lead cl set batch_id = t.b, updated_at = now()
       from unnest($1::uuid[], $2::uuid[]) as t(id, b) where cl.id = t.id`,
    [ids, batchIds],
  );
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
}

export async function listBatches(campaignId: string): Promise<BatchesDto> {
  const c = await campaignFacts(null, campaignId);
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
  const maxNo = Number(
    (await db.query<{ n: number | null }>('select max(batch_no) as n from mailcrm_campaign_batch where campaign_id = $1', [campaignId])).rows[0]?.n ?? 0,
  );
  const extra = Math.max(0, sizes.length - open.length);
  const added = await insertBatches(db, campaignId, maxNo, newBatchSlots(prevOf(open[open.length - 1], ctx.tz), extra, ctx), ctx.tz);
  const targets = [...open.slice(0, sizes.length).map((b) => b.id), ...added];
  const batchOf: string[] = [];
  sizes.forEach((size, k) => {
    for (let i = 0; i < size; i++) batchOf.push(targets[k]!);
  });
  await setBatches(db, leads, batchOf);
  await tidyBatches(db, campaignId);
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
  if (released) logger.info({ released }, 'MailCRM released campaign batches');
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

onMailcrmLifecycle({
  start: () => {
    void sweep();
    sweepTimer = setInterval(() => void sweep(), SWEEP_MS);
  },
  stop: () => {
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
  },
});
