import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { ENROLLMENT_STATUSES, LEAD_INTERESTS } from './campaign-lead-status';
import { enqueueVerification, verificationActive } from './verification';
import { likePattern } from './campaigns.service';
import { csvLine } from './csv';
import { leadInteractions, type Interaction } from './interactions';
import { holdQueueLock } from './queue/lock';
import { requestCampaignRecalc, requestGlobalRecalc } from './queue/requests';
import { recordLeadReply } from './replies';

/**
 * Leads across campaigns (docs/mailcrm.md §Leads; Quickly's /api/leads): the Leads page list with its
 * filters, export, bulk delete / status / recovery, and the lead page. Every filter runs on the
 * server, so "select all" honours it (a bulk action takes the same filters plus excluded ids).
 */

// ---- Filters (Quickly's _lead_filter_conditions) ----

export const LEAD_LIST_STATUSES = [...ENROLLMENT_STATUSES, 'invalid', 'replied'] as const;

export interface LeadFilters {
  q?: string;
  /** An enrollment status any campaign has, or `invalid` (address), or `replied` (any campaign). */
  status?: string;
  /** Bounced or invalid-looking leads: bad verification, an old invalid/bounced mark, or any bounced enrollment. */
  badOnly?: boolean;
  /** Interest any campaign has; `unset` = an enrollment with none. */
  interest?: string;
}

/** WHERE conditions on `mailcrm_lead l`; values go into `params`. */
export function leadFilterSql(f: LeadFilters, params: unknown[]): string[] {
  const conds: string[] = [];
  if (f.badOnly) {
    conds.push(`(l.verification_status in ('invalid', 'risky') or l.legacy_status in ('invalid', 'bounced')
                 or exists (select 1 from mailcrm_campaign_lead x where x.lead_id = l.id and x.enrollment_status = 'bounced'))`);
  }
  const st = f.status && f.status !== 'all' ? f.status : undefined;
  const intr = f.interest && f.interest !== 'all' ? (f.interest === 'none' ? 'unset' : f.interest) : undefined;
  const interestPred = (): string => {
    if (intr === 'unset') return 'x.interest_status is null';
    params.push(intr);
    return `x.interest_status = $${params.length}`;
  };
  let merged = false;
  if (st && st !== 'invalid' && st !== 'replied' && intr) {
    // Both on the same enrollment: "contacted and interested in one campaign".
    params.push(st);
    const sp = params.length;
    conds.push(`exists (select 1 from mailcrm_campaign_lead x where x.lead_id = l.id and x.enrollment_status = $${sp} and ${interestPred()})`);
    merged = true;
  } else if (st === 'invalid') {
    conds.push(`(l.verification_status = 'invalid' or l.legacy_status = 'invalid')`);
  } else if (st === 'replied') {
    conds.push('exists (select 1 from mailcrm_lead_reply r where r.lead_id = l.id)');
  } else if (st) {
    params.push(st);
    conds.push(`exists (select 1 from mailcrm_campaign_lead x where x.lead_id = l.id and x.enrollment_status = $${params.length})`);
  }
  if (intr && !merged) {
    conds.push(`exists (select 1 from mailcrm_campaign_lead x where x.lead_id = l.id and ${interestPred()})`);
  }
  if (f.q?.trim()) {
    params.push(likePattern(f.q.trim()));
    conds.push(`(l.email ilike $${params.length} escape '\\' or l.name ilike $${params.length} escape '\\')`);
  }
  return conds;
}

const whereOf = (conds: string[]): string => (conds.length ? `where ${conds.join(' and ')}` : '');

// ---- Rows ----

export interface LeadCampaignInfo {
  campaignId: string;
  campaignPublicId: string;
  campaignName: string;
  enrolledAt: string;
  status: string;
  interest: string | null;
  opened: boolean;
  clicked: boolean;
  replied: boolean;
  sendingPaused: boolean;
  pausedByMailbox: boolean;
  /** The mailbox of the last send, else of the next planned one. */
  fromMailboxEmail: string | null;
}

