import type { PoolClient } from 'pg';
import { logger } from '../../../config/logger';
import { transaction } from '../../../db/pool';
import { ELIGIBLE_SQL, RELEASED_SQL } from '../campaign-lead-status';
import { effectiveDailyLimit } from '../ramp';
import { getSetting, setSetting, SETTING } from '../settings.service';
import { addDays, isValidTimeZone, mailcrmNow, wallClock, wallSecondsToUtc } from '../time';
import { holdQueueLock } from './lock';
import {
  SlotCache,
  reserveSlotsForLead,
  wallMs,
  type PlanCampaign,
  type PlanMailbox,
  type PlanStep,
  type PlannedSlot,
} from './placement';

/**
 * The projected queue (docs/mailcrm.md §Queue): every planned send is a `mailcrm_queue_slot` row,
 * and this module rebuilds those rows. Port of Quickly's queue_logic.py orchestration:
 *
 *  - rebuildAll: delete every slot and plan every schedulable lead again, campaign by campaign in
 *    priority order (or round-robin across campaigns, Settings → scheduling strategy), leads that
 *    already had a send first so their follow-ups get their dates before new leads fill the days.
 *  - recalculateCampaign: the same for one campaign, around the load other campaigns already have.
 *  - placeLeads: just these enrollments of one campaign (new leads, a verification result, …).
 *  - extendHorizon: v2 plans 45 days ahead; once a day the next days are added for every lead.
 *
 * Each runs in ONE transaction: senders keep seeing the old queue until the new one is complete, and
 * a failure leaves the old queue as it was (the durable job retries). All of them take the same
 * advisory lock, so two rebuilds never plan into the same capacity at once.
 *
 * Queue mode (Settings → Health): `v2` (the default) plans up to the horizon and ends a lead's plan
 * at a step that cannot be placed; `legacy` plans the whole sequence and skips such a step.
 */

type Db = PoolClient;
export type QueueMode = 'v2' | 'legacy';
export type SchedulingStrategy = 'priority' | 'round_robin';

export const QUEUE_HORIZON_DAYS = 45;
export const LEGACY_HORIZON_DAYS = 365;
const INSERT_BATCH = 1000;
const CHUNK = 500;

export async function queueMode(): Promise<QueueMode> {
  return (await getSetting<string>(SETTING.queueMode, 'v2')) === 'legacy' ? 'legacy' : 'v2';
}

export async function schedulingStrategy(): Promise<SchedulingStrategy> {
  return (await getSetting<string>(SETTING.schedulingStrategy, 'priority')) === 'round_robin' ? 'round_robin' : 'priority';
}

// ---- Loading ----

interface CampaignInfo {
  id: string;
  paused: boolean;
  customSequenceMode: string;
  plan: PlanCampaign;
}

interface Scheduling {
  campaign: CampaignInfo;
  mailboxes: PlanMailbox[];
  steps: PlanStep[];
}

