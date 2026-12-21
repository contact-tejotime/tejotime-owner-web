import type { PoolClient } from 'pg';
import { exec, many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { autoBatchSizeFor, requestBatchRelease, resizeBatches, rezoneBatches } from './batches.service';
import { ELIGIBLE_SQL } from './campaign-lead-status';
import type { CreateCampaignInput, UpdateCampaignInput } from './campaigns.schemas';
import { reconcilePersonalized } from './personalized';
import { holdQueueLock } from './queue/lock';
import { requestAutoReplan, requestGlobalRecalc } from './queue/requests';

/**
 * Campaigns (docs/mailcrm.md §Campaigns): Quickly's /api/campaigns CRUD with its stats, reorder,
 * duplicate and delete rules. Every change that can move a send asks for a queue rebuild, the same
 * changes Quickly reacts to.
 */

export interface CampaignRow {
  id: string;
  public_id: string;
  name: string;
  paused: boolean;
  priority: number;
  sending_days: number[];
  sending_hours_start: string;
  sending_hours_end: string;
  timezone: string | null;
  stop_on_reply: boolean;
  track_opens: boolean;
  track_clicks: boolean;
  add_unsubscribe_header: boolean;
  add_one_click_unsubscribe: boolean;
  send_first_as_text: boolean;
  send_all_as_text: boolean;
  custom_sequence_mode: 'wait_for_all' | 'asap';
  /** Leads per batch (0060). While batch_auto is on, the re-plan keeps it at the automatic size. */
  batch_size: number;
  /** Automatic batches (0064). */
  batch_auto: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface CampaignStats {
  /** Leads the queue can still send to (Quickly's progress denominator). */
  totalLeads: number;
  /** Every enrollment, whatever its status. */
  enrolled: number;
  emailsSent: number;
  /** Slots still planned for leads that can be sent to. */
  scheduled: number;
  /** Fractions of emails sent, 0–1. */
  openRate: number;
  clickRate: number;
  /** Replies, not counting out-of-office and auto-replies. */
  replies: number;
  sequences: number;
  personalizedSteps: number;
  bounced: number;
  unsubscribed: number;
  needsCustomEmail: number;
}

export interface CampaignDto {
  id: string;
  publicId: string;
  name: string;
  mailboxIds: string[];
  sendingDays: number[];
  sendingHoursStart: string;
  sendingHoursEnd: string;
  timezone: string | null;
  stopOnReply: boolean;
  paused: boolean;
  priority: number;
  trackOpens: boolean;
  trackClicks: boolean;
  addUnsubscribeHeader: boolean;
  addOneClickUnsubscribe: boolean;
  sendFirstAsText: boolean;
  sendAllAsText: boolean;
  customSequenceMode: 'wait_for_all' | 'asap';
  batchSize: number;
  batchAuto: boolean;
  createdAt: string;
  updatedAt: string;
  stats: CampaignStats;
}

const EMPTY_STATS: CampaignStats = {
  totalLeads: 0,
  enrolled: 0,
  emailsSent: 0,
  scheduled: 0,
  openRate: 0,
  clickRate: 0,
  replies: 0,
  sequences: 0,
  personalizedSteps: 0,
  bounced: 0,
  unsubscribed: 0,
  needsCustomEmail: 0,
};

/** `%term%` for ILIKE with `\` as the escape, so a `%` or `_` typed in a search is literal. */
export const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function statsFor(campaignIds: string[]): Promise<Map<string, CampaignStats>> {
  const out = new Map<string, CampaignStats>();
  if (campaignIds.length === 0) return out;
  const rows = await many<{
    id: string;
    total_leads: string;
    enrolled: string;
    bounced: string;
    unsubscribed: string;
    needs_custom_email: string;
    sent: string;
    opened: string;
    clicked: string;
    scheduled: string;
    replies: string;
    sequences: string;
    personalized: string;
  }>(
    `select c.id,
            en.enrolled, en.bounced, en.unsubscribed, en.needs_custom_email,
            (select count(*) from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id
              where cl.campaign_id = c.id and ${ELIGIBLE_SQL}) as total_leads,
            el.sent, el.opened, el.clicked,
            (select count(*) from mailcrm_queue_slot s
               join mailcrm_campaign_lead cl on cl.id = s.campaign_lead_id
               join mailcrm_lead l on l.id = cl.lead_id
              where s.campaign_id = c.id and ${ELIGIBLE_SQL}) as scheduled,
            (select count(*) from mailcrm_lead_reply r
               join mailcrm_campaign_lead cl on cl.lead_id = r.lead_id and cl.campaign_id = r.campaign_id
              where r.campaign_id = c.id
                and (cl.interest_status is null or cl.interest_status not in ('out_of_office', 'auto_reply'))) as replies,
            st.sequences, st.personalized
       from mailcrm_campaign c
       cross join lateral (
         select count(*) as enrolled,
                count(*) filter (where enrollment_status = 'bounced') as bounced,
                count(*) filter (where enrollment_status = 'unsubscribed') as unsubscribed,
                count(*) filter (where enrollment_status = 'needs_custom_email') as needs_custom_email
           from mailcrm_campaign_lead where campaign_id = c.id) en
       cross join lateral (
         select count(*) as sent, count(*) filter (where opened) as opened, count(*) filter (where clicked) as clicked
           from mailcrm_email_log where campaign_id = c.id) el
       cross join lateral (
         select count(*) as sequences, count(*) filter (where sequence_type = 'personalized') as personalized
           from mailcrm_step where campaign_id = c.id) st
      where c.id = any($1::uuid[])`,
    [campaignIds],
  );
  for (const r of rows) {
    const sent = Number(r.sent);
    out.set(r.id, {
      totalLeads: Number(r.total_leads),
      enrolled: Number(r.enrolled),
      emailsSent: sent,
      scheduled: Number(r.scheduled),
      openRate: sent > 0 ? Number(r.opened) / sent : 0,
      clickRate: sent > 0 ? Number(r.clicked) / sent : 0,
      replies: Number(r.replies),
      sequences: Number(r.sequences),
      personalizedSteps: Number(r.personalized),
      bounced: Number(r.bounced),
      unsubscribed: Number(r.unsubscribed),
      needsCustomEmail: Number(r.needs_custom_email),
    });
  }
  return out;
}

export async function mailboxIdsFor(campaignIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (campaignIds.length === 0) return out;
  const rows = await many<{ campaign_id: string; mailbox_id: string }>(
    `select campaign_id, mailbox_id from mailcrm_campaign_mailbox
      where campaign_id = any($1::uuid[]) order by campaign_id, position, mailbox_id`,
    [campaignIds],
  );
  for (const r of rows) {
    const list = out.get(r.campaign_id) ?? [];
    list.push(r.mailbox_id);
    out.set(r.campaign_id, list);
  }
  return out;
}

function toDto(c: CampaignRow, mailboxIds: string[], stats?: CampaignStats): CampaignDto {
  return {
    id: c.id,
    publicId: c.public_id,
    name: c.name,
    mailboxIds,
    sendingDays: c.sending_days,
    sendingHoursStart: c.sending_hours_start,
    sendingHoursEnd: c.sending_hours_end,
    timezone: c.timezone,
    stopOnReply: c.stop_on_reply,
    paused: c.paused,
    priority: c.priority,
    trackOpens: c.track_opens,
    trackClicks: c.track_clicks,
    addUnsubscribeHeader: c.add_unsubscribe_header,
    addOneClickUnsubscribe: c.add_one_click_unsubscribe,
    sendFirstAsText: c.send_first_as_text,
    sendAllAsText: c.send_all_as_text,
    customSequenceMode: c.custom_sequence_mode,
    batchSize: c.batch_size,
    batchAuto: c.batch_auto,
    createdAt: c.created_at.toISOString(),
    updatedAt: c.updated_at.toISOString(),
    stats: stats ?? { ...EMPTY_STATS },
  };
}

async function withDetails(rows: CampaignRow[]): Promise<CampaignDto[]> {
  const ids = rows.map((c) => c.id);
  const [mailboxes, stats] = await Promise.all([mailboxIdsFor(ids), statsFor(ids)]);
  return rows.map((c) => toDto(c, mailboxes.get(c.id) ?? [], stats.get(c.id)));
}

export async function campaignRow(id: string, client?: PoolClient): Promise<CampaignRow> {
  const row = client
    ? (await client.query<CampaignRow>('select * from mailcrm_campaign where id = $1', [id])).rows[0]
    : await one<CampaignRow>('select * from mailcrm_campaign where id = $1', [id]);
  if (!row) throw Errors.notFound('Campaign not found');
  return row;
}

export async function getCampaign(id: string): Promise<CampaignDto> {
  const [dto] = await withDetails([await campaignRow(id)]);
  return dto;
}

const SORTS: Record<'priority' | 'name' | 'created', string> = {
  priority: 'priority, id',
  name: 'lower(name), id',
  created: 'created_at desc, id',
};

export interface CampaignPage {
  items: CampaignDto[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * Without page/pageSize: every campaign, in priority order (Quickly's default shape). With either:
 * one page, sorted and searched.
 */
export async function listCampaigns(q: {
  page?: number;
  pageSize?: number;
  search?: string;
  sort: 'priority' | 'name' | 'created';
}): Promise<CampaignDto[] | CampaignPage> {
  const params: unknown[] = [];
  let where = '';
  if (q.search) {
    params.push(likePattern(q.search));
    where = `where name ilike $1 escape '\\'`;
  }
  if (q.page === undefined && q.pageSize === undefined) {
    return withDetails(await many<CampaignRow>(`select * from mailcrm_campaign ${where} order by priority, id`, params));
  }
  const page = q.page ?? 1;
  const pageSize = q.pageSize ?? 50;
  const total = await one<{ n: string }>(`select count(*) as n from mailcrm_campaign ${where}`, params);
  const rows = await many<CampaignRow>(
    `select * from mailcrm_campaign ${where} order by ${SORTS[q.sort]}
      limit ${pageSize} offset ${(page - 1) * pageSize}`,
    params,
  );
  return { items: await withDetails(rows), total: Number(total?.n ?? 0), page, pageSize };
}

/**
 * id / name / paused / priority only, for pickers, plus notStarted: paused with nothing ever sent,
 * the panel's "Not started" (a new campaign is created paused, owner 2026-12-11).
 */
export async function campaignOptions(search: string | undefined, limit: number) {
  const params: unknown[] = [limit];
  let where = '';
  if (search) {
    params.push(likePattern(search));
    where = `where c.name ilike $2 escape '\\'`;
  }
  const rows = await many<{ id: string; name: string; paused: boolean; priority: number; notStarted: boolean }>(
    `select c.id, c.name, c.paused, c.priority,
            c.paused and not exists (select 1 from mailcrm_email_log l where l.campaign_id = c.id) as "notStarted"
       from mailcrm_campaign c ${where} order by c.priority, c.id limit $1`,
    params,
  );
  return rows;
}

/** Whether any campaign has leads, so Settings can warn before a strategy change rebuilds the queue. */
export async function hasLeads(): Promise<{ hasLeads: boolean }> {
  const row = await one<{ yes: boolean }>('select exists (select 1 from mailcrm_campaign_lead) as yes');
  return { hasLeads: !!row?.yes };
}

async function campaignHasLeads(client: PoolClient, id: string): Promise<boolean> {
  const { rows } = await client.query<{ yes: boolean }>(
    'select exists (select 1 from mailcrm_campaign_lead where campaign_id = $1) as yes',
    [id],
  );
  return !!rows[0]?.yes;
}

/**
 * Check a campaign's mailbox list: every id exists, and a mailbox no longer in MAILCRM_MAILBOXES
 * (detached, so it can never send) cannot be newly added. One already on the campaign may stay.
 */
async function checkMailboxes(client: PoolClient, ids: string[], keep: string[] = []): Promise<void> {
  if (ids.length === 0) return;
  const { rows } = await client.query<{ id: string; email: string; detached: boolean }>(
    'select id, email, detached from mailcrm_mailbox where id = any($1::uuid[])',
    [ids],
  );
  const found = new Map(rows.map((r) => [r.id, r]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw Errors.validation('A selected mailbox no longer exists', [{ field: 'mailboxIds', message: 'Unknown mailbox' }]);
  const detached = rows.filter((r) => r.detached && !keep.includes(r.id));
  if (detached.length) {
    throw Errors.validation(`${detached[0].email} is no longer in MAILCRM_MAILBOXES, so it cannot send`, [
      { field: 'mailboxIds', message: 'Detached mailbox' },
    ]);
  }
}

async function setMailboxes(client: PoolClient, campaignId: string, ids: string[]): Promise<void> {
  await client.query('delete from mailcrm_campaign_mailbox where campaign_id = $1', [campaignId]);
  if (ids.length) {
    await client.query(
      `insert into mailcrm_campaign_mailbox (campaign_id, mailbox_id, position)
       select $1, m.id, m.ord - 1 from unnest($2::uuid[]) with ordinality as m(id, ord)`,
      [campaignId, ids],
    );
  }
}

export async function createCampaign(input: CreateCampaignInput): Promise<CampaignDto> {
  const id = await transaction(async (client) => {
    await checkMailboxes(client, input.mailboxIds);
    const { rows } = await client.query<{ id: string }>(
      `insert into mailcrm_campaign
         (name, paused, priority, sending_days, sending_hours_start, sending_hours_end, timezone, stop_on_reply,
          track_opens, track_clicks, add_unsubscribe_header, add_one_click_unsubscribe,
          send_first_as_text, send_all_as_text, custom_sequence_mode, batch_size, batch_auto)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       returning id`,
      [
        input.name,
        input.paused,
        input.priority,
        input.sendingDays,
        input.sendingHoursStart,
        input.sendingHoursEnd,
        input.timezone,
        input.stopOnReply,
        input.trackOpens,
        input.trackClicks,
        input.addUnsubscribeHeader,
        input.addOneClickUnsubscribe,
        input.sendFirstAsText,
        input.sendAllAsText,
        input.customSequenceMode,
        input.batchSize,
        input.batchAuto,
      ],
    );
    await setMailboxes(client, rows[0].id, input.mailboxIds);
    return rows[0].id;
  });
  return getCampaign(id);
}

/** Plain columns a PATCH may set, camelCase → column. The rest need their own handling. */
const SIMPLE_COLUMNS: Array<[keyof UpdateCampaignInput, string]> = [
  ['name', 'name'],
  ['stopOnReply', 'stop_on_reply'],
  ['trackOpens', 'track_opens'],
  ['trackClicks', 'track_clicks'],
  ['addUnsubscribeHeader', 'add_unsubscribe_header'],
  ['addOneClickUnsubscribe', 'add_one_click_unsubscribe'],
  ['sendFirstAsText', 'send_first_as_text'],
  ['sendAllAsText', 'send_all_as_text'],
];

/**
 * Edit a campaign. A rebuild is asked for when the mailboxes, days or hours change (if it has
 * leads), when it is paused or resumed, when its priority is set, when its personalized-step mode
 * changes (which also re-checks who needs custom copy) and when its time zone changes.
 *
 * Batches (0060): a new batch size cuts the leads of batches not yet sent again; a new time zone
 * keeps those batches at the same local times; and Start / Resume asks for a release pass at once,
 * so a batch whose time came while the campaign was paused goes now, not at the next minute.
 *
 * Automatic batches (0064): while `batchAuto` is on the batch size cuts nothing (the re-plan works
 * it out); switching it on asks for a re-plan; switching it off keeps the batches as they are and
 * the size Auto worked out.
 */
export async function updateCampaign(id: string, patch: UpdateCampaignInput): Promise<CampaignDto> {
  const reasons: string[] = [];
  let modeChanged = false;
  let resumed = false;
  let autoOn = false;
  await transaction(async (client) => {
    const current = await campaignRow(id, client);
    const start = patch.sendingHoursStart ?? current.sending_hours_start;
    const end = patch.sendingHoursEnd ?? current.sending_hours_end;
    if (start >= end) {
      throw Errors.validation('The sending window must end after it starts', [{ field: 'sendingHoursEnd', message: 'Ends before it starts' }]);
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    for (const [key, column] of SIMPLE_COLUMNS) {
      if (patch[key] !== undefined) set(column, patch[key]);
    }
    const hasLeadsNow = await campaignHasLeads(client, id);

    if (patch.mailboxIds !== undefined) {
      const existing = (
        await client.query<{ mailbox_id: string }>('select mailbox_id from mailcrm_campaign_mailbox where campaign_id = $1', [id])
      ).rows.map((r) => r.mailbox_id);
      await checkMailboxes(client, patch.mailboxIds, existing);
      await setMailboxes(client, id, patch.mailboxIds);
      if (hasLeadsNow) reasons.push('campaign_mailboxes');
    }
    if (patch.sendingDays !== undefined) set('sending_days', patch.sendingDays);
    if (patch.sendingHoursStart !== undefined) set('sending_hours_start', patch.sendingHoursStart);
    if (patch.sendingHoursEnd !== undefined) set('sending_hours_end', patch.sendingHoursEnd);
    if ((patch.sendingDays !== undefined || patch.sendingHoursStart !== undefined || patch.sendingHoursEnd !== undefined) && hasLeadsNow) {
      reasons.push('campaign_schedule');
    }
    if (patch.paused !== undefined) {
      set('paused', patch.paused);
      if (patch.paused !== current.paused) reasons.push(patch.paused ? 'campaign_paused' : 'campaign_resumed');
      resumed = current.paused && !patch.paused;
    }
    if (patch.priority !== undefined) {
      set('priority', patch.priority);
      reasons.push('campaign_priority');
    }
    if (patch.customSequenceMode !== undefined) {
      set('custom_sequence_mode', patch.customSequenceMode);
      if (patch.customSequenceMode !== current.custom_sequence_mode) {
        modeChanged = true;
        reasons.push('campaign_sequence_mode');
      }
    }
    if (patch.timezone !== undefined) {
      set('timezone', patch.timezone);
      if (patch.timezone !== current.timezone) reasons.push('campaign_timezone');
    }
    // Automatic batches (0064). Turned off without a size of its own, the campaign keeps the size
    // Auto worked out, so a form sending its old size doesn't bring back batches that don't fit.
    const autoAfter = patch.batchAuto ?? current.batch_auto;
    if (patch.batchAuto !== undefined) set('batch_auto', patch.batchAuto);
    autoOn = autoAfter && !current.batch_auto;
    let manualSize = patch.batchSize;
    if (current.batch_auto && !autoAfter) {
      const auto = await autoBatchSizeFor(client, id);
      if (auto >= 1 && (manualSize === undefined || manualSize === current.batch_size)) manualSize = auto;
    }
    if (manualSize !== undefined && !autoAfter) set('batch_size', manualSize);
    if (sets.length) {
      params.push(id);
      await client.query(`update mailcrm_campaign set ${sets.join(', ')}, updated_at = now() where id = $${params.length}`, params);
    }
    if (modeChanged) await reconcilePersonalized(client, id);
    if (patch.timezone !== undefined && patch.timezone !== current.timezone) await rezoneBatches(client, id, current.timezone, patch.timezone);
    // After the update, so the batches are cut at the new size. Never while Auto plans them.
    if (!autoAfter && manualSize !== undefined && manualSize !== current.batch_size) await resizeBatches(client, id, manualSize);
  });
  if (reasons.length) await requestGlobalRecalc(reasons.join(','));
  // A rebuild asks for the re-plan when it ends; without one, ask now.
  if (autoOn && !reasons.length) await requestAutoReplan('batch_auto_on');
  if (resumed) await requestBatchRelease();
  return getCampaign(id);
}

/**
 * "<name> (Copy)" with the same settings, mailboxes and steps; no variants, leads or priority. The
 * copy is paused, i.e. not started (owner, 2026-12-11; Quickly's copy was live): leads added to it
 * wait for Start instead of being emailed at once.
 */
export async function duplicateCampaign(id: string): Promise<CampaignDto> {
  const newId = await transaction(async (client) => {
    const c = await campaignRow(id, client);
    const { rows } = await client.query<{ id: string }>(
      `insert into mailcrm_campaign
         (name, paused, sending_days, sending_hours_start, sending_hours_end, timezone, stop_on_reply,
          track_opens, track_clicks, add_unsubscribe_header, add_one_click_unsubscribe,
          send_first_as_text, send_all_as_text, custom_sequence_mode, batch_size, batch_auto)
       select left(name || ' (Copy)', 200), true, sending_days, sending_hours_start, sending_hours_end, timezone, stop_on_reply,
              track_opens, track_clicks, add_unsubscribe_header, add_one_click_unsubscribe,
              send_first_as_text, send_all_as_text, custom_sequence_mode, batch_size, batch_auto
         from mailcrm_campaign where id = $1
       returning id`,
      [c.id],
    );
    const copy = rows[0].id;
    await client.query(
      `insert into mailcrm_campaign_mailbox (campaign_id, mailbox_id, position)
       select $2, cm.mailbox_id, cm.position from mailcrm_campaign_mailbox cm
         join mailcrm_mailbox m on m.id = cm.mailbox_id and not m.detached
        where cm.campaign_id = $1`,
      [c.id, copy],
    );
    await client.query(
      `insert into mailcrm_step
         (campaign_id, position, subject, body, is_html, preview_text, wait_days, sequence_type, fallback_subject, fallback_body)
       select $2, position, subject, body, is_html, preview_text, wait_days, sequence_type, fallback_subject, fallback_body
         from mailcrm_step where campaign_id = $1`,
      [c.id, copy],
    );
    return copy;
  });
  return getCampaign(newId);
}

/**
 * Delete a campaign (its steps, enrollments, slots, log and unsubscribe links go with it), then
 * every lead that was only in this campaign, with its log and replies.
 */
export async function deleteCampaign(id: string): Promise<{ ok: true; removedLeads: number }> {
  let hadSlots = false;
  const removedLeads = await transaction(async (client) => {
    await holdQueueLock(client); // the cascade reaches the slots a running rebuild is writing
    await campaignRow(id, client);
    const slots = await client.query<{ yes: boolean }>('select exists (select 1 from mailcrm_queue_slot where campaign_id = $1) as yes', [id]);
    hadSlots = !!slots.rows[0]?.yes;
    const leads = (
      await client.query<{ lead_id: string }>('select lead_id from mailcrm_campaign_lead where campaign_id = $1', [id])
    ).rows.map((r) => r.lead_id);
    await client.query('delete from mailcrm_campaign where id = $1', [id]);
    if (leads.length === 0) return 0;
    const { rowCount } = await client.query(
      `delete from mailcrm_lead l
        where l.id = any($1::uuid[])
          and not exists (select 1 from mailcrm_campaign_lead cl where cl.lead_id = l.id)`,
      [leads],
    );
    return rowCount ?? 0;
  });
  // The campaign's slots held mailbox capacity; the rebuild hands it to the other campaigns.
  if (hadSlots) await requestGlobalRecalc('campaign_deleted');
  return { ok: true, removedLeads };
}

/** Priority = position in the list (0 = first). Every id must exist. */
export async function reorderCampaigns(ids: string[]): Promise<{ ok: true; order: string[] }> {
  if (new Set(ids).size !== ids.length) throw Errors.validation('A campaign is listed twice');
  await transaction(async (client) => {
    const { rows } = await client.query<{ id: string }>('select id from mailcrm_campaign where id = any($1::uuid[])', [ids]);
    const found = new Set(rows.map((r) => r.id));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length) throw new AppError(404, 'NOT_FOUND', `Campaigns not found: ${missing.join(', ')}`);
    await client.query(
      `update mailcrm_campaign c set priority = o.ord - 1, updated_at = now()
         from unnest($1::uuid[]) with ordinality as o(id, ord) where c.id = o.id`,
      [ids],
    );
  });
  await requestGlobalRecalc('campaign_reorder');
  return { ok: true, order: ids };
}

/** First mailbox by position: the one a test send goes out from. */
export async function firstMailbox(campaignId: string) {
  return one<{
    id: string;
    email: string;
    display_name: string;
    signature: string;
  }>(
    `select m.id, m.email, m.display_name, m.signature
       from mailcrm_campaign_mailbox cm join mailcrm_mailbox m on m.id = cm.mailbox_id
      where cm.campaign_id = $1 and not m.detached
      order by cm.position, cm.mailbox_id limit 1`,
    [campaignId],
  );
}

export async function touchCampaign(id: string): Promise<void> {
  await exec('update mailcrm_campaign set updated_at = now() where id = $1', [id]);
}
