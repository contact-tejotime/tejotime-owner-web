import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { exec, many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { getWhatsAppMediaInfo, marketingSendingReady } from '../../integrations/whatsapp';
import { plainErrorReason } from '../../lib/whatsapp-errors';
import { costCategory, costOfCounts, costOfPhones, marketCaseSql, marketFor, type MessageCost } from '../../lib/whatsapp-cost';
import { isMediaHeaderKind } from '../../lib/wacrm-templates';
import type { VariableMapping } from '../../lib/wacrm-broadcast';
import {
  MAX_CAMPAIGN_STORES,
  MAYBE_DELIVERED_CODES,
  batchStatus,
  campaignExclusions,
  dailyQuota,
  emptyExclusionCounts,
  extendSchedule,
  headerMediaIdOf,
  instantToLocal,
  isTimeZone,
  localToInstant,
  pickWithinQuota,
  retryBatchSlot,
  retryVerdict,
  reusableHeader,
  splitBatches,
  type BatchSlot,
  type CampaignExclusion,
  type CampaignStatus,
  type RetryVerdict,
} from '../../lib/wacrm-campaign';
import { judge, storesByIds, type Judged } from '../whatsapp-marketing/audience';
import { pokeMarketingWorker } from '../whatsapp-marketing/marketing-worker';
import { setInvalid, setWhatsAppPhone } from '../whatsapp-marketing/marketing.service';
import {
  assertApproved,
  assertSendingReady,
  audienceRows,
  checkVariables,
  headerSource,
  ownMediaKey,
  prepareHeader,
  renderMessages,
  templateById,
} from './broadcasts.service';
import { findTemplateForSend, type TemplateRow } from './templates.service';

/**
 * WACRM Campaigns (docs/wacrm.md "Campaigns"): one approved template to many stores, split into
 * batches of N and sent a batch at a time — "Send now" on the next batch, or each batch by itself at
 * its own date and time (0059) — so the sender's daily limit (WHATSAPP_DAILY_CAP) is never blown in
 * one go.
 *
 * Nothing here sends a message itself. Each send of a batch (or of part of one, or of retries) is an
 * ordinary WhatsApp Messaging batch with `source = 'wacrm_campaign'` and its queued
 * `whatsapp_message` rows, written in one transaction exactly as a broadcast's are, so the same
 * background sender sends it (~1 a second, never twice, resumes after a restart) and the same
 * webhook moves its statuses and takes Stop / Interested replies. A recipient points at its
 * current message (`message_id`) and reads its status from there. Broadcasts, the dashboard and
 * WhatsApp Messaging's Failed list match `source` by equality, so none of them sees these sends.
 *
 * The rules (batches, exclusions, the daily cap, retries, the schedule, batch statuses) are pure, in
 * lib/wacrm-campaign.ts.
 */

// ---- Rows ----------------------------------------------------------------------------------------

interface CampaignRow {
  id: string;
  name: string;
  template_id: string | null;
  template_name: string;
  template_language: string;
  template_category: string | null;
  variables: Record<string, VariableMapping>;
  header_media_url: string | null;
  batch_size: number;
  total: number;
  skip_already_received: boolean;
  excluded: Partial<Record<CampaignExclusion, number>>;
  /** The zone batch times are written and shown in. (0058's auto_send / send_time are retired, 0059.) */
  timezone: string;
  status: CampaignStatus;
  quality_alert_at: Date | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

const CAMPAIGN_SELECT = `
  select c.id, c.name, c.template_id, c.template_name, c.template_language, c.template_category, c.variables,
         c.header_media_url, c.batch_size, c.total, c.skip_already_received, c.excluded, c.timezone,
         c.status, c.quality_alert_at, c.created_by, a.name as created_by_name,
         c.created_at, c.updated_at, c.completed_at
    from wacrm_campaign c
    left join admins a on a.id = c.created_by`;

async function campaignRow(id: string): Promise<CampaignRow> {
  const row = await one<CampaignRow>(`${CAMPAIGN_SELECT} where c.id = $1`, [id]);
  if (!row) throw Errors.notFound('Campaign not found');
  return row;
}

interface Counts {
  recipients: number;
  pending: number;
  /** Pending, but held back until `held_until` (a retry waiting out Meta's 24 hours). */
  held: number;
  in_flight: number;
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  failed: number;
  skipped: number;
  cancelled: number;
  opted_out: number;
  interested: number;
  held_until: Date | null;
}

/**
 * A recipient's numbers, as a funnel like a broadcast's: a read message was also delivered and
 * sent. "Failed" includes Undeliverable; "Opted out" is a store that has stopped our marketing now
 * (by a Stop reply to this campaign or anywhere else); "Remaining" is pending + on its way.
 */
const COUNT_COLUMNS = `
  count(*)::int as recipients,
  count(*) filter (where r.state = 'pending')::int as pending,
  count(*) filter (where r.state = 'pending' and r.not_before > now())::int as held,
  count(*) filter (where r.state = 'sent' and m.status in ('queued', 'sending'))::int as in_flight,
  count(*) filter (where r.state = 'sent' and m.status in ('sent', 'delivered', 'read', 'replied'))::int as sent,
  count(*) filter (where r.state = 'sent' and m.status in ('delivered', 'read', 'replied'))::int as delivered,
  count(*) filter (where r.state = 'sent' and m.status in ('read', 'replied'))::int as read,
  count(*) filter (where r.state = 'sent' and m.status = 'replied')::int as replied,
  count(*) filter (where r.state = 'undeliverable' or (r.state = 'sent' and m.status = 'failed'))::int as failed,
  count(*) filter (where r.state = 'skipped' or (r.state = 'sent' and m.status in ('skipped', 'cancelled')))::int as skipped,
  count(*) filter (where r.state = 'cancelled')::int as cancelled,
  count(*) filter (where b.whatsapp_opted_out)::int as opted_out,
  count(*) filter (where b.whatsapp_interested and r.state = 'sent' and m.status = 'replied')::int as interested,
  min(r.not_before) filter (where r.state = 'pending' and r.not_before > now()) as held_until`;

const COUNT_FROM = `
    from wacrm_campaign_recipient r
    join business b on b.id = r.business_id
    left join whatsapp_message m on m.id = r.message_id`;

function emptyCounts(): Counts {
  return {
    recipients: 0,
    pending: 0,
    held: 0,
    in_flight: 0,
    sent: 0,
    delivered: 0,
    read: 0,
    replied: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    opted_out: 0,
    interested: 0,
    held_until: null,
  };
}

function serverTestTo(): string | null {
  return env.WHATSAPP_TEST_TO.replace(/\D/g, '') || null;
}

/** "active" whose every store is sent or settled reads as completed before the sweep writes it. */
function effectiveStatus(c: CampaignRow, counts: Counts): CampaignStatus {
  if ((c.status === 'active' || c.status === 'draft') && counts.recipients > 0 && counts.pending + counts.in_flight === 0) {
    return c.status === 'draft' && counts.sent + counts.failed + counts.skipped === 0 ? 'draft' : 'completed';
  }
  return c.status;
}

/**
 * When the campaign next sends by itself: the earliest time of a batch with stores left. Batches
 * don't wait for each other (client 2026-12-14), so a by-hand batch holds nothing back; null when
 * every batch with stores left is by hand.
 */
function nextScheduledAt(batches: readonly { pending: number; scheduled_at: Date | null }[]): Date | null {
  let next: Date | null = null;
  for (const b of batches) {
    if ((Number(b.pending) || 0) > 0 && b.scheduled_at && (!next || b.scheduled_at < next)) next = b.scheduled_at;
  }
  return next;
}

function campaignDto(c: CampaignRow, counts: Counts, batches: { total: number; done: number; nextAt: Date | null }) {
  const status = effectiveStatus(c, counts);
  const live = status === 'draft' || status === 'active';
  return {
    id: c.id,
    name: c.name,
    template_id: c.template_id,
    template_name: c.template_name,
    template_language: c.template_language,
    template_category: c.template_category,
    variables: c.variables ?? {},
    header_media_url: c.header_media_url,
    batch_size: c.batch_size,
    total: c.total,
    skip_already_received: c.skip_already_received,
    /** Stores the selection matched but the campaign left out when it was made, by reason. */
    excluded: { ...emptyExclusionCounts(), ...(c.excluded ?? {}) },
    timezone: c.timezone,
    /** The next batch's own time, while the campaign runs (it may have passed: it goes within a minute). */
    next_scheduled_at: live ? batches.nextAt : null,
    status,
    counts: { ...counts, remaining: counts.pending + counts.in_flight },
    batches_total: batches.total,
    batches_done: batches.done,
    created_by_name: c.created_by_name,
    created_at: c.created_at,
    updated_at: c.updated_at,
    completed_at: c.completed_at,
  };
}

export type CampaignDto = ReturnType<typeof campaignDto>;

// ---- Who gets it ---------------------------------------------------------------------------------

/**
 * The stores (by id) that already got THIS template — sent, delivered, read or replied — by
 * WhatsApp Messaging, a broadcast, an earlier campaign or the inbox, matched by the store or by the
 * number it would be sent to now.
 */
async function alreadyReceived(items: { id: string; phone: string }[], templateName: string): Promise<Set<string>> {
  if (items.length === 0) return new Set();
  const rows = await many<{ id: string }>(
    `select x.id
       from unnest($1::uuid[], $2::text[]) as x(id, phone)
      where exists (select 1 from whatsapp_message m
                     where m.template_name = $3 and m.status in ('sent', 'delivered', 'read', 'replied')
                       and (m.business_id = x.id or m.phone = x.phone))
         or exists (select 1 from wacrm_message wm
                      join wacrm_conversation wc on wc.id = wm.conversation_id
                     where wc.business_id = x.id and wm.content_type = 'template' and wm.sender_type <> 'customer'
                       and wm.template_name = $3 and wm.status in ('sent', 'delivered', 'read'))`,
    [items.map((i) => i.id), items.map((i) => i.phone), templateName],
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * Every number our templates reached in the last 24 hours, or are about to (queued in a batch
 * that is sending): WhatsApp Messaging, broadcasts and campaigns (`whatsapp_message`), plus
 * templates sent from the WACRM inbox. Meta's limit counts unique numbers in a rolling 24 hours.
 * The customers' booking messages are not counted: they go from the customer sender, and their
 * numbers are encrypted (docs/customer-data-encryption.md).
 *
 * A failed message reached nobody, so its number is not counted (client 2026-12-25: ~40% of a
 * campaign failed, 131026/131049, and each failure held one of the 250 for a day). Meta's messaging
 * limits page, read that day: "the maximum number of unique WhatsApp user phone numbers your
 * business can DELIVER messages to … within a moving 24-hour period"; its error codes say 131026
 * "Unable to deliver" and 131049 "not delivered". No page names failures outright, so this is our
 * reading of "deliver" (docs/wacrm.md §8a). Still counted:
 *   - a message sent and not yet delivered (it may still arrive);
 *   - one delivered and reported failed after (it arrived);
 *   - a send that broke between us and Meta (MAYBE_DELIVERED_CODES): it never got a sent_at, but
 *     Meta may have it, so it counts from when it failed.
 * A send Meta refused on the spot never got a sent_at either, and is not counted.
 */
async function recentPhones(): Promise<Set<string>> {
  const rows = await many<{ phone: string }>(
    `select distinct x.phone from (
       select m.phone from whatsapp_message m
        where m.sent_at > now() - interval '24 hours'
          and (m.status <> 'failed' or m.delivered_at is not null)
       union all
       select m.phone from whatsapp_message m
        where m.status = 'failed' and m.error_code = any($1::text[])
          and m.failed_at > now() - interval '24 hours'
       union all
       select m.phone from whatsapp_message m
         join whatsapp_batch wb on wb.id = m.batch_id
        where m.status in ('queued', 'sending') and wb.status = 'sending'
       union all
       select coalesce(nullif(b.whatsapp_phone, ''), b.phone_full) as phone
         from wacrm_message wm
         join wacrm_conversation wc on wc.id = wm.conversation_id
         join business b on b.id = wc.business_id
        where wm.content_type = 'template' and wm.sender_type <> 'customer' and wm.status <> 'failed'
          and wm.created_at > now() - interval '24 hours'
     ) x
     where x.phone is not null and x.phone <> ''`,
    [[...MAYBE_DELIVERED_CODES]],
  );
  return new Set(rows.map((r) => r.phone.replace(/\D/g, '')));
}

export async function dailyCapStatus() {
  const recent = await recentPhones();
  const q = dailyQuota(env.WHATSAPP_DAILY_CAP, recent, []);
  return { cap: q.cap, used: q.used, remaining: q.remaining };
}

/** One row of the wizard's store list; `exclusion` set = left out, and why. */
export interface CampaignAudienceStore {
  id: string;
  name: string;
  phone: string | null;
  city: string | null;
  area: string | null;
  exclusion: CampaignExclusion | null;
}

async function judgeSelection(contactIds: string[] | undefined, templateName: string | null, skipAlreadyReceived: boolean) {
  const { rows, truncated } = await audienceRows({ type: 'all', contactIds });
  const judged = judge(rows);
  const received =
    templateName && skipAlreadyReceived
      ? await alreadyReceived(
          judged.filter((j) => !j.exclusion).map((j) => ({ id: j.row.id, phone: j.phone })),
          templateName,
        )
      : new Set<string>();
  const out = campaignExclusions(
    judged.map((j) => ({ id: j.row.id, exclusion: j.exclusion })),
    received,
    skipAlreadyReceived,
  );
  return { judged, truncated, ...out };
}

function audienceStore(j: Judged, reason: CampaignExclusion | null): CampaignAudienceStore {
  return {
    id: j.row.id,
    name: j.row.name?.trim() || 'Unnamed store',
    phone: j.phone ? `+${j.phone}` : null,
    city: j.row.city,
    area: j.row.area,
    exclusion: reason,
  };
}

/**
 * The Contacts step: who the selection reaches and why the rest are left out ("1,100 selected ·
 * 18 removed (10 opted out, 5 invalid, 3 duplicates)"). With `withStores`, also every store, judged
 * all together, for the tick list. With a template, the estimated charge if all were delivered.
 * With `withOrder`, the stores it reaches in the order "Create campaign" puts them into batches
 * (store i in batch floor(i / size) + 1), so the Batches step can show which store is in which batch.
 */
export async function previewAudience(input: {
  contactIds?: string[];
  templateId?: string;
  skipAlreadyReceived: boolean;
  withStores?: boolean;
  withOrder?: boolean;
}) {
  const template = input.templateId
    ? await one<{ name: string; category: string }>('select name, category from wacrm_template where id = $1', [input.templateId])
    : null;
  const sel = await judgeSelection(input.contactIds, template?.name ?? null, input.skipAlreadyReceived);
  const included = new Set(sel.included);
  const phones = sel.judged.filter((j) => included.has(j.row.id)).map((j) => j.phone);
  const testTo = serverTestTo();
  const preview = {
    count: sel.included.length,
    matched: sel.judged.length,
    excluded: sel.counts,
    truncated: sel.truncated || sel.included.length > MAX_CAMPAIGN_STORES,
    daily_cap: env.WHATSAPP_DAILY_CAP,
    cost: template ? costOfPhones(costCategory(template.category), phones.map((p) => testTo ?? p), 'estimate') : null,
  };
  const ordered = input.withOrder ? { ...preview, order: sel.included } : preview;
  if (!input.withStores) return ordered;
  const all = input.contactIds ? await judgeSelection(undefined, template?.name ?? null, input.skipAlreadyReceived) : sel;
  const stores = all.judged
    .map((j) => audienceStore(j, all.reasons.get(j.row.id) ?? null))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  return { ...ordered, stores };
}

// ---- Creating --------------------------------------------------------------------------------------

export interface CampaignInput {
  name: string;
  template_id: string;
  /** The ticked stores; absent = every store. */
  contactIds?: string[];
  variables: Record<string, VariableMapping>;
  headerMediaUrl?: string | null;
  skipAlreadyReceived: boolean;
  batchSize: number;
  /** The zone the schedule is written in. */
  timezone?: string | null;
  /**
   * Each batch's date and time, by batch number; null = by hand. Absent = every batch by hand:
   * nothing goes by itself unless asked. The wizard sends 10:00 a day apart by default.
   */
  schedule?: (BatchSlot | null)[];
  requestId?: string;
}

function checkTimeZone(tz: string): void {
  if (!isTimeZone(tz)) throw Errors.validation(`"${tz}" is not a time zone. Use one like Asia/Kolkata.`);
}

async function byRequestId(requestId: string | undefined) {
  if (!requestId) return null;
  const row = await one<{ id: string }>('select id from wacrm_campaign where request_id = $1', [requestId]);
  return row ? getCampaign(row.id) : null;
}

/**
 * "Create campaign": the template and its values are checked, the selection judged once more
 * (exclusions as of now), and the campaign, its batches (each with its time) and its stores written
 * in one transaction. Nothing is sent here: a batch goes with "Send now" or by itself at its time,
 * from the scheduler (a time already passed goes within the minute).
 */
export async function createCampaign(adminId: string, input: CampaignInput) {
  const repeat = await byRequestId(input.requestId);
  if (repeat) return repeat;

  const template = await templateById(input.template_id);
  assertApproved(template);
  await checkVariables(template, input.variables);
  if (isMediaHeaderKind(template.header_type) && !input.headerMediaUrl?.trim() && !template.header_media_key) {
    throw Errors.validation(
      `This template has ${template.header_type === 'image' ? 'an image' : `a ${template.header_type}`} header: add the file to send with it.`,
    );
  }
  const tz = input.timezone?.trim() || env.DEFAULT_TIMEZONE;
  checkTimeZone(tz);

  const sel = await judgeSelection(input.contactIds, template.name, input.skipAlreadyReceived);
  if (sel.truncated || sel.included.length > MAX_CAMPAIGN_STORES) {
    throw Errors.conflict(
      'AUDIENCE_TOO_LARGE',
      `More than ${MAX_CAMPAIGN_STORES.toLocaleString('en-US')} stores. Narrow the selection.`,
    );
  }
  if (sel.included.length === 0) throw Errors.conflict('EMPTY_AUDIENCE', 'None of the selected stores can be messaged.');

  const phoneOf = new Map(sel.judged.map((j) => [j.row.id, j.phone]));
  const sizes = splitBatches(sel.included.length, input.batchSize);
  // The wizard's schedule was made for the count it saw; a store opting out meanwhile can change
  // the number of batches. Each batch number keeps its time, and a new last batch follows a day on.
  const scheduledAt = extendSchedule(input.schedule ?? [], sizes.length).map((slot) => (slot ? localToInstant(slot, tz) : null));

  const id = await transaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `insert into wacrm_campaign (name, template_id, template_name, template_language, template_category, variables,
                                   header_media_url, batch_size, total, skip_already_received, excluded, timezone,
                                   status, request_id, created_by)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12, 'draft', $13, $14)
       on conflict (request_id) where request_id is not null do nothing
       returning id`,
      [
        input.name,
        template.id,
        template.name,
        template.language,
        template.category,
        JSON.stringify(input.variables),
        input.headerMediaUrl?.trim() || null,
        input.batchSize,
        sel.included.length,
        input.skipAlreadyReceived,
        JSON.stringify(sel.counts),
        tz,
        input.requestId ?? null,
        adminId,
      ],
    );
    if (!inserted.rows[0]) {
      // The same "Create campaign" arrived twice at once: the first one's is the answer.
      const existing = await client.query<{ id: string }>('select id from wacrm_campaign where request_id = $1', [input.requestId]);
      return { id: existing.rows[0].id, created: false };
    }
    const campaignId = inserted.rows[0].id;
    const batches = await client.query<{ id: string; batch_no: number }>(
      `insert into wacrm_campaign_batch (campaign_id, batch_no, size, scheduled_at)
       select $1, s.n, s.size, s.scheduled_at from unnest($2::int[], $3::timestamptz[]) with ordinality as s(size, scheduled_at, n)
       returning id, batch_no`,
      [campaignId, sizes, scheduledAt],
    );
    const batchIdByNo = new Map(batches.rows.map((b) => [b.batch_no, b.id]));
    // Store i (0-based, in the selection's order) is in batch floor(i / size) + 1.
    const batchIds = sel.included.map((_, i) => batchIdByNo.get(Math.floor(i / input.batchSize) + 1)!);
    await client.query(
      `insert into wacrm_campaign_recipient (campaign_id, batch_id, business_id, phone, position)
       select $1, x.batch_id, x.business_id, x.phone, x.position
         from unnest($2::uuid[], $3::uuid[], $4::text[], $5::int[]) as x(batch_id, business_id, phone, position)`,
      [campaignId, batchIds, sel.included, sel.included.map((s) => phoneOf.get(s) ?? ''), sel.included.map((_, i) => i + 1)],
    );
    return { id: campaignId, created: true };
  });
  return getCampaign(id.id);
}

// ---- Reading ---------------------------------------------------------------------------------------

interface BatchCountsRow extends Counts {
  id: string;
  batch_no: number;
  size: number;
  is_retry: boolean;
  /** When it goes by itself; null = by hand. */
  scheduled_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
}

async function batchesOf(campaignId: string): Promise<BatchCountsRow[]> {
  return many<BatchCountsRow>(
    `select cb.id, cb.batch_no, cb.size, cb.is_retry, cb.scheduled_at, cb.started_at, cb.completed_at, c.*
       from wacrm_campaign_batch cb
       left join lateral (select ${COUNT_COLUMNS} ${COUNT_FROM} where r.batch_id = cb.id) c on true
      where cb.campaign_id = $1
      order by cb.batch_no`,
    [campaignId],
  );
}

function sumCounts(rows: Counts[]): Counts {
  const out = emptyCounts();
  for (const r of rows) {
    for (const k of Object.keys(out) as (keyof Counts)[]) {
      if (k === 'held_until') {
        if (r.held_until && (!out.held_until || r.held_until < out.held_until)) out.held_until = r.held_until;
      } else {
        out[k] += Number(r[k]) || 0;
      }
    }
  }
  return out;
}

interface ReadyBatch {
  id: string;
  batch_no: number;
  scheduled_at: Date | null;
  started_at: Date | null;
}

/**
 * The campaign's batches with a store ready to go (pending, and not waiting out Meta's 24 hours), in
 * batch order. `dueBy` keeps only those whose own time has come (the sweep). Any of them may be sent:
 * batches don't wait for each other (client 2026-12-14).
 */
async function readyBatches(campaignId: string, dueBy?: Date): Promise<ReadyBatch[]> {
  return many<ReadyBatch>(
    `select cb.id, cb.batch_no, cb.scheduled_at, cb.started_at from wacrm_campaign_batch cb
      where cb.campaign_id = $1
        and ($2::timestamptz is null or cb.scheduled_at <= $2)
        and exists (select 1 from wacrm_campaign_recipient r
                     where r.batch_id = cb.id and r.state = 'pending' and (r.not_before is null or r.not_before <= now()))
      order by cb.batch_no`,
    [campaignId, dueBy ?? null],
  );
}

/** What Meta has charged for the campaign: its delivered messages, by country, plus GST. */
async function deliveredCost(c: CampaignRow): Promise<MessageCost> {
  const rows = await many<{ test_to: string | null; market: string; n: number }>(
    `select wb.test_to, ${marketCaseSql('m')} as market, count(*)::int as n
       from whatsapp_batch wb
       join whatsapp_message m on m.batch_id = wb.id
      where wb.campaign_id = $1 and m.status in ('delivered', 'read', 'replied')
      group by 1, 2`,
    [c.id],
  );
  const byMarket: Record<string, number> = {};
  for (const r of rows) {
    // A test-mode send went to the test number, so it is priced at that number's country.
    const key = r.test_to ? (marketFor(r.test_to)?.id ?? '') : r.market;
    byMarket[key] = (byMarket[key] ?? 0) + r.n;
  }
  return costOfCounts(costCategory(c.template_category), byMarket, 'delivered');
}

export async function getCampaign(id: string) {
  const c = await campaignRow(id);
  const [rows, ready, cap, cost, failed, sending] = await Promise.all([
    batchesOf(id),
    readyBatches(id),
    dailyCapStatus(),
    deliveredCost(c),
    recipientRows(id, { onlyFailed: true }),
    one<{ test_to: string | null }>(
      `select test_to from whatsapp_batch where campaign_id = $1 and status = 'sending' order by created_at desc limit 1`,
      [id],
    ),
  ]);
  const counts = sumCounts(rows);
  const status = effectiveStatus(c, counts);
  const batches = rows.map((b) => {
    const st = batchStatus(
      { recipients: Number(b.recipients) || 0, pending: Number(b.pending) || 0, inFlight: Number(b.in_flight) || 0, cancelled: Number(b.cancelled) || 0 },
      status,
      b.scheduled_at !== null,
    );
    const local = b.scheduled_at ? instantToLocal(b.scheduled_at, c.timezone) : null;
    return {
      id: b.id,
      batch_no: b.batch_no,
      size: b.size,
      is_retry: b.is_retry,
      status: st,
      /** When it goes by itself (null = by hand), and the same in the campaign's zone for the edit inputs. */
      scheduled_at: b.scheduled_at,
      scheduled_date: local?.date ?? null,
      scheduled_time: local?.time ?? null,
      started_at: b.started_at,
      completed_at: b.completed_at,
      /** Stores Send now would send: pending, less those waiting out Meta's 24 hours. Send now is offered while > 0. */
      ready: Math.max(0, (Number(b.pending) || 0) - (Number(b.held) || 0)),
      counts: { ...b, remaining: (Number(b.pending) || 0) + (Number(b.in_flight) || 0) },
    };
  });
  const verdicts = failed.map((r) => r.retry);
  const quality = failed.filter((r) => r.error_code === '131048').length;
  return {
    campaign: campaignDto(c, counts, {
      total: rows.length,
      done: batches.filter((b) => b.status === 'done').length,
      nextAt: nextScheduledAt(rows),
    }),
    batches,
    /**
     * The lowest-numbered batch with a store ready. Kept for a panel from before 2026-12-14, which
     * offered Send now on this batch only; batches no longer wait for each other, and the panel now
     * offers it on every batch whose `ready` is above 0.
     */
    next_batch_id: status === 'paused' || status === 'cancelled' ? null : (ready[0]?.id ?? null),
    daily_cap: cap,
    retry: {
      now: verdicts.filter((v) => v.kind === 'now' && v.in_retry_all).length,
      after: verdicts.filter((v) => v.kind === 'after').length,
      next_at:
        verdicts
          .filter((v) => v.kind === 'after' && v.at)
          .map((v) => v.at as Date)
          .sort((a, b) => a.getTime() - b.getTime())[0] ?? null,
      one_by_one: verdicts.filter((v) => v.kind === 'now' && !v.in_retry_all).length,
    },
    /** 131048 (spam rate limit): WhatsApp is restricting the number. Retrying makes it worse. */
    quality_alert: quality > 0 ? { count: quality, since: c.quality_alert_at } : null,
    cost,
    /** Why a sending batch is not moving, as in Broadcasts. */
    waiting: !sending
      ? null
      : !marketingSendingReady()
        ? ('sending_off' as const)
        : (sending.test_to ?? null) !== serverTestTo()
          ? ('other_server' as const)
          : null,
  };
}

export async function listCampaigns() {
  const campaigns = await many<CampaignRow>(`${CAMPAIGN_SELECT} order by c.created_at desc limit 500`);
  if (campaigns.length === 0) return { campaigns: [], daily_cap: await dailyCapStatus() };
  const ids = campaigns.map((c) => c.id);
  const perBatch = await many<Counts & { campaign_id: string; batch_id: string; scheduled_at: Date | null }>(
    `select cb.campaign_id, cb.id as batch_id, cb.scheduled_at, c.*
       from wacrm_campaign_batch cb
       left join lateral (select ${COUNT_COLUMNS} ${COUNT_FROM} where r.batch_id = cb.id) c on true
      where cb.campaign_id = any($1::uuid[])
      order by cb.campaign_id, cb.batch_no`,
    [ids],
  );
  const byCampaign = new Map<string, (Counts & { scheduled_at: Date | null })[]>();
  for (const b of perBatch) byCampaign.set(b.campaign_id, [...(byCampaign.get(b.campaign_id) ?? []), b]);
  return {
    campaigns: campaigns.map((c) => {
      const batches = byCampaign.get(c.id) ?? [];
      const done = batches.filter((b) => (Number(b.pending) || 0) + (Number(b.in_flight) || 0) === 0).length;
      return campaignDto(c, sumCounts(batches), { total: batches.length, done, nextAt: nextScheduledAt(batches) });
    }),
    daily_cap: await dailyCapStatus(),
  };
}

// ---- Recipients ------------------------------------------------------------------------------------

/** A recipient's status as the table shows it. */
export type RecipientDisplayStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'replied'
  | 'failed'
  | 'undeliverable'
  | 'skipped'
  | 'cancelled';

interface RecipientRow {
  id: string;
  batch_id: string;
  batch_no: number;
  business_id: string;
  state: string;
  skip_reason: string | null;
  attempts: number;
  not_before: Date | null;
  phone: string;
  store_name: string | null;
  whatsapp_interested: boolean;
  whatsapp_opted_out: boolean;
  whatsapp_invalid: boolean;
  message_status: string | null;
  error_code: string | null;
  error_message: string | null;
  wamid: string | null;
  reply_text: string | null;
  sent_at: Date | null;
  delivered_at: Date | null;
  read_at: Date | null;
  replied_at: Date | null;
  failed_at: Date | null;
  undeliverable_failures: number;
}

function displayStatus(r: RecipientRow, v: RetryVerdict): RecipientDisplayStatus {
  if (r.state === 'pending') return 'pending';
  if (r.state === 'undeliverable') return 'undeliverable';
  if (r.state === 'skipped') return 'skipped';
  if (r.state === 'cancelled') return 'cancelled';
  switch (r.message_status) {
    case 'queued':
    case 'sending':
      return 'sending';
    case 'skipped':
    case 'cancelled':
    case null:
      return 'skipped';
    case 'failed':
      return v.undeliverable ? 'undeliverable' : 'failed';
    default:
      return r.message_status as RecipientDisplayStatus;
  }
}

function verdictOf(r: RecipientRow, now: Date): RetryVerdict {
  return retryVerdict(
    {
      state: r.state,
      messageStatus: r.message_status,
      errorCode: r.error_code,
      failedAt: r.failed_at,
      attempts: r.attempts,
      everDelivered: Boolean(r.delivered_at || r.read_at || r.replied_at),
      undeliverableFailures: Number(r.undeliverable_failures) || 0,
    },
    now,
  );
}

function recipientDto(r: RecipientRow, now: Date) {
  const v = verdictOf(r, now);
  const status = displayStatus(r, v);
  // What went wrong, in plain words: Meta's failure, or why the campaign left the store out.
  const code = status === 'skipped' ? (r.skip_reason ?? r.error_code) : r.error_code;
  const showsError = status === 'failed' || status === 'undeliverable' || status === 'skipped';
  return {
    id: r.id,
    batch_id: r.batch_id,
    batch_no: r.batch_no,
    contact_id: r.business_id,
    name: r.store_name?.trim() || 'Unnamed store',
    phone: `+${r.phone}`,
    status,
    attempts: r.attempts,
    sent_at: r.sent_at,
    delivered_at: r.delivered_at,
    read_at: r.read_at,
    replied_at: r.replied_at,
    failed_at: r.failed_at,
    error_code: showsError ? code : null,
    error_reason: showsError && code ? plainErrorReason(code, r.error_message) : null,
    reply_text: r.reply_text,
    interested: r.whatsapp_interested && status === 'replied',
    opted_out: r.whatsapp_opted_out,
    invalid: r.whatsapp_invalid,
    /** A retry held back until then (Meta's 24 hours). */
    not_before: r.state === 'pending' && r.not_before && r.not_before > now ? r.not_before : null,
    retry: { kind: v.kind, at: v.at ?? null, reason: v.reason, in_retry_all: v.inRetryAll, action: v.action ?? null },
  };
}

export type CampaignRecipientDto = ReturnType<typeof recipientDto>;

async function recipientRows(
  campaignId: string,
  opts: { batchId?: string; ids?: string[]; onlyFailed?: boolean } = {},
): Promise<CampaignRecipientDto[]> {
  const params: unknown[] = [campaignId];
  const clauses = ['r.campaign_id = $1'];
  if (opts.batchId) {
    params.push(opts.batchId);
    clauses.push(`r.batch_id = $${params.length}`);
  }
  if (opts.ids) {
    params.push(opts.ids);
    clauses.push(`r.id = any($${params.length}::uuid[])`);
  }
  if (opts.onlyFailed) clauses.push(`r.state = 'sent' and m.status = 'failed'`);
  const rows = await many<RecipientRow>(
    `select r.id, r.batch_id, cb.batch_no, r.business_id, r.state, r.skip_reason, r.attempts, r.not_before, r.phone,
            b.name as store_name, b.whatsapp_interested, b.whatsapp_opted_out, b.whatsapp_invalid,
            m.status as message_status, m.error_code, m.error_message, m.wamid, m.reply_text,
            m.sent_at, m.delivered_at, m.read_at, m.replied_at, m.failed_at,
            -- Only for a 131026: how many of this store's sends in the campaign failed that way.
            case when m.error_code = '131026' then
              (select count(*)::int from whatsapp_message x
                 join whatsapp_batch xb on xb.id = x.batch_id
                where xb.campaign_id = r.campaign_id and x.business_id = r.business_id and x.error_code = '131026')
            else 0 end as undeliverable_failures
       from wacrm_campaign_recipient r
       join wacrm_campaign_batch cb on cb.id = r.batch_id
       join business b on b.id = r.business_id
       left join whatsapp_message m on m.id = r.message_id
      where ${clauses.join(' and ')}
      order by cb.batch_no, r.position`,
    params,
  );
  const now = new Date();
  return rows.map((r) => recipientDto(r, now));
}

export async function listRecipients(campaignId: string, opts: { batchId?: string; status?: RecipientDisplayStatus | 'interested' }) {
  await campaignRow(campaignId);
  const all = await recipientRows(campaignId, { batchId: opts.batchId });
  const recipients = !opts.status
    ? all
    : opts.status === 'interested'
      ? all.filter((r) => r.interested)
      : all.filter((r) => r.status === opts.status);
  return { recipients };
}

// ---- Sending ---------------------------------------------------------------------------------------

/**
 * One send at a time per campaign in this process (the backend is one replica, CLAUDE.md §9): the
 * order check, the daily-cap count and the queueing must not interleave for a "Send now" and the
 * scheduler's sweep. The transaction's row locks are what keep a store from being queued twice.
 */
const campaignLocks = new Map<string, Promise<unknown>>();
async function withCampaignLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = campaignLocks.get(id) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  campaignLocks.set(id, tail);
  try {
    return await run;
  } finally {
    if (campaignLocks.get(id) === tail) campaignLocks.delete(id);
  }
}