interface MailboxRow {
  id: string;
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

const zoneOf = (tz: string | null | undefined): string => (tz && isValidTimeZone(tz) ? tz : 'UTC');

function planMailbox(m: MailboxRow): PlanMailbox {
  const ramp = {
    maxPerDay: m.max_per_day,
    rampUpEnabled: m.ramp_up_enabled,
    rampUpStart: m.ramp_up_start,
    rampUpStep: m.ramp_up_step,
    rampUpStartedAt: m.ramp_up_started_at,
    rampUpPausedAt: m.ramp_up_paused_at,
    paused: m.paused,
    createdAt: m.created_at,
  };
  return {
    id: m.id,
    waitMinutes: m.wait_minutes,
    jitterSeconds: m.jitter_seconds,
    limitOn: (date: string) => effectiveDailyLimit(ramp, new Date(`${date}T00:00:00Z`)),
  };
}

/** The campaign, its sending mailboxes (not paused, not detached) in its order, and its steps. */
async function loadScheduling(db: Db, campaignId: string): Promise<Scheduling | null> {
  const c = (
    await db.query<{
      id: string;
      paused: boolean;
      custom_sequence_mode: string;
      sending_days: number[];
      sending_hours_start: string;
      sending_hours_end: string;
      timezone: string | null;
    }>(
      `select id, paused, custom_sequence_mode, sending_days, sending_hours_start, sending_hours_end, timezone
         from mailcrm_campaign where id = $1`,
      [campaignId],
    )
  ).rows[0];
  if (!c) return null;
  const mailboxes = (
    await db.query<MailboxRow>(
      `select m.id, m.max_per_day, m.wait_minutes, m.jitter_seconds, m.ramp_up_enabled, m.ramp_up_start, m.ramp_up_step,
              m.ramp_up_started_at, m.ramp_up_paused_at, m.paused, m.created_at
         from mailcrm_campaign_mailbox cm join mailcrm_mailbox m on m.id = cm.mailbox_id
        where cm.campaign_id = $1 and not m.paused and not m.detached
        order by cm.position, m.id`,
      [campaignId],
    )
  ).rows.map(planMailbox);
  const steps = (
    await db.query<{ id: string; position: number; wait_days: number; sequence_type: string; variant_ids: string[] }>(
      `select s.id, s.position, s.wait_days, s.sequence_type,
              coalesce((select array_agg(v.id order by v.created_at, v.id) from mailcrm_step_variant v
                         where v.step_id = s.id and v.enabled), '{}') as variant_ids
         from mailcrm_step s where s.campaign_id = $1 order by s.position`,
      [campaignId],
    )
  ).rows.map((s) => ({ id: s.id, position: s.position, waitDays: s.wait_days, sequenceType: s.sequence_type, variantIds: s.variant_ids }));
  return {
    campaign: {
      id: c.id,
      paused: c.paused,
      customSequenceMode: c.custom_sequence_mode,
      plan: {
        id: c.id,
        sendingDays: c.sending_days,
        hoursStart: c.sending_hours_start,
        hoursEnd: c.sending_hours_end,
        timeZone: zoneOf(c.timezone),
      },
    },
    mailboxes,
    steps,
  };
}

interface Enrollment {
  id: string;
  lead_id: string;
  campaign_id: string;
}

interface LeadFacts {
  lastSentPosition: number;
  lastSentDate: string | null;
  preferredMailboxId: string | null;
}

/**
 * Per enrollment: the last step sent and when (campaign-local date), and the mailbox it should keep —
 * the one it was last sent from, else the one its first planned slot uses. Read the slots BEFORE they
 * are deleted.
 */
async function leadFacts(db: Db, s: Scheduling, rows: Enrollment[]): Promise<Map<string, LeadFacts>> {
  const out = new Map<string, LeadFacts>();
  if (!rows.length) return out;
  const available = new Set(s.mailboxes.map((m) => m.id));
  const sent = new Map<string, { maxPos: number; lastAt: Date | null; mailbox: string | null }>();
  const logRows = await db.query<{ lead_id: string; max_pos: number; last_at: Date | null; last_mailbox: string | null }>(
    `select lead_id, max(step_position) as max_pos, max(sent_at) as last_at,
            (array_agg(mailbox_id order by sent_at desc, id desc) filter (where mailbox_id is not null))[1] as last_mailbox
       from mailcrm_email_log where campaign_id = $1 and lead_id = any($2::uuid[]) group by lead_id`,
    [s.campaign.id, rows.map((r) => r.lead_id)],
  );
  for (const r of logRows.rows) sent.set(r.lead_id, { maxPos: r.max_pos, lastAt: r.last_at, mailbox: r.last_mailbox });
  const slotRows = await db.query<{ campaign_lead_id: string; mailbox_id: string }>(
    `select distinct on (campaign_lead_id) campaign_lead_id, mailbox_id
       from mailcrm_queue_slot where campaign_lead_id = any($1::uuid[])
      order by campaign_lead_id, step_position, created_at`,
    [rows.map((r) => r.id)],
  );
  const slotMailbox = new Map(slotRows.rows.map((r) => [r.campaign_lead_id, r.mailbox_id]));
  for (const r of rows) {
    const log = sent.get(r.lead_id);
    let preferred: string | null = null;
    if (log?.mailbox && available.has(log.mailbox)) preferred = log.mailbox;
    else if (slotMailbox.has(r.id) && available.has(slotMailbox.get(r.id)!)) preferred = slotMailbox.get(r.id)!;
    out.set(r.id, {
      lastSentPosition: log ? log.maxPos : -1,
      lastSentDate: log?.lastAt ? wallClock(log.lastAt, s.campaign.plan.timeZone).date : null,
      preferredMailboxId: preferred,
    });
  }
  return out;
}

/**
 * ASAP mode: a personalized step is planned only once the lead's own copy exists (a "use fallback"
 * row counts; the fallback text alone does not). wait_for_all never gets here with unwritten steps:
 * those leads are `needs_custom_email` and not schedulable.
 */
async function stepsPerLead(db: Db, s: Scheduling, rows: Enrollment[]): Promise<(clId: string) => PlanStep[]> {
  const personalized = s.steps.filter((st) => st.sequenceType === 'personalized');
  if (s.campaign.customSequenceMode !== 'asap' || !personalized.length || !rows.length) return () => s.steps;
  const written = new Set(
    (
      await db.query<{ campaign_lead_id: string; step_id: string }>(
        `select campaign_lead_id, step_id from mailcrm_custom_email
          where campaign_lead_id = any($1::uuid[]) and step_id = any($2::uuid[])`,
        [rows.map((r) => r.id), personalized.map((p) => p.id)],
      )
    ).rows.map((r) => `${r.campaign_lead_id}|${r.step_id}`),
  );
  return (clId) => s.steps.filter((st) => st.sequenceType !== 'personalized' || written.has(`${clId}|${st.id}`));
}

/**
 * The load already planned on these mailboxes (grouped per minute in SQL, so memory follows the send
 * grid, not the number of slots) plus today's sends. `zoneOfMailbox` says in which campaign's clock a
 * mailbox's days are counted.
 */
async function preseed(db: Db, zoneOfMailbox: Map<string, string>, now: Date, windowEnd: string, cache = new SlotCache()): Promise<SlotCache> {
  const ids = [...zoneOfMailbox.keys()];
  if (!ids.length) return cache;
  // 48 h back covers "today" in every timezone; earlier days are skipped below.
  const from = new Date(now.getTime() - 48 * 3_600_000);
  const to = new Date(Date.parse(`${windowEnd}T00:00:00Z`) + 2 * 86_400_000);
  const rows = await db.query<{ mailbox_id: string; bucket: Date; n: number; max_at: Date }>(
    `select mailbox_id, date_trunc('minute', scheduled_at) as bucket, count(*)::int as n, max(scheduled_at) as max_at
       from mailcrm_queue_slot
      where mailbox_id = any($1::uuid[]) and scheduled_at >= $2 and scheduled_at < $3
      group by 1, 2`,
    [ids, from, to],
  );
  const todayOf = new Map<string, string>();
  const today = (tz: string) => {
    let d = todayOf.get(tz);
    if (!d) todayOf.set(tz, (d = wallClock(now, tz).date));
    return d;
  };
  for (const r of rows.rows) {
    const tz = zoneOfMailbox.get(r.mailbox_id)!;
    const b = wallClock(r.bucket, tz);
    if (b.date < today(tz)) continue;
    const latest = wallClock(r.max_at, tz);
    cache.seedSlots(r.mailbox_id, b.date, Math.floor(b.seconds / 60), r.n, wallMs(latest.date, latest.seconds));
  }
  // Today's sends, counted from local midnight in the mailbox's clock.
  const byZone = new Map<string, string[]>();
  for (const [id, tz] of zoneOfMailbox) byZone.set(tz, [...(byZone.get(tz) ?? []), id]);
  for (const [tz, mailboxIds] of byZone) {
    const midnight = wallSecondsToUtc(today(tz), 0, tz);
    const sent = await db.query<{ mailbox_id: string; n: number }>(
      `select mailbox_id, count(*)::int as n from mailcrm_email_log
        where mailbox_id = any($1::uuid[]) and sent_at >= $2 group by mailbox_id`,
      [mailboxIds, midnight],
    );
    for (const r of sent.rows) cache.seedSent(r.mailbox_id, today(tz), r.n);
  }
  return cache;
}

async function insertSlots(db: Db, slots: PlannedSlot[]): Promise<void> {
  for (let i = 0; i < slots.length; i += INSERT_BATCH) {
    const b = slots.slice(i, i + INSERT_BATCH);
    await db.query(
      `insert into mailcrm_queue_slot
         (campaign_lead_id, campaign_id, step_position, mailbox_id, scheduled_date, position_in_day, scheduled_at, variant_id)
       select * from unnest($1::uuid[], $2::uuid[], $3::int[], $4::uuid[], $5::date[], $6::int[], $7::timestamptz[], $8::uuid[])`,
      [
        b.map((s) => s.campaignLeadId),
        b.map((s) => s.campaignId),
        b.map((s) => s.stepPosition),
        b.map((s) => s.mailboxId),
        b.map((s) => s.scheduledDate),
        b.map((s) => s.positionInDay),
        b.map((s) => s.scheduledAt.toISOString()),
        b.map((s) => s.variantId),
      ],
    );
  }
}

// ---- Placing ----

interface PlaceContext {
  mode: QueueMode;
  now: Date;
  cache: SlotCache;
}

function horizonFor(mode: QueueMode, s: Scheduling, now: Date): { horizonEnd: string | null; windowEnd: string } {
  const today = wallClock(now, s.campaign.plan.timeZone).date;
  return mode === 'legacy'
    ? { horizonEnd: null, windowEnd: addDays(today, LEGACY_HORIZON_DAYS) }
    : { horizonEnd: addDays(today, QUEUE_HORIZON_DAYS), windowEnd: addDays(today, QUEUE_HORIZON_DAYS) };
}

/** Plan these enrollments (already known to be schedulable, their slots already gone) into `ctx.cache`. */
async function planEnrollments(db: Db, s: Scheduling, rows: Enrollment[], facts: Map<string, LeadFacts>, ctx: PlaceContext): Promise<PlannedSlot[]> {
  if (!rows.length || !s.mailboxes.length || !s.steps.length) return [];
  const stepsFor = await stepsPerLead(db, s, rows);
  const { horizonEnd } = horizonFor(ctx.mode, s, ctx.now);
  const nowWall = wallClock(ctx.now, s.campaign.plan.timeZone);
  const out: PlannedSlot[] = [];
  for (const r of rows) {
    const f = facts.get(r.id) ?? { lastSentPosition: -1, lastSentDate: null, preferredMailboxId: null };
    out.push(
      ...reserveSlotsForLead({
        campaignLeadId: r.id,
        campaign: s.campaign.plan,
        mailboxes: s.mailboxes,
        steps: stepsFor(r.id),
        startDate: f.lastSentDate ?? nowWall.date,
        lastSentPosition: f.lastSentPosition,
        preferredMailboxId: f.preferredMailboxId,
        cache: ctx.cache,
        horizonEnd,
        skipUnplaceable: ctx.mode === 'legacy',
        now: { date: nowWall.date, seconds: nowWall.seconds },
      }),
    );
  }
  return out;
}

/** Leads that already had a send first (their follow-ups keep their dates), in the given order otherwise. */
function partialsFirst(rows: Enrollment[], facts: Map<string, LeadFacts>): Enrollment[] {
  const sent = rows.filter((r) => (facts.get(r.id)?.lastSentPosition ?? -1) >= 0);
  const fresh = rows.filter((r) => (facts.get(r.id)?.lastSentPosition ?? -1) < 0);
  return [...sent, ...fresh];
}

/** The queue lock (queue/lock.ts): one rebuild at a time, and deletes wait for it. */
const lock = (db: Db): Promise<void> => holdQueueLock(db);

/**
 * The one query every planner path chooses leads with. Only leads whose batch has been released
 * (RELEASED_SQL, 0060): a batch's leads wait for its time or "Send now". Earlier batches first, and
 * within one the order the leads were added in, so when capacity is short an earlier batch goes first.
 */
async function schedulableIn(db: Db, campaignIds: string[], only?: string[]): Promise<(Enrollment & { has_sent: boolean })[]> {
  if (!campaignIds.length) return [];
  return (
    await db.query<Enrollment & { has_sent: boolean }>(
      `select cl.id, cl.lead_id, cl.campaign_id,
              exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id) as has_sent
         from mailcrm_campaign_lead cl
         join mailcrm_lead l on l.id = cl.lead_id
         join mailcrm_campaign c on c.id = cl.campaign_id
         left join mailcrm_campaign_batch b on b.id = cl.batch_id
        where cl.campaign_id = any($1::uuid[]) and ${ELIGIBLE_SQL} and ${RELEASED_SQL}
          ${only ? 'and cl.id = any($2::uuid[])' : ''}
        order by b.batch_no nulls first, cl.seq`,
      only ? [campaignIds, only] : [campaignIds],
    )
  ).rows;
}

// ---- Entry points ----

export interface RebuildResult {
  ok: true;
  strategy: SchedulingStrategy;
  mode: QueueMode;
  campaignsProcessed: number;
  initialSlots: number;
  totalSlots: number;
}

/** Quickly's recalculate_all_campaigns: clear the whole queue and plan every schedulable lead again. */
export async function rebuildAll(): Promise<RebuildResult> {
  const result = await transaction((db) => rebuildIn(db));
  await setSetting(SETTING.globalRecalcFinishedAt, new Date().toISOString());
  logger.info(result, 'MailCRM queue rebuilt');
  return result;
}

/**
 * The rebuild itself, inside the caller's transaction. rebuildAll commits it; the queue audit's
 * repair trial (queue/audit.ts) runs it with `mode: 'legacy'`, scores the result in the same
 * transaction and rolls it back unless it is better than the queue it replaced.
 */
export async function rebuildIn(db: Db, opts: { mode?: QueueMode } = {}): Promise<RebuildResult> {
  const strategy = await schedulingStrategy();
  const mode = opts.mode ?? (await queueMode());
  const now = await mailcrmNow();
  await lock(db);
  const initialSlots = Number((await db.query<{ n: string }>('select count(*) as n from mailcrm_queue_slot')).rows[0]?.n ?? 0);
  await db.query('delete from mailcrm_queue_slot');

  const campaigns = (
    await db.query<{ id: string; paused: boolean }>('select id, paused from mailcrm_campaign order by priority, created_at, id')
  ).rows;
  const order = new Map(campaigns.map((c, i) => [c.id, i]));
  const rows = (await schedulableIn(db, campaigns.filter((c) => !c.paused).map((c) => c.id))).sort(
    (a, b) => order.get(a.campaign_id)! - order.get(b.campaign_id)!,
  );
  // c1 partial, c2 partial, …, c1 new, c2 new, … (Quickly's order_campaign_leads_prioritizing_partials)
  const ordered = [...rows.filter((r) => r.has_sent), ...rows.filter((r) => !r.has_sent)];

  if (strategy === 'round_robin') await roundRobin(db, ordered, mode, now);
  else {
    // Adjacent leads of one campaign form a group; each group plans around what earlier groups wrote.
    for (let i = 0; i < ordered.length; ) {
      let j = i;
      while (j < ordered.length && ordered[j]!.campaign_id === ordered[i]!.campaign_id) j++;
      const group = ordered.slice(i, j);
      i = j;
      const s = await loadScheduling(db, group[0]!.campaign_id);
      if (!s || !s.mailboxes.length || !s.steps.length) continue;
      const facts = await leadFacts(db, s, group);
      const cache = await preseed(db, zoneMap([s]), now, horizonFor(mode, s, now).windowEnd);
      await insertSlots(db, await planEnrollments(db, s, partialsFirst(group, facts), facts, { mode, now, cache }));
    }
  }
  const totalSlots = Number((await db.query<{ n: string }>('select count(*) as n from mailcrm_queue_slot')).rows[0]?.n ?? 0);
  return { ok: true as const, strategy, mode, campaignsProcessed: campaigns.length, initialSlots, totalSlots };
}

function zoneMap(list: Scheduling[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of list) for (const m of s.mailboxes) if (!map.has(m.id)) map.set(m.id, s.campaign.plan.timeZone);
  return map;
}

/**
 * Round-robin: each campaign in turn gets `batch` leads (total daily capacity ÷ campaigns), with one
 * load cache shared across campaigns so every placement sees every other campaign's.
 */
async function roundRobin(db: Db, ordered: Enrollment[], mode: QueueMode, now: Date): Promise<void> {
  const campaignIds = [...new Set(ordered.map((r) => r.campaign_id))];
  const data: Scheduling[] = [];
  for (const id of campaignIds) {
    const s = await loadScheduling(db, id);
    if (s && s.mailboxes.length && s.steps.length) data.push(s);
  }
  if (!data.length) return;

  const seen = new Set<string>();
  let capacity = 0;
  // Quickly sized the batch on today's (UTC) warm-up limits.
  const today = now.toISOString().slice(0, 10);
  for (const s of data) {
    for (const m of s.mailboxes) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      capacity += m.limitOn(today);
    }
  }
  const batch = Math.max(1, Math.floor(capacity / data.length));