export interface LeadListItem {
  id: string;
  email: string;
  name: string;
  provider: string | null;
  verificationStatus: string | null;
  createdAt: string;
  campaigns: LeadCampaignInfo[];
}

export interface LeadDto extends LeadListItem {
  customData: Record<string, unknown>;
  updatedAt: string;
  interactions: Interaction[];
}

interface LeadRow {
  id: string;
  email: string;
  name: string;
  custom_data: Record<string, unknown> | null;
  verification_status: string | null;
  mx_provider: string | null;
  created_at: Date;
  updated_at: Date;
}

const LEAD_COLS = 'l.id, l.email, l.name, l.custom_data, l.verification_status, l.mx_provider, l.created_at, l.updated_at';

/** Each lead's enrollments with engagement, in enrollment order. */
async function campaignsFor(leadIds: string[]): Promise<Map<string, LeadCampaignInfo[]>> {
  const out = new Map<string, LeadCampaignInfo[]>(leadIds.map((id) => [id, []]));
  if (!leadIds.length) return out;
  const rows = await many<{
    lead_id: string;
    campaign_id: string;
    public_id: string;
    name: string;
    enrolled_at: Date;
    enrollment_status: string;
    interest_status: string | null;
    sending_paused: boolean;
    paused_by_mailbox_id: string | null;
    opened: boolean;
    clicked: boolean;
    replied: boolean;
    from_mailbox: string | null;
  }>(
    `select cl.lead_id, cl.campaign_id, c.public_id, c.name, cl.enrolled_at, cl.enrollment_status, cl.interest_status,
            cl.sending_paused, cl.paused_by_mailbox_id,
            exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.opened) as opened,
            exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.clicked) as clicked,
            exists (select 1 from mailcrm_lead_reply r where r.campaign_id = cl.campaign_id and r.lead_id = cl.lead_id) as replied,
            coalesce(
              (select m.email from mailcrm_email_log e join mailcrm_mailbox m on m.id = e.mailbox_id
                where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id order by e.sent_at desc limit 1),
              (select m.email from mailcrm_queue_slot s join mailcrm_mailbox m on m.id = s.mailbox_id
                where s.campaign_lead_id = cl.id order by s.step_position, s.scheduled_at limit 1)
            ) as from_mailbox
       from mailcrm_campaign_lead cl join mailcrm_campaign c on c.id = cl.campaign_id
      where cl.lead_id = any($1::uuid[])
      order by cl.enrolled_at, cl.id`,
    [leadIds],
  );
  for (const r of rows) {
    out.get(r.lead_id)?.push({
      campaignId: r.campaign_id,
      campaignPublicId: r.public_id,
      campaignName: r.name,
      enrolledAt: r.enrolled_at.toISOString(),
      status: r.enrollment_status || 'active',
      interest: r.interest_status,
      opened: r.opened,
      clicked: r.clicked,
      replied: r.replied,
      sendingPaused: r.sending_paused,
      pausedByMailbox: !!r.paused_by_mailbox_id,
      fromMailboxEmail: r.from_mailbox,
    });
  }
  return out;
}

function listItem(r: LeadRow, campaigns: LeadCampaignInfo[]): LeadListItem {
  return {
    id: r.id,
    email: r.email,
    name: r.name ?? '',
    provider: r.mx_provider,
    verificationStatus: r.verification_status,
    createdAt: r.created_at.toISOString(),
    campaigns,
  };
}

function fullItem(r: LeadRow, campaigns: LeadCampaignInfo[], interactions: Interaction[]): LeadDto {
  return {
    ...listItem(r, campaigns),
    customData: r.custom_data && typeof r.custom_data === 'object' ? r.custom_data : {},
    updatedAt: r.updated_at.toISOString(),
    interactions,
  };
}

// ---- List, page ----

/** An unpaged list holds at most this many lean rows (Quickly's MAX_UNPAGED_LEADS). */
export const MAX_UNPAGED_LEADS = 1000;

/**
 * Quickly's GET /api/leads. Default: every lead matching, with custom data and the timeline.
 * `fields=lean` or a `limit`: at most 1000 list rows without those.
 */