async function campaignTemplate(c: CampaignRow): Promise<TemplateRow> {
  const t = c.template_id ? await templateById(c.template_id) : await findTemplateForSend(c.template_name, c.template_language);
  if (!t) throw Errors.notFound('The template was deleted. Duplicate the campaign with another template.');
  assertApproved(t);
  return t;
}

function dailyLimitError(q: { remaining: number; needed: number; cap: number }): AppError {
  const message =
    q.remaining === 0
      ? `Today's limit is used up: ${q.cap.toLocaleString('en-US')} numbers have had a template in the last 24 hours. Wait, or send later.`
      : `Only ${q.remaining.toLocaleString('en-US')} of ${q.needed.toLocaleString('en-US')} new numbers fit in today's limit (${q.cap.toLocaleString('en-US')} in 24 hours).`;
  return new AppError(409, 'DAILY_LIMIT', message, [
    { field: 'remaining', rule: String(q.remaining), message: 'numbers left in the last 24 hours' },
    { field: 'needed', rule: String(q.needed), message: 'new numbers this send would reach' },
    { field: 'cap', rule: String(q.cap), message: 'WHATSAPP_DAILY_CAP' },
  ]);
}

export interface SendResult {
  sent: number;
  skipped: number;
  /** Ready stores left for later because of the daily cap. */
  held: number;
}