  const byCampaign = new Map<string, Enrollment[]>(data.map((s) => [s.campaign.id, []]));
  for (const r of ordered) byCampaign.get(r.campaign_id)?.push(r);
  const facts = new Map<string, LeadFacts>();
  for (const s of data) for (const [k, v] of await leadFacts(db, s, byCampaign.get(s.campaign.id)!)) facts.set(k, v);

  const windowEnd = data.map((s) => horizonFor(mode, s, now).windowEnd).sort().pop()!;
  const cache = await preseed(db, zoneMap(data), now, windowEnd);
  const queues = new Map(data.map((s) => [s.campaign.id, [...byCampaign.get(s.campaign.id)!]]));
  const planned: PlannedSlot[] = [];
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const s of data) {
      const q = queues.get(s.campaign.id)!;
      if (!q.length) continue;
      const take = q.splice(0, batch);
      if (q.length) remaining = true;
      planned.push(...(await planEnrollments(db, s, take, facts, { mode, now, cache })));
    }
  }
  await insertSlots(db, planned);
}

/**
 * Quickly's recalculate_campaign: drop this campaign's slots and plan its schedulable leads again,
 * around the load the other campaigns already have. A paused campaign, or one with no mailbox or no
 * step, just loses its slots. A campaign that no longer exists is a no-op (a stale job).
 */