export async function listLeads(f: LeadFilters & { fields?: 'full' | 'lean'; limit?: number }): Promise<LeadListItem[] | LeadDto[]> {
  const params: unknown[] = [];
  const lean = f.fields === 'lean' || f.limit !== undefined;
  let sql = `select ${LEAD_COLS} from mailcrm_lead l ${whereOf(leadFilterSql(f, params))} order by l.created_at desc, l.id desc`;
  if (lean) sql += ` limit ${Math.min(Math.max(1, f.limit ?? MAX_UNPAGED_LEADS), MAX_UNPAGED_LEADS)}`;
  const rows = await many<LeadRow>(sql, params);
  const ids = rows.map((r) => r.id);
  const campaigns = await campaignsFor(ids);
  if (lean) return rows.map((r) => listItem(r, campaigns.get(r.id) ?? []));
  const interactions = await leadInteractions(ids);
  return rows.map((r) => fullItem(r, campaigns.get(r.id) ?? [], interactions.get(r.id) ?? []));
}

export interface LeadPage {
  items: LeadListItem[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export async function leadPage(f: LeadFilters & { page: number; pageSize: number }): Promise<LeadPage> {
  const params: unknown[] = [];
  const where = whereOf(leadFilterSql(f, params));
  const total = Number((await one<{ n: string }>(`select count(*) as n from mailcrm_lead l ${where}`, params))?.n ?? 0);
  const offset = (f.page - 1) * f.pageSize;
  const rows = await many<LeadRow>(
    `select ${LEAD_COLS} from mailcrm_lead l ${where} order by l.created_at desc, l.id desc
      limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, f.pageSize, offset],
  );
  const campaigns = await campaignsFor(rows.map((r) => r.id));
  const items = rows.map((r) => listItem(r, campaigns.get(r.id) ?? []));
  return { items, total, page: f.page, pageSize: f.pageSize, hasMore: offset + items.length < total };
}

// ---- One lead ----

export async function getLead(id: string): Promise<LeadDto> {
  const r = await one<LeadRow>(`select ${LEAD_COLS} from mailcrm_lead l where l.id = $1`, [id]);
  if (!r) throw Errors.notFound('Lead not found');
  const [campaigns, interactions] = await Promise.all([campaignsFor([id]), leadInteractions([id], { externalMail: true })]);
  return fullItem(r, campaigns.get(id) ?? [], interactions.get(id) ?? []);
}

export interface LeadPatch {
  name?: string;
  customData?: Record<string, unknown>;
  enrollmentStatus?: string;
}

/**
 * Change a lead's name or custom fields, or set every one of its enrollments to one status.
 * A status change rebuilds the queue; names and custom fields are read when an email is written,
 * so they need no rebuild. Fix: an unknown status is refused (Quickly quietly made it "active").
 */
export async function patchLead(id: string, patch: LeadPatch): Promise<LeadDto> {
  if (patch.name === undefined && patch.customData === undefined && patch.enrollmentStatus === undefined) {
    throw Errors.validation('Nothing to change');
  }
  let status: string | undefined;
  if (patch.enrollmentStatus !== undefined) {
    status = patch.enrollmentStatus.trim().toLowerCase();
    if (!(ENROLLMENT_STATUSES as readonly string[]).includes(status)) {
      throw Errors.validation(`enrollmentStatus must be one of: ${[...ENROLLMENT_STATUSES].sort().join(', ')}`);
    }
  }
  const changed = await transaction(async (client) => {
    const { rowCount } = await client.query(
      `update mailcrm_lead
          set name = coalesce($2, name),
              custom_data = coalesce($3::jsonb, custom_data),
              updated_at = now()
        where id = $1`,
      [id, patch.name === undefined ? null : patch.name.trim(), patch.customData === undefined ? null : JSON.stringify(patch.customData)],
    );
    if (!rowCount) throw Errors.notFound('Lead not found');
    if (status === undefined) return 0;
    const res = await client.query(
      `update mailcrm_campaign_lead set enrollment_status = $2, updated_at = now()
        where lead_id = $1 and enrollment_status <> $2`,
      [id, status],
    );
    return res.rowCount ?? 0;
  });
  if (changed > 0) await requestGlobalRecalc('lead_patch');
  return getLead(id);
}

/** Delete one lead and everything of it (Fix: its notifications and unsubscribe links too). */
export async function deleteLead(id: string): Promise<{ ok: true }> {
  const enrolled = await transaction(async (db) => {
    await holdQueueLock(db); // the cascade reaches the lead's planned emails
    const cls = await db.query('select 1 from mailcrm_campaign_lead where lead_id = $1 limit 1', [id]);
    const del = await db.query('delete from mailcrm_lead where id = $1', [id]);
    if (!del.rowCount) throw Errors.notFound('Lead not found');
    return (cls.rowCount ?? 0) > 0;
  });
  if (enrolled) await requestGlobalRecalc('lead_deleted');
  return { ok: true };
}

export async function leadHistory(id: string) {
  await assertLead(id);
  const rows = await many<{ campaign_id: string; name: string; step_position: number; sent_at: Date; subject: string }>(
    `select e.campaign_id, c.name, e.step_position, e.sent_at, e.subject
       from mailcrm_email_log e join mailcrm_campaign c on c.id = e.campaign_id
      where e.lead_id = $1 order by e.sent_at desc`,
    [id],
  );
  return rows.map((r) => ({
    campaignId: r.campaign_id,
    campaignName: r.name,
    stepPosition: r.step_position,
    sentAt: r.sent_at.toISOString(),
    subject: r.subject,
  }));
}

export async function leadReplies(id: string) {
  await assertLead(id);
  const rows = await many<{ campaign_id: string; name: string; replied_at: Date; ai_label: string | null }>(
    `select r.campaign_id, c.name, r.replied_at, r.ai_label
       from mailcrm_lead_reply r join mailcrm_campaign c on c.id = r.campaign_id
      where r.lead_id = $1 order by r.replied_at desc`,
    [id],
  );
  return rows.map((r) => ({ campaignId: r.campaign_id, campaignName: r.name, repliedAt: r.replied_at.toISOString(), aiLabel: r.ai_label }));
}

async function assertLead(id: string): Promise<void> {
  if (!(await one('select 1 from mailcrm_lead where id = $1', [id]))) throw Errors.notFound('Lead not found');
}

/**
 * "Mark as replied" for one campaign: the same path as a detected reply (the reply row, active →
 * contacted, planned sends dropped), then that campaign is replanned so a campaign that keeps
 * writing after a reply gets its next steps back. No `lead.replied` event: nobody wrote.
 */
export async function markReplied(leadId: string, campaignId: string): Promise<{ ok: true; created: boolean }> {
  const { newReplyCampaignIds } = await transaction(async (db) => {
    const cl = await db.query('select 1 from mailcrm_campaign_lead where lead_id = $1 and campaign_id = $2', [leadId, campaignId]);
    if (!cl.rowCount) throw Errors.notFound('This lead is not in this campaign');
    return recordLeadReply(db, { leadId, campaignIds: [campaignId] });
  });
  await requestCampaignRecalc(campaignId, 'mark_replied');
  return { ok: true, created: newReplyCampaignIds.length > 0 };
}

// ---- Selections and bulk actions ----

export interface LeadSelection {
  allSelected: boolean;
  leadIds: string[];
  excludedIds: string[];
  filters: LeadFilters;
}

export const DELETE_BATCH = 1000;

/**
 * The selected lead ids, a batch at a time. With `allSelected` the filters are read again for every
 * batch (keyset on id), so a batch that changes rows a filter reads never skips the leads after it.
 */
async function* selectedBatches(sel: LeadSelection): AsyncGenerator<string[]> {
  if (!sel.allSelected) {
    const ids = [...new Set(sel.leadIds)];
    for (let i = 0; i < ids.length; i += DELETE_BATCH) yield ids.slice(i, i + DELETE_BATCH);
    return;
  }
  let cursor: string | null = null;
  for (;;) {
    const params: unknown[] = [];
    const conds = leadFilterSql(sel.filters, params);
    if (sel.excludedIds.length) {
      params.push(sel.excludedIds);
      conds.push(`not (l.id = any($${params.length}::uuid[]))`);
    }
    if (cursor) {
      params.push(cursor);
      conds.push(`l.id < $${params.length}::uuid`);
    }
    const rows: { id: string }[] = await many<{ id: string }>(
      `select l.id from mailcrm_lead l ${whereOf(conds)} order by l.id desc limit ${DELETE_BATCH}`,
      params,
    );
    if (!rows.length) return;
    cursor = rows[rows.length - 1]!.id;
    yield rows.map((r) => r.id);
    if (rows.length < DELETE_BATCH) return;
  }
}

/** Delete leads by id; every row that refers to a lead goes with it (cascade). */
async function deleteBatch(ids: string[]): Promise<{ deleted: number; enrolled: boolean }> {
  return transaction(async (db) => {
    await holdQueueLock(db);
    const cls = await db.query('select 1 from mailcrm_campaign_lead where lead_id = any($1::uuid[]) limit 1', [ids]);
    const del = await db.query('delete from mailcrm_lead where id = any($1::uuid[])', [ids]);
    return { deleted: del.rowCount ?? 0, enrolled: (cls.rowCount ?? 0) > 0 };
  });
}

export async function bulkDelete(sel: LeadSelection): Promise<{ ok: true; deleted: number }> {
  let deleted = 0;
  let enrolled = false;
  for await (const batch of selectedBatches(sel)) {
    const r = await deleteBatch(batch);
    deleted += r.deleted;
    enrolled ||= r.enrolled;
  }
  if (deleted && enrolled) await requestGlobalRecalc('leads_deleted');
  return { ok: true, deleted };
}

/** Set every enrollment of the selected leads to one status. */
export async function bulkStatus(sel: LeadSelection, enrollmentStatus: string): Promise<{ ok: true; updated: number }> {
  let updated = 0;
  for await (const batch of selectedBatches(sel)) {
    const r = await many<{ id: string }>(
      `update mailcrm_campaign_lead set enrollment_status = $2, updated_at = now()
        where lead_id = any($1::uuid[]) and enrollment_status <> $2 returning id`,
      [batch, enrollmentStatus],
    );
    updated += r.length;
  }
  if (updated) await requestGlobalRecalc('leads_status');
  return { ok: true, updated };
}

// ---- Recovery: a bounced or invalid lead gets a corrected address and starts over ----

export interface RecoverItem {
  leadId: string;
  email: string;
}

export interface RecoverResult {
  recovered: number;
  errors: { leadId: string; detail: 'not_found' | 'empty_email' | 'duplicate_email' }[];
  recoveredIds: string[];
  verificationQueued: boolean;
}

/** Whether a recovered address is checked first: asked for, and verification is set up and on. */
async function verifyRecovered(requested: boolean): Promise<boolean> {
  return requested && (await verificationActive());
}

async function recoverOne(db: PoolClient, item: RecoverItem, verify: boolean): Promise<RecoverResult['errors'][number]['detail'] | null> {
  const lead = await db.query('select id from mailcrm_lead where id = $1 for update', [item.leadId]);
  if (!lead.rowCount) return 'not_found';
  const email = item.email.trim().toLowerCase();
  if (!email) return 'empty_email';
  const dup = await db.query('select 1 from mailcrm_lead where lower(email) = $1 and id <> $2', [email, item.leadId]);
  if (dup.rowCount) return 'duplicate_email';
  await db.query(
    `update mailcrm_lead set email = $2, legacy_status = 'active', mx_provider = null, verification_status = $3,
            verification_raw = null, pre_send_decision = null, pre_send_check = null, updated_at = now()
      where id = $1`,
    [item.leadId, email, verify ? 'pending' : null],
  );
  // Every campaign starts over for this lead: active, no interest, not paused.
  await db.query(
    `update mailcrm_campaign_lead set enrollment_status = 'active', interest_status = null, sending_paused = false,
            paused_by_mailbox_id = null, updated_at = now()
      where lead_id = $1`,
    [item.leadId],
  );
  return null;
}

export async function bulkRecover(items: RecoverItem[], verifyRequested: boolean): Promise<RecoverResult> {
  const verify = await verifyRecovered(verifyRequested);
  const errors: RecoverResult['errors'] = [];
  const recoveredIds: string[] = [];
  for (const item of items) {
    try {
      const err = await transaction((db) => recoverOne(db, item, verify));
      if (err) errors.push({ leadId: item.leadId, detail: err });
      else recoveredIds.push(item.leadId);
    } catch (e) {
      // Two items racing for one address: the unique index decides.
      if ((e as { code?: string }).code === '23505') errors.push({ leadId: item.leadId, detail: 'duplicate_email' });
      else throw e;
    }
  }
  const verificationQueued = await afterRecovery(recoveredIds, verify);
  return { recovered: recoveredIds.length, errors, recoveredIds, verificationQueued };
}

/** Verification schedules what passes; without it the queue is rebuilt now. */
async function afterRecovery(ids: string[], verify: boolean): Promise<boolean> {
  if (!ids.length) return false;
  if (verify) {
    // Already marked pending by the recovery itself; the check plans them when it passes.
    await enqueueVerification(ids, { reason: 'recover' });
    return true;
  }
  await requestGlobalRecalc('leads_recovered');
  return false;
}

/** One lead: 400 for an empty address, 409 when another lead has it. */
export async function recoverLead(id: string, email: string, verifyRequested: boolean): Promise<LeadDto> {
  const verify = await verifyRecovered(verifyRequested);
  let err: string | null;
  try {
    err = await transaction((db) => recoverOne(db, { leadId: id, email }, verify));
  } catch (e) {
    if ((e as { code?: string }).code === '23505') err = 'duplicate_email';
    else throw e;
  }
  if (err === 'not_found') throw Errors.notFound('Lead not found');
  if (err === 'empty_email') throw Errors.validation('Email is required');
  if (err === 'duplicate_email') throw new AppError(409, 'DUPLICATE_EMAIL', 'Another lead already uses this email address');
  await afterRecovery([id], verify);
  return getLead(id);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A recovery CSV: `id` (or `lead_id`) and `email` columns, or the first two columns when there is
 * no header. Rows without a lead id or an address are skipped, as in Quickly.
 */
export function parseRecoveryCsv(text: string): RecoverItem[] {
  const rows = parseCsvRows(text.replace(/^\uFEFF/, ''));
  if (!rows.length) throw Errors.validation('Empty CSV');
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  let idIdx: number;
  let emailIdx: number;
  let data: string[][];
  if (header.includes('id') || header.includes('lead_id')) {
    idIdx = header.includes('id') ? header.indexOf('id') : header.indexOf('lead_id');
    emailIdx = header.indexOf('email');
    data = rows.slice(1);
    if (emailIdx < 0) throw Errors.validation('CSV must include id and email columns (header row or first two columns)');
  } else {
    idIdx = 0;
    emailIdx = 1;
    data = rows;
  }
  const items: RecoverItem[] = [];
  for (const parts of data) {
    if (parts.length <= Math.max(idIdx, emailIdx)) continue;
    const leadId = parts[idIdx]!.trim();
    const email = parts[emailIdx]!.trim().replace(/^"|"$/g, '');
    if (UUID_RE.test(leadId) && email) items.push({ leadId: leadId.toLowerCase(), email });
  }
  if (!items.length) throw Errors.validation('No valid id,email rows found');
  return items;
}

/** RFC 4180 rows (quoted fields, doubled quotes, CRLF or LF). */
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

// ---- Export ----

const EXPORT_BATCH = 500;

/**
 * Stream the selection as CSV, 500 leads at a time (Quickly's GET /api/leads/export): id, email,
 * name, verification, campaign names, the enrollments as JSON, the earliest enrollment date, then
 * every custom field (sorted).
 */
export async function exportLeads(f: LeadFilters, res: Response): Promise<void> {
  const baseParams: unknown[] = [];
  const conds = leadFilterSql(f, baseParams);
  const keys = await many<{ k: string }>(
    `select distinct jsonb_object_keys(l.custom_data) as k from mailcrm_lead l
      ${whereOf([...conds, `jsonb_typeof(l.custom_data) = 'object'`])} order by 1`,
    baseParams,
  );
  const customKeys = keys.map((r) => r.k);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="leads_${f.badOnly ? 'bounced_invalid' : 'export'}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.write(
    csvLine(['id', 'email', 'name', 'email_verification_status', 'campaigns', 'enrollments_json', 'enrolled_earliest', ...customKeys]),
  );
  let cursor: { at: Date; id: string } | null = null;
  for (;;) {
    const params = [...baseParams];
    const page = [...conds];
    if (cursor) {
      params.push(cursor.at, cursor.id);
      page.push(`(l.created_at, l.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    const rows: LeadRow[] = await many<LeadRow>(
      `select ${LEAD_COLS} from mailcrm_lead l ${whereOf(page)} order by l.created_at desc, l.id desc limit ${EXPORT_BATCH}`,
      params,
    );
    if (!rows.length) break;
    const last: LeadRow = rows[rows.length - 1]!;
    cursor = { at: last.created_at, id: last.id };
    const campaigns = await campaignsFor(rows.map((r) => r.id));
    let chunk = '';
    for (const r of rows) {
      const cs = campaigns.get(r.id) ?? [];
      const earliest = cs.reduce<string>((min, c) => (!min || c.enrolledAt < min ? c.enrolledAt : min), '');
      const cd = r.custom_data && typeof r.custom_data === 'object' ? r.custom_data : {};
      chunk += csvLine([
        r.id,
        r.email,
        r.name ?? '',
        r.verification_status ?? '',
        cs.map((c) => c.campaignName).join('; '),
        JSON.stringify(
          cs.map((c) => ({
            campaign_id: c.campaignId,
            campaign_public_id: c.campaignPublicId,
            campaign_name: c.campaignName,
            status: c.status,
            interest: c.interest,
            opened: c.opened,
            clicked: c.clicked,
            replied: c.replied,
            sending_paused: c.sendingPaused,
          })),
        ),
        earliest ? earliest.slice(0, 10) : '',
        ...customKeys.map((k) => (cd[k] === null || cd[k] === undefined ? '' : cd[k])),
      ]);
    }
    if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve));
    if (rows.length < EXPORT_BATCH) break;
  }
  res.end();
}

/** For the panel's filter pills: how many leads each status / interest / "bad" filter would show. */
export async function leadCounts(): Promise<{ total: number; bad: number; byStatus: Record<string, number>; byInterest: Record<string, number> }> {
  const [tot, bad, st, intr, inv, rep] = await Promise.all([
    one<{ n: string }>('select count(*) as n from mailcrm_lead'),
    one<{ n: string }>(
      `select count(*) as n from mailcrm_lead l where ${leadFilterSql({ badOnly: true }, [])[0]}`,
    ),
    many<{ s: string; n: string }>('select enrollment_status as s, count(distinct lead_id) as n from mailcrm_campaign_lead group by 1'),
    many<{ s: string | null; n: string }>('select interest_status as s, count(distinct lead_id) as n from mailcrm_campaign_lead group by 1'),
    one<{ n: string }>(`select count(*) as n from mailcrm_lead l where l.verification_status = 'invalid' or l.legacy_status = 'invalid'`),
    one<{ n: string }>('select count(distinct lead_id) as n from mailcrm_lead_reply'),
  ]);
  const byStatus: Record<string, number> = Object.fromEntries(st.map((r) => [r.s, Number(r.n)]));
  byStatus.invalid = Number(inv?.n ?? 0);
  byStatus.replied = Number(rep?.n ?? 0);
  const byInterest: Record<string, number> = Object.fromEntries(intr.map((r) => [r.s ?? 'unset', Number(r.n)]));
  for (const i of LEAD_INTERESTS) byInterest[i] ??= 0;
  return { total: Number(tot?.n ?? 0), bad: Number(bad?.n ?? 0), byStatus, byInterest };
}