/**
 * Queue these recipients (pending, or failed and being retried) as one send: re-judge each store
 * now (a store that opted out, went invalid, now shares a number, or got this template since is
 * skipped with its reason), keep within the daily cap, render with the store's current details,
 * and write the batch and its messages in one transaction. `limit` is "Send only N now"; a
 * batch going at its own time (`auto`) takes whatever fits.
 */
async function sendRecipients(
  c: CampaignRow,
  recipientIds: string[],
  opts: { limit?: number; auto?: boolean; label: string; adminId?: string | null },
): Promise<SendResult> {
  if (recipientIds.length === 0) return { sent: 0, skipped: 0, held: 0 };
  if (opts.auto && !marketingSendingReady()) return { sent: 0, skipped: 0, held: recipientIds.length };
  assertSendingReady();
  const template = await campaignTemplate(c);
  const slots = await checkVariables(template, c.variables ?? {});

  const recips = await many<{ id: string; business_id: string }>(
    `select r.id, r.business_id from wacrm_campaign_recipient r
       where r.campaign_id = $1 and r.id = any($2::uuid[])
       order by r.position`,
    [c.id, recipientIds],
  );
  const judged = judge(await storesByIds(recips.map((r) => r.business_id)));
  const byStore = new Map(judged.map((j) => [j.row.id, j]));
  const received = c.skip_already_received
    ? await alreadyReceived(
        judged.filter((j) => !j.exclusion).map((j) => ({ id: j.row.id, phone: j.phone })),
        template.name,
      )
    : new Set<string>();

  const skips: { id: string; reason: string }[] = [];
  const ready: { id: string; phone: string; judged: Judged }[] = [];
  for (const r of recips) {
    const j = byStore.get(r.business_id);
    const reason = !j ? 'invalid' : (j.exclusion ?? (received.has(r.business_id) ? 'already_received' : null));
    if (reason || !j) skips.push({ id: r.id, reason: reason ?? 'invalid' });
    else ready.push({ id: r.id, phone: j.phone, judged: j });
  }

  const recent = await recentPhones();
  const q = dailyQuota(env.WHATSAPP_DAILY_CAP, recent, ready.map((r) => r.phone));
  let picks = ready;
  if (!q.fits) {
    if (!opts.auto && opts.limit === undefined) throw dailyLimitError(q);
    picks = pickWithinQuota(ready, recent, Math.min(q.remaining, opts.limit ?? q.remaining));
  }
  if (picks.length === 0 && skips.length === 0) {
    if (opts.auto) return { sent: 0, skipped: 0, held: ready.length };
    throw dailyLimitError(q);
  }

  const header = picks.length ? await campaignHeader(c, template) : { key: null };
  const rendered = picks.length
    ? await renderMessages(template, c.variables ?? {}, slots, picks.map((p) => p.judged), header.mediaId)
    : [];
  const recipientOf = new Map(picks.map((p) => [p.judged.row.id, p.id]));

  const sent = await transaction(async (client) => {
    const campaign = await client.query<{ status: string }>('select status from wacrm_campaign where id = $1 for update', [c.id]);
    const st = campaign.rows[0]?.status;
    if (st === 'paused') throw Errors.conflict('CAMPAIGN_PAUSED', 'The campaign is paused. Resume it to send.');
    if (st === 'cancelled') throw Errors.conflict('CAMPAIGN_CANCELLED', 'The campaign was cancelled.');
    // Only rows still waiting (or still failed, for a retry) go: a second send of the same rows,
    // from another tab or the sweep, finds them taken.
    const open = await client.query<{ id: string }>(
      `select r.id from wacrm_campaign_recipient r
         left join whatsapp_message m on m.id = r.message_id
        where r.campaign_id = $1 and r.id = any($2::uuid[]) and r.attempts < 3
          and (r.state = 'pending' or (r.state = 'sent' and m.status = 'failed'))
        for update of r`,
      [c.id, recipientIds],
    );
    const stillOpen = new Set(open.rows.map((r) => r.id));
    const messages = rendered.filter((m) => m.business_id && stillOpen.has(recipientOf.get(m.business_id)!));
    const skipNow = skips.filter((s) => stillOpen.has(s.id));

    if (messages.length) {
      const batch = await client.query<{ id: string }>(
        `insert into whatsapp_batch (source, status, name, campaign_id, template_id, template_name, template_language,
                                     template_variables, filters_used, header_media_key, created_by, total, test_to)
         values ('wacrm_campaign', 'sending', $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)
         returning id`,
        [
          `${c.name} · ${opts.label}`,
          c.id,
          template.id,
          template.name,
          template.language,
          JSON.stringify(c.variables ?? {}),
          JSON.stringify({ category: template.category, campaign_id: c.id, label: opts.label, auto: Boolean(opts.auto) }),
          header.key,
          opts.adminId ?? c.created_by,
          messages.length,
          serverTestTo(),
        ],
      );
      const inserted = await client.query<{ id: string; business_id: string }>(
        `insert into whatsapp_message (batch_id, business_id, phone, template_name, language, components)
         select $1, x.business_id, x.phone, $2, $3, x.components
           from jsonb_to_recordset($4::jsonb) as x(business_id uuid, phone text, components jsonb)
         returning id, business_id`,
        [batch.rows[0].id, template.name, template.language, JSON.stringify(messages)],
      );
      const phoneOfStore = new Map(messages.map((m) => [m.business_id as string, m.phone]));
      await client.query(
        `update wacrm_campaign_recipient r
            set state = 'sent', message_id = x.message_id, phone = x.phone, attempts = r.attempts + 1,
                not_before = null, skip_reason = null, updated_at = now()
           from unnest($1::uuid[], $2::uuid[], $3::text[]) as x(recipient_id, message_id, phone)
          where r.id = x.recipient_id`,
        [
          inserted.rows.map((m) => recipientOf.get(m.business_id)!),
          inserted.rows.map((m) => m.id),
          inserted.rows.map((m) => phoneOfStore.get(m.business_id)!),
        ],
      );
      await client.query(
        `update wacrm_campaign_batch set started_at = coalesce(started_at, now()), completed_at = null, updated_at = now()
          where id in (select batch_id from wacrm_campaign_recipient where id = any($1::uuid[]))`,
        [inserted.rows.map((m) => recipientOf.get(m.business_id)!)],
      );
    }
    if (skipNow.length) {
      await client.query(
        `update wacrm_campaign_recipient r set state = 'skipped', skip_reason = x.reason, updated_at = now()
           from unnest($1::uuid[], $2::text[]) as x(id, reason)
          where r.id = x.id`,
        [skipNow.map((s) => s.id), skipNow.map((s) => s.reason)],
      );
    }
    await client.query(
      `update wacrm_campaign set status = 'active', completed_at = null, updated_at = now()
        where id = $1 and status in ('draft', 'active', 'completed')`,
      [c.id],
    );
    return { sent: messages.length, skipped: skipNow.length };
  });
  if (sent.sent) pokeMarketingWorker();
  return { ...sent, held: ready.length - picks.length };
}