export async function recalculateCampaign(campaignId: string): Promise<{ ok: true; slots: number; deleted: number; leadsProcessed: number }> {
  const mode = await queueMode();
  const now = await mailcrmNow();
  return transaction(async (db) => {
    await lock(db);
    const s = await loadScheduling(db, campaignId);
    if (!s) return { ok: true as const, slots: 0, deleted: 0, leadsProcessed: 0 };
    const deleted = (await db.query('delete from mailcrm_queue_slot where campaign_id = $1', [campaignId])).rowCount ?? 0;
    if (s.campaign.paused || !s.mailboxes.length || !s.steps.length) {
      return { ok: true as const, slots: 0, deleted, leadsProcessed: 0 };
    }
    const cache = await preseed(db, zoneMap([s]), now, horizonFor(mode, s, now).windowEnd);
    const rows = await schedulableIn(db, [campaignId]);
    let slots = 0;
    // Two passes, keyset-chunked: leads with a send first, then the new ones.
    for (const pass of [true, false]) {
      const list = rows.filter((r) => r.has_sent === pass);
      for (let i = 0; i < list.length; i += CHUNK) {
        const chunk = list.slice(i, i + CHUNK);
        const facts = await leadFacts(db, s, chunk);
        const planned = await planEnrollments(db, s, chunk, facts, { mode, now, cache });
        await insertSlots(db, planned);
        slots += planned.length;
      }
    }
    return { ok: true as const, slots, deleted, leadsProcessed: rows.length };
  });
}