/**
 * The campaign's media header for this send. Batches go out over days, and a retry can come later
 * still, so the file the campaign's last send uploaded is sent again by its media id while
 * reusableHeader allows and Meta still has it. Only otherwise is it uploaded again (prepareHeader).
 * On 2026-12-14 Meta refused every upload from our number with HTTP 500 #131000, and every Send now
 * failed, while Batch 1's upload of 12-11 was still there to be used.
 */
async function campaignHeader(c: CampaignRow, template: TemplateRow): Promise<{ key: string | null; mediaId?: string }> {
  const kind = template.header_type;
  if (!isMediaHeaderKind(kind)) return { key: null };
  const source = headerSource(template, c.header_media_url);
  const last = source
    ? await one<{ created_at: Date; header_media_key: string | null; components: unknown }>(
        `select b.created_at, b.header_media_key, m.components
           from whatsapp_batch b
           cross join lateral (select components from whatsapp_message where batch_id = b.id limit 1) m
          where b.campaign_id = $1 and b.source = 'wacrm_campaign'
          order by b.created_at desc
          limit 1`,
        [c.id],
      )
    : null;
  const mediaId = reusableHeader(
    last && { sentAt: last.created_at, key: last.header_media_key, mediaId: headerMediaIdOf(last.components, kind) },
    ownMediaKey(source),
    new Date(),
  );
  if (mediaId) {
    // Only Meta saying the file is gone means a fresh upload. A check that can't get an answer
    // reuses the id anyway: it is inside its 30 days, and an upload would most likely fail too.
    const still = await getWhatsAppMediaInfo(mediaId);
    if (still.ok || still.reason !== 'not_found') return { key: last?.header_media_key ?? null, mediaId };
    logger.info({ campaignId: c.id }, 'Meta no longer has the campaign header; uploading it again');
  }
  return prepareHeader(template, c.header_media_url);
}

function assertSendable(c: CampaignRow): void {
  if (c.status === 'paused') throw Errors.conflict('CAMPAIGN_PAUSED', 'The campaign is paused. Resume it to send.');
  if (c.status === 'cancelled') throw Errors.conflict('CAMPAIGN_CANCELLED', 'The campaign was cancelled.');
}

/** The ready stores of a batch, in order (a retry waiting out its 24 hours is held back). */
async function readyIn(batchId: string): Promise<string[]> {
  const rows = await many<{ id: string }>(
    `select id from wacrm_campaign_recipient
      where batch_id = $1 and state = 'pending' and (not_before is null or not_before <= now())
      order by position`,
    [batchId],
  );
  return rows.map((r) => r.id);
}

/**
 * "Send now" on a batch (and a batch going at its own time, from the sweep). Any batch with a store
 * ready may go, whatever the batches before it have left: until 2026-12-14 batches went in order
 * (NOT_NEXT_BATCH), and one store left in Batch 1 held back Batch 2 and every batch after it (client).
 * Over the daily cap, a manual send is refused with DAILY_LIMIT unless it says how many to send
 * (`limit`, "Send only N now"), so the cap is never passed whichever batch goes; the sweep sends what
 * fits and leaves the rest for the next pass.
 */
export async function sendBatch(campaignId: string, batchId: string, opts: { limit?: number; auto?: boolean; adminId?: string } = {}) {
  return withCampaignLock(campaignId, async () => {
    const c = await campaignRow(campaignId);
    assertSendable(c);
    const batch = await one<{ id: string; batch_no: number }>(
      'select id, batch_no from wacrm_campaign_batch where id = $1 and campaign_id = $2',
      [batchId, campaignId],
    );
    if (!batch) throw Errors.notFound('Batch not found');
    const ready = await readyIn(batch.id);
    if (ready.length === 0) {
      const held = await one<{ at: Date | null }>(
        `select min(not_before) as at from wacrm_campaign_recipient where batch_id = $1 and state = 'pending'`,
        [batch.id],
      );
      throw Errors.conflict(
        'NOTHING_TO_SEND',
        held?.at
          ? `Nothing in Batch ${batch.batch_no} can go yet: its stores are waiting out Meta's 24 hours, until ${held.at.toISOString()}.`
          : `Batch ${batch.batch_no} has nothing left to send.`,
      );
    }
    return sendRecipients(c, ready, { ...opts, label: `Batch ${batch.batch_no}` });
  });
}