/**
 * Plan just these enrollments of one campaign (new leads, a changed verification result, a lead put
 * back to active). Their old slots are replaced; enrollments that can't be sent to lose theirs.
 * Safe to run twice: it always replaces, never adds.
 */
export async function placeLeads(campaignId: string, campaignLeadIds: string[]): Promise<{ ok: true; slots: number }> {
  if (!campaignLeadIds.length) return { ok: true, slots: 0 };
  const mode = await queueMode();
  const now = await mailcrmNow();
  return transaction(async (db) => {
    await lock(db);
    const s = await loadScheduling(db, campaignId);
    if (!s) return { ok: true as const, slots: 0 };
    let slots = 0;
    for (let i = 0; i < campaignLeadIds.length; i += CHUNK) {
      const ids = campaignLeadIds.slice(i, i + CHUNK);
      const eligible = s.campaign.paused ? [] : await schedulableIn(db, [campaignId], ids);
      const facts = await leadFacts(db, s, eligible);
      await db.query('delete from mailcrm_queue_slot where campaign_id = $1 and campaign_lead_id = any($2::uuid[])', [campaignId, ids]);
      if (!eligible.length || !s.mailboxes.length || !s.steps.length) continue;
      const cache = await preseed(db, zoneMap([s]), now, horizonFor(mode, s, now).windowEnd);
      const planned = await planEnrollments(db, s, partialsFirst(eligible, facts), facts, { mode, now, cache });
      await insertSlots(db, planned);
      slots += planned.length;
    }
    return { ok: true as const, slots };
  });
}