/** How a batch's send would sit with the daily cap: for the page's "Send only N now / Wait" prompt. */
export async function batchQuota(campaignId: string, batchId: string) {
  await campaignRow(campaignId);
  const rows = await many<{ phone: string }>(
    `select r.phone from wacrm_campaign_recipient r
      where r.campaign_id = $1 and r.batch_id = $2 and r.state = 'pending' and (r.not_before is null or r.not_before <= now())`,
    [campaignId, batchId],
  );
  const q = dailyQuota(env.WHATSAPP_DAILY_CAP, await recentPhones(), rows.map((r) => r.phone));
  return { ...q, ready: rows.length };
}

// ---- Retrying --------------------------------------------------------------------------------------

export type RetryMode = 'now' | 'next_batch' | 'new_batch';

/**
 * Retry failures, by the rules in retryVerdict (lib/wacrm-campaign.ts). Retries are manual
 * (client 2026-12-11). `all` takes every failure "Retry all retryable" covers; `recipientIds`
 * takes the ticked rows (a 131048 or a send that may have arrived can be retried this way only).
 *   now         sent at once, within the daily cap (DAILY_LIMIT and `limit` as for a batch)
 *   next_batch  moved into the next batch that has not started
 *   new_batch   moved into a new retry batch at the end, timed the day after the last batch
 *               (retryBatchSlot; by hand when the last batch is)
 * A row still inside Meta's 24 hours can't go now; moved, it is held back until then.
 */
export async function retry(
  campaignId: string,
  input: { recipientIds?: string[]; all?: boolean; mode: RetryMode; limit?: number },
  adminId?: string,
) {
  return withCampaignLock(campaignId, async () => {
    const c = await campaignRow(campaignId);
    assertSendable(c);
    const failed = await recipientRows(campaignId, { onlyFailed: true, ...(input.all ? {} : { ids: input.recipientIds ?? [] }) });
    const eligible = failed.filter((r) => {
      const v = r.retry;
      if (v.kind === 'never') return false;
      if (input.all && !v.in_retry_all) return false;
      return input.mode === 'now' ? v.kind === 'now' : true;
    });
    const waiting = input.mode === 'now' ? failed.filter((r) => r.retry.kind === 'after') : [];
    const refused = failed.length - eligible.length;
    if (eligible.length === 0) {
      throw Errors.conflict(
        'NOTHING_TO_RETRY',
        waiting.length
          ? `These can be retried from ${waiting
              .map((w) => w.retry.at as Date)
              .sort((a, b) => a.getTime() - b.getTime())[0]
              .toISOString()} (Meta asks for 24 hours). Add them to the next batch or a retry batch instead.`
          : 'None of these can be retried: delivered, out of attempts, or a failure a retry would not fix.',
      );
    }
    const ids = eligible.map((r) => r.id);

    if (input.mode === 'now') {
      const out = await sendRecipients(c, ids, { limit: input.limit, label: 'Retry', adminId });
      return { ...out, refused, mode: input.mode };
    }

    await transaction(async (client) => {
      let target: string;
      if (input.mode === 'next_batch') {
        const next = await client.query<{ id: string }>(
          `select id from wacrm_campaign_batch where campaign_id = $1 and started_at is null order by batch_no limit 1`,
          [campaignId],
        );
        if (!next.rows[0]) {
          throw Errors.conflict('NO_NEXT_BATCH', 'Every batch has started. Create a retry batch instead.');
        }
        target = next.rows[0].id;
      } else {
        const last = await client.query<{ scheduled_at: Date | null }>(
          `select scheduled_at from wacrm_campaign_batch where campaign_id = $1 order by batch_no desc limit 1`,
          [campaignId],
        );
        const lastAt = last.rows[0]?.scheduled_at ?? null;
        const slot = retryBatchSlot(lastAt ? instantToLocal(lastAt, c.timezone) : null, c.timezone, new Date());
        const created = await client.query<{ id: string }>(
          `insert into wacrm_campaign_batch (campaign_id, batch_no, size, is_retry, scheduled_at)
           select $1, coalesce(max(batch_no), 0) + 1, $2, true, $3::timestamptz from wacrm_campaign_batch where campaign_id = $1
           returning id`,
          [campaignId, ids.length, slot ? localToInstant(slot, c.timezone) : null],
        );
        target = created.rows[0].id;
      }
      const notBefore = eligible.map((r) => (r.retry.kind === 'after' ? r.retry.at : null));
      // Still failed and not taken by another retry since it was read.
      await client.query(
        `update wacrm_campaign_recipient r
            set batch_id = $2, state = 'pending', not_before = x.not_before, updated_at = now()
           from unnest($3::uuid[], $4::timestamptz[]) as x(id, not_before), whatsapp_message m
          where r.id = x.id and r.campaign_id = $1 and m.id = r.message_id and r.state = 'sent' and m.status = 'failed'`,
        [campaignId, target, ids, notBefore],
      );
      await client.query(
        `update wacrm_campaign_batch set completed_at = null, updated_at = now() where id = $1`,
        [target],
      );
      await client.query(
        `update wacrm_campaign set status = 'active', completed_at = null, updated_at = now() where id = $1 and status = 'completed'`,
        [campaignId],
      );
    });
    return { sent: 0, skipped: 0, held: 0, moved: ids.length, refused, mode: input.mode };
  });
}

// ---- Pause, resume, cancel, edit --------------------------------------------------------------------

/**
 * Pause: what is still queued is cancelled and its stores go back to waiting (that send never
 * left, so it is not counted as an attempt); a message already on its way still goes. Nothing more
 * is sent, by hand or at a batch's time, until Resume.
 */
export async function pauseCampaign(id: string) {
  return withCampaignLock(id, async () => {
    const c = await campaignRow(id);
    if (c.status === 'cancelled') throw Errors.conflict('CAMPAIGN_CANCELLED', 'The campaign was cancelled.');
    await transaction(async (client) => {
      await client.query(
        `update wacrm_campaign set status = 'paused', updated_at = now() where id = $1 and status in ('draft', 'active', 'completed')`,
        [id],
      );
      await unqueue(client, id);
    });
    return getCampaign(id);
  });
}

/** Queued messages of the campaign are cancelled; their stores wait again, the try not counted. */
async function unqueue(client: import('pg').PoolClient, campaignId: string): Promise<void> {
  const cancelled = await client.query<{ id: string }>(
    `update whatsapp_message m set status = 'cancelled'
       from whatsapp_batch wb
      where wb.id = m.batch_id and wb.campaign_id = $1 and m.status = 'queued'
      returning m.id`,
    [campaignId],
  );
  if (cancelled.rows.length) {
    await client.query(
      `update wacrm_campaign_recipient
          set state = 'pending', attempts = greatest(attempts - 1, 0), updated_at = now()
        where campaign_id = $1 and message_id = any($2::uuid[]) and state = 'sent'`,
      [campaignId, cancelled.rows.map((r) => r.id)],
    );
  }
}

/**
 * Resume. A batch whose time came while the campaign was paused goes on the scheduler's next pass
 * (within a minute); the page's Resume dialog says so. Move its time first to hold it back.
 */
export async function resumeCampaign(id: string) {
  return withCampaignLock(id, async () => {
    const c = await campaignRow(id);
    if (c.status !== 'paused') throw Errors.conflict('CAMPAIGN_NOT_PAUSED', 'The campaign is not paused.');
    const anySent = await one<{ n: number }>(
      `select count(*)::int as n from wacrm_campaign_recipient where campaign_id = $1 and state <> 'pending'`,
      [id],
    );
    await exec(`update wacrm_campaign set status = $2, updated_at = now() where id = $1 and status = 'paused'`, [
      id,
      (anySent?.n ?? 0) > 0 ? 'active' : 'draft',
    ]);
    return getCampaign(id);
  });
}

/** Cancel: like Pause, and every store still waiting is cancelled. It can't be undone. */
export async function cancelCampaign(id: string) {
  return withCampaignLock(id, async () => {
    const c = await campaignRow(id);
    if (c.status === 'cancelled') return getCampaign(id);
    await transaction(async (client) => {
      await unqueue(client, id);
      await client.query(
        `update wacrm_campaign_recipient set state = 'cancelled', updated_at = now() where campaign_id = $1 and state = 'pending'`,
        [id],
      );
      await client.query(
        `update wacrm_campaign set status = 'cancelled', completed_at = now(), updated_at = now() where id = $1`,
        [id],
      );
    });
    return getCampaign(id);
  });
}

/** Rename. (The schedule is its own route: updateSchedule.) */
export async function updateCampaign(id: string, input: { name?: string }) {
  return withCampaignLock(id, async () => {
    const c = await campaignRow(id);
    await exec(`update wacrm_campaign set name = $2, updated_at = now() where id = $1`, [id, input.name?.trim() || c.name]);
    return getCampaign(id);
  });
}

/**
 * Change batch times, and/or the zone they are written in (client, 2026-12-11).
 *   - Each listed batch gets its date and time in the (new) zone; date and time null = by hand.
 *     Only the listed batches change: "Reschedule the rest" is the page listing the later ones.
 *   - A zone change keeps every unsent batch's wall-clock time: 10:00 stays 10:00 in the new zone.
 *   - A batch that has started can't be moved (409 BATCH_STARTED): what the daily limit held back
 *     of it goes as room frees up. Pause the campaign to stop it.
 *   - No order check: a batch set earlier than the one before simply waits for it (batches go in
 *     order), and the page says so.
 */