/**
 * v2's daily top-up (Quickly's extend_queue_horizon): for every schedulable lead whose plan stops
 * inside the horizon, add the steps that now fit. Existing slots are never moved, so running it twice
 * adds nothing the second time. Legacy plans everything at once and has nothing to extend.
 * Unlike Quickly, ASAP campaigns still leave out personalized steps that have no copy yet.
 */
export async function extendHorizon(): Promise<{ ok: true; skipped?: 'legacy'; scanned: number; toppedUp: number }> {
  const mode = await queueMode();
  if (mode === 'legacy') return { ok: true, skipped: 'legacy', scanned: 0, toppedUp: 0 };
  const now = await mailcrmNow();
  const r = await transaction(async (db) => {
    await lock(db);
    const campaigns = (
      await db.query<{ id: string }>('select id from mailcrm_campaign where not paused order by priority, created_at, id')
    ).rows;
    let scanned = 0;
    let toppedUp = 0;
    for (const { id } of campaigns) {
      const s = await loadScheduling(db, id);
      if (!s || !s.mailboxes.length || !s.steps.length) continue;
      const { windowEnd } = horizonFor(mode, s, now);
      const cache = await preseed(db, zoneMap([s]), now, windowEnd);
      const lastPosition = s.steps[s.steps.length - 1]!.position;
      const nowWall = wallClock(now, s.campaign.plan.timeZone);
      const rows = await schedulableIn(db, [id]);
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        scanned += chunk.length;
        const facts = await leadFacts(db, s, chunk);
        const planned = new Map(
          (
            await db.query<{ campaign_lead_id: string; step_position: number; scheduled_date: string; mailbox_id: string }>(
              `select distinct on (campaign_lead_id) campaign_lead_id, step_position, to_char(scheduled_date, 'YYYY-MM-DD') as scheduled_date, mailbox_id
                 from mailcrm_queue_slot where campaign_lead_id = any($1::uuid[])
                order by campaign_lead_id, step_position desc`,
              [chunk.map((r) => r.id)],
            )
          ).rows.map((r) => [r.campaign_lead_id, r]),
        );
        const stepsFor = await stepsPerLead(db, s, chunk);
        const out: PlannedSlot[] = [];
        for (const r of chunk) {
          const f = facts.get(r.id)!;
          const mat = planned.get(r.id);
          const doneUpTo = Math.max(f.lastSentPosition, mat ? mat.step_position : -1);
          if (doneUpTo >= lastPosition) continue;
          if (mat && mat.scheduled_date > windowEnd) continue;
          const startDate = mat && mat.step_position >= f.lastSentPosition ? mat.scheduled_date : (f.lastSentDate ?? nowWall.date);
          const preferred = f.preferredMailboxId ?? (mat && s.mailboxes.some((m) => m.id === mat.mailbox_id) ? mat.mailbox_id : null);
          const added = reserveSlotsForLead({
            campaignLeadId: r.id,
            campaign: s.campaign.plan,
            mailboxes: s.mailboxes,
            steps: stepsFor(r.id),
            startDate,
            lastSentPosition: doneUpTo,
            preferredMailboxId: preferred,
            cache,
            horizonEnd: windowEnd,
            skipUnplaceable: false,
            now: { date: nowWall.date, seconds: nowWall.seconds },
          });
          if (added.length) toppedUp++;
          out.push(...added);
        }
        await insertSlots(db, out);
      }
    }
    return { ok: true as const, scanned, toppedUp };
  });
  // The daily top-up keeps a quiet queue current, so the audit does not call it stale.
  await setSetting(SETTING.horizonExtendedAt, new Date().toISOString());
  return r;
}