export async function updateSchedule(
  id: string,
  input: { timezone?: string; batches: { id: string; date: string | null; time: string | null }[] },
) {
  return withCampaignLock(id, async () => {
    const c = await campaignRow(id);
    if (c.status === 'cancelled' || c.status === 'completed') {
      throw Errors.conflict('CAMPAIGN_CLOSED', `This campaign is ${c.status}: its batches can't be rescheduled.`);
    }
    const tz = input.timezone?.trim() || c.timezone;
    checkTimeZone(tz);
    const rows = await many<{ id: string; batch_no: number; scheduled_at: Date | null; started_at: Date | null }>(
      'select id, batch_no, scheduled_at, started_at from wacrm_campaign_batch where campaign_id = $1 order by batch_no',
      [id],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const next = new Map<string, Date | null>();
    if (tz !== c.timezone) {
      for (const r of rows) {
        if (!r.started_at && r.scheduled_at) next.set(r.id, localToInstant(instantToLocal(r.scheduled_at, c.timezone), tz));
      }
    }
    for (const b of input.batches) {
      const row = byId.get(b.id);
      if (!row) throw Errors.notFound('Batch not found');
      if (row.started_at) {
        throw Errors.conflict(
          'BATCH_STARTED',
          `Batch ${row.batch_no} has started: what is left of it goes as the daily limit frees up. Pause the campaign to stop it.`,
        );
      }
      next.set(b.id, b.date && b.time ? localToInstant({ date: b.date, time: b.time }, tz) : null);
    }
    await transaction(async (client) => {
      if (tz !== c.timezone) {
        await client.query('update wacrm_campaign set timezone = $2, updated_at = now() where id = $1', [id, tz]);
      }
      if (next.size > 0) {
        const ids = [...next.keys()];
        await client.query(
          `update wacrm_campaign_batch cb set scheduled_at = x.at, updated_at = now()
             from unnest($2::uuid[], $3::timestamptz[]) as x(id, at)
            where cb.id = x.id and cb.campaign_id = $1 and cb.started_at is null`,
          [id, ids, ids.map((k) => next.get(k) ?? null)],
        );
      }
    });
    return getCampaign(id);
  });
}

/** "Duplicate": the wizard opens with this campaign's settings and stores, judged again as of now. */
export async function prefill(id: string) {
  const c = await campaignRow(id);
  const rows = await many<{ business_id: string }>(
    'select business_id from wacrm_campaign_recipient where campaign_id = $1 order by position',
    [id],
  );
  return {
    name: `${c.name} (copy)`,
    template_id: c.template_id,
    template_name: c.template_name,
    variables: c.variables ?? {},
    header_media_url: c.header_media_url,
    skip_already_received: c.skip_already_received,
    batch_size: c.batch_size,
    // The wizard makes fresh batch times in this zone (10:00 a day apart): the copy's are past.
    timezone: c.timezone,
    contact_ids: rows.map((r) => r.business_id),
  };
}

// ---- A failed row's store --------------------------------------------------------------------------

async function recipientStore(campaignId: string, recipientId: string): Promise<string> {
  const r = await one<{ business_id: string }>(
    'select business_id from wacrm_campaign_recipient where id = $1 and campaign_id = $2',
    [recipientId, campaignId],
  );
  if (!r) throw Errors.notFound('Recipient not found');
  return r.business_id;
}

/** "Mark invalid": WhatsApp Messaging's own (the number is left out of every later send). */
export async function markInvalid(campaignId: string, recipientId: string) {
  await setInvalid(await recipientStore(campaignId, recipientId), true);
  return { success: true };
}

/** "Edit contact": the store's marketing-only WhatsApp number, as WhatsApp Messaging edits it. */
export async function editNumber(campaignId: string, recipientId: string, phone: string | null) {
  await setWhatsAppPhone(await recipientStore(campaignId, recipientId), phone);
  return { success: true };
}

// ---- The sweep -------------------------------------------------------------------------------------

/** A top-up smaller than this waits for the next minute, so a batch is not sent as dozens of tiny sends. */
const TOP_UP_MIN = 20;

/**
 * Every minute (jobs/scheduler.ts):
 *   1. the schedule (0059): every batch whose time has come goes by itself, in batch order, each as
 *      far as the daily cap allows. Batches don't wait for each other (client 2026-12-14): a by-hand
 *      batch (no time), or one with stores left, holds nothing back;
 *   2. the top-up: Meta's limit is a rolling 24 hours, so at 10:00 yesterday's 10:00 batch still
 *      counts; what did not fit goes as yesterday's numbers fall out of the window, in sends of at
 *      least TOP_UP_MIN, until the batch is all sent. A batch sent early by hand ("Send now", "Send
 *      only N") is topped up from its own time on;
 *   3. book-keeping: a second 131026 makes a store Undeliverable, a 131048 stamps the campaign's
 *      quality alert, and batches and campaigns with nothing left are stamped done.
 * Each send takes the campaign's lock and takes only stores still waiting (sendRecipients' locked
 * re-read), so a "Send now" racing the sweep can't send a store twice.
 */
export async function campaignSweep(now = new Date()): Promise<void> {
  const due = await many<{ id: string }>(
    `select c.id from wacrm_campaign c
      where c.status in ('draft', 'active')
        and exists (select 1 from wacrm_campaign_batch cb
                     where cb.campaign_id = c.id and cb.completed_at is null and cb.scheduled_at <= $1)`,
    [now],
  );
  for (const c of due) {
    let batches: ReadyBatch[];
    try {
      batches = await readyBatches(c.id, now);
    } catch (err) {
      logger.warn({ err, campaignId: c.id }, 'WACRM campaign: scheduled send failed');
      continue;
    }
    for (const next of batches) {
      try {
        const q = await batchQuota(c.id, next.id);
        if (q.ready === 0) continue;
        // Numbers already sent to in the window go free (needed 0); otherwise wait for room, and once
        // the batch has started, for enough room that it doesn't go as dozens of tiny sends.
        if (q.needed > 0 && q.remaining < (next.started_at ? Math.min(TOP_UP_MIN, q.needed) : 1)) continue;
        const out = await sendBatch(c.id, next.id, { auto: true });
        if (out.sent) {
          logger.info(
            { campaignId: c.id, batchNo: next.batch_no, ...out },
            next.started_at ? 'WACRM campaign: scheduled batch top-up' : 'WACRM campaign: scheduled batch',
          );
        }
      } catch (err) {
        logger.warn({ err, campaignId: c.id, batchNo: next.batch_no }, 'WACRM campaign: scheduled send failed');
      }
    }
  }
  await bookkeeping();
}

async function bookkeeping(): Promise<void> {
  // 131026 twice in a campaign: Undeliverable, and never sent to again in it.
  await exec(
    `update wacrm_campaign_recipient r set state = 'undeliverable', updated_at = now()
       from whatsapp_message m
      where m.id = r.message_id and r.state = 'sent' and m.status = 'failed' and m.error_code = '131026'
        and (select count(*) from whatsapp_message x
               join whatsapp_batch xb on xb.id = x.batch_id
              where xb.campaign_id = r.campaign_id and x.business_id = r.business_id and x.error_code = '131026') >= 2`,
  );
  await exec(
    `update wacrm_campaign c set quality_alert_at = now(), updated_at = now()
      where c.quality_alert_at is null and c.status <> 'cancelled'
        and exists (select 1 from whatsapp_batch wb join whatsapp_message m on m.batch_id = wb.id
                     where wb.campaign_id = c.id and m.status = 'failed' and m.error_code = '131048')`,
  );
  await exec(
    `update wacrm_campaign_batch cb set completed_at = now(), updated_at = now()
      where cb.completed_at is null and cb.started_at is not null
        and not exists (select 1 from wacrm_campaign_recipient r
                          left join whatsapp_message m on m.id = r.message_id
                         where r.batch_id = cb.id and (r.state = 'pending' or (r.state = 'sent' and m.status in ('queued', 'sending'))))`,
  );
  await exec(
    `update wacrm_campaign c set status = 'completed', completed_at = now(), updated_at = now()
      where c.status = 'active'
        and not exists (select 1 from wacrm_campaign_recipient r
                          left join whatsapp_message m on m.id = r.message_id
                         where r.campaign_id = c.id and (r.state = 'pending' or (r.state = 'sent' and m.status in ('queued', 'sending'))))`,
  );
}
