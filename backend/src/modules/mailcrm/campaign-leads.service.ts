import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { assignToBatches, tidyBatches } from './batches.service';
import {
  ELIGIBLE_SQL,
  ENROLLMENT_STATUSES,
  LEAD_INTERESTS,
  RELEASED_SQL,
  TERMINAL_STATUSES,
  normalizeEnrollmentStatus,
  normalizeInterest,
  parseVerificationCell,
} from './campaign-lead-status';
import { campaignRow, likePattern, type CampaignRow } from './campaigns.service';
import { CSV_TOO_LARGE, IMPORT_MAX_BYTES, cell, csvLine, emailProblem, exportFileName, readCsvLeads, type CsvLeadRow } from './csv';
import { leadInteractions, type Interaction } from './interactions';
import { enqueueJob, registerJob } from './jobs';
import { detectProvider, emailDomain, UNKNOWN_PROVIDER } from './mx';
import { hasPersonalizedSteps } from './personalized';
import { holdQueueLock } from './queue/lock';
import { requestAutoReplan, requestGlobalRecalc, requestReserveLeads } from './queue/requests';
import { enqueueVerification, verificationActive } from './verification';

/**
 * Leads inside one campaign (docs/mailcrm.md §Leads): adding them by hand or from a CSV, the
 * Leads-tab table with its filters, enrollment edits, removal and export. Quickly's
 * /api/campaigns/{id}/leads* routes, except that every filter of the Leads tab runs here on the
 * server (Quickly filtered the visible page only, so "select all" could not be combined with a
 * filter).
 */

// ---- Filters shared by the table, bulk removal and export ----

export interface CampaignLeadFilters {
  q?: string;
  status?: string;
  /** An interest, or `unset` for none. */
  interest?: string;
  opened?: 'yes' | 'no';
  clicked?: 'yes' | 'no';
  replied?: 'yes' | 'no';
  /** A verification status, or `unverified` for none. */
  verification?: string;
  /** One batch of this campaign (0060). */
  batchId?: string;
}

/** SQL conditions on `cl` (enrollment) and `l` (lead) for these filters; appends to `params`. */
export function filterSql(f: CampaignLeadFilters, params: unknown[]): string[] {
  const where: string[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (f.q) {
    const pat = p(likePattern(f.q));
    where.push(
      `(l.email ilike ${pat} escape '\\' or l.name ilike ${pat} escape '\\'
        or coalesce(l.custom_data->>'company', '') ilike ${pat} escape '\\'
        or coalesce(l.custom_data->>'domain', '') ilike ${pat} escape '\\')`,
    );
  }
  if (f.status && f.status !== 'all') where.push(`cl.enrollment_status = ${p(f.status)}`);
  if (f.interest && f.interest !== 'all') {
    where.push(f.interest === 'unset' ? 'cl.interest_status is null' : `cl.interest_status = ${p(f.interest)}`);
  }
  const logFlag = (flag: 'opened' | 'clicked', v?: 'yes' | 'no') => {
    if (!v) return;
    const ex = `exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.${flag})`;
    where.push(v === 'yes' ? ex : `not ${ex}`);
  };
  logFlag('opened', f.opened);
  logFlag('clicked', f.clicked);
  if (f.replied) {
    const ex = 'exists (select 1 from mailcrm_lead_reply r where r.campaign_id = cl.campaign_id and r.lead_id = cl.lead_id)';
    where.push(f.replied === 'yes' ? ex : `not ${ex}`);
  }
  if (f.verification && f.verification !== 'all') {
    where.push(f.verification === 'unverified' ? 'l.verification_status is null' : `l.verification_status = ${p(f.verification)}`);
  }
  if (f.batchId) where.push(`cl.batch_id = ${p(f.batchId)}::uuid`);
  return where;
}

// ---- The Leads-tab rows ----

export interface PersonalizedState {
  stepId: string;
  stepPosition: number;
  /** The lead's custom email for this step, when written (null fields fall back to the step's). */
  subject: string | null;
  body: string | null;
  isHtml: boolean | null;
  written: boolean;
  alreadySent: boolean;
}

export interface CampaignLeadDto {
  campaignLeadId: string;
  leadId: string;
  email: string;
  name: string;
  status: string;
  interest: string | null;
  customData: Record<string, unknown>;
  enrolledAt: string;
  /** The lead's batch (0060); null for a lead enrolled before batches. */
  batchNo: number | null;
  /** `none` (no steps), `complete`, or `step` with `stageStep` = the next step to send (1-based). */
  stage: 'none' | 'complete' | 'step';
  stageStep: number | null;
  opened: boolean;
  clicked: boolean;
  replied: boolean;
  sendingPaused: boolean;
  pausedByMailbox: boolean;
  verificationStatus: string | null;
  provider: string | null;
  /** The mailbox of the last send, else of the next planned one. */
  fromMailboxEmail: string | null;
  interactions: Interaction[];
  needsCustomEmail: boolean;
  personalized: PersonalizedState[];
}

interface LeadRowSql {
  campaign_lead_id: string;
  lead_id: string;
  email: string;
  name: string;
  enrollment_status: string;
  interest_status: string | null;
  custom_data: Record<string, unknown>;
  enrolled_at: Date;
  batch_no: number | null;
  sending_paused: boolean;
  paused_by_mailbox_id: string | null;
  verification_status: string | null;
  mx_provider: string | null;
  last_pos: number | null;
  sent_positions: number[] | null;
  opened: boolean | null;
  clicked: boolean | null;
  replied: boolean;
  last_mailbox: string | null;
  next_mailbox: string | null;
}

const ROW_SELECT = `
  select cl.id as campaign_lead_id, cl.lead_id, l.email, l.name, cl.enrollment_status, cl.interest_status,
         l.custom_data, cl.enrolled_at, (select b.batch_no from mailcrm_campaign_batch b where b.id = cl.batch_id) as batch_no,
         cl.sending_paused, cl.paused_by_mailbox_id, l.verification_status, l.mx_provider,
         agg.last_pos, agg.sent_positions, agg.opened, agg.clicked,
         exists (select 1 from mailcrm_lead_reply r where r.campaign_id = cl.campaign_id and r.lead_id = cl.lead_id) as replied,
         (select m.email from mailcrm_email_log e join mailcrm_mailbox m on m.id = e.mailbox_id
           where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id order by e.sent_at desc limit 1) as last_mailbox,
         (select m.email from mailcrm_queue_slot s join mailcrm_mailbox m on m.id = s.mailbox_id
           where s.campaign_lead_id = cl.id order by s.step_position, s.scheduled_at limit 1) as next_mailbox
    from mailcrm_campaign_lead cl
    join mailcrm_lead l on l.id = cl.lead_id
    left join lateral (
      select max(e.step_position) as last_pos, array_agg(distinct e.step_position) as sent_positions,
             bool_or(e.opened) as opened, bool_or(e.clicked) as clicked
        from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id) agg on true`;

/** Above this many rows the timeline is left out of an unpaged list; it is a query per lead batch. */
const INTERACTIONS_MAX_LEADS = 1000;

async function decorate(campaignId: string, rows: LeadRowSql[], withInteractions: boolean): Promise<CampaignLeadDto[]> {
  const steps = await many<{ id: string; position: number; sequence_type: string }>(
    'select id, position, sequence_type from mailcrm_step where campaign_id = $1 order by position',
    [campaignId],
  );
  const personalizedSteps = steps.filter((s) => s.sequence_type === 'personalized');
  const clIds = rows.map((r) => r.campaign_lead_id);
  // The body is returned too, so the custom-email editor opens on what was written (Quickly's
  // editor read a body its API never sent, and opened blank).
  type Override = { subject: string | null; body: string | null; isHtml: boolean | null };
  const overrides = new Map<string, Map<string, Override>>();
  if (personalizedSteps.length && clIds.length) {
    const ov = await many<{ campaign_lead_id: string; step_id: string; subject: string | null; body: string | null; is_html: boolean | null }>(
      'select campaign_lead_id, step_id, subject, body, is_html from mailcrm_custom_email where campaign_lead_id = any($1::uuid[])',
      [clIds],
    );
    for (const o of ov) {
      const m = overrides.get(o.campaign_lead_id) ?? new Map<string, Override>();
      m.set(o.step_id, { subject: o.subject, body: o.body, isHtml: o.is_html });
      overrides.set(o.campaign_lead_id, m);
    }
  }
  const interactions = withInteractions ? await leadInteractions(rows.map((r) => r.lead_id)) : new Map<string, Interaction[]>();

  return rows.map((r) => {
    const last = r.last_pos ?? -1;
    const next = last + 1;
    let stage: CampaignLeadDto['stage'] = 'step';
    if (steps.length === 0) stage = 'none';
    else if (next >= steps.length) stage = 'complete';
    const sent = new Set(r.sent_positions ?? []);
    const written = overrides.get(r.campaign_lead_id) ?? new Map<string, Override>();
    const personalized = personalizedSteps.map((s) => {
      const alreadySent = sent.has(s.position);
      const o = written.get(s.id);
      return {
        stepId: s.id,
        stepPosition: s.position,
        subject: o?.subject ?? null,
        body: o?.body ?? null,
        isHtml: o?.isHtml ?? null,
        written: !!o || alreadySent,
        alreadySent,
      };
    });
    const terminal = TERMINAL_STATUSES.includes(r.enrollment_status);
    return {
      campaignLeadId: r.campaign_lead_id,
      leadId: r.lead_id,
      email: r.email,
      name: r.name,
      status: r.enrollment_status || 'active',
      interest: r.interest_status,
      customData: r.custom_data ?? {},
      enrolledAt: r.enrolled_at.toISOString(),
      batchNo: r.batch_no,
      stage,
      stageStep: stage === 'step' ? next + 1 : null,
      opened: !!r.opened,
      clicked: !!r.clicked,
      replied: r.replied,
      sendingPaused: r.sending_paused,
      pausedByMailbox: !!r.paused_by_mailbox_id,
      verificationStatus: r.verification_status,
      provider: r.mx_provider,
      fromMailboxEmail: r.last_mailbox ?? r.next_mailbox,
      interactions: interactions.get(r.lead_id) ?? [],
      needsCustomEmail: personalized.length > 0 && !terminal && personalized.some((p) => !p.written),
      personalized,
    };
  });
}

/** Every enrollment, newest first (Quickly's default shape: a plain list). */
export async function listCampaignLeads(campaignId: string, filters: CampaignLeadFilters = {}): Promise<CampaignLeadDto[]> {
  await campaignRow(campaignId);
  const params: unknown[] = [campaignId];
  const where = ['cl.campaign_id = $1', ...filterSql(filters, params)];
  const rows = await many<LeadRowSql>(`${ROW_SELECT} where ${where.join(' and ')} order by cl.enrolled_at desc, cl.id desc`, params);
  return decorate(campaignId, rows, rows.length <= INTERACTIONS_MAX_LEADS);
}

export interface CampaignLeadPage {
  items: CampaignLeadDto[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export async function campaignLeadPage(
  campaignId: string,
  q: CampaignLeadFilters & { page: number; pageSize: number },
): Promise<CampaignLeadPage> {
  await campaignRow(campaignId);
  const params: unknown[] = [campaignId];
  const where = ['cl.campaign_id = $1', ...filterSql(q, params)].join(' and ');
  const total = Number(
    (await one<{ n: string }>(`select count(*) as n from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id where ${where}`, params))
      ?.n ?? 0,
  );
  const rows = await many<LeadRowSql>(
    `${ROW_SELECT} where ${where} order by cl.enrolled_at desc, cl.id desc limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}`,
    params,
  );
  return { items: await decorate(campaignId, rows, true), total, page: q.page, pageSize: q.pageSize, hasMore: q.page * q.pageSize < total };
}

/** Counts per verification status ("unverified" = never checked), for the Verified filter pills. */
export async function verificationSummary(campaignId: string): Promise<{ statuses: Record<string, number> }> {
  await campaignRow(campaignId);
  const rows = await many<{ status: string | null; n: string }>(
    `select l.verification_status as status, count(*) as n
       from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id
      where cl.campaign_id = $1 group by l.verification_status`,
    [campaignId],
  );
  return { statuses: Object.fromEntries(rows.map((r) => [r.status ?? 'unverified', Number(r.n)])) };
}

/** Counts behind each Leads-tab filter pill, over the whole campaign. */
export async function filterCounts(campaignId: string) {
  await campaignRow(campaignId);
  const [status, interest, flags] = await Promise.all([
    many<{ k: string; n: string }>(
      'select enrollment_status as k, count(*) as n from mailcrm_campaign_lead where campaign_id = $1 group by 1',
      [campaignId],
    ),
    many<{ k: string | null; n: string }>(
      'select interest_status as k, count(*) as n from mailcrm_campaign_lead where campaign_id = $1 group by 1',
      [campaignId],
    ),
    one<{ opened: string; clicked: string; replied: string; total: string }>(
      `select count(*) as total,
              count(*) filter (where exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.opened)) as opened,
              count(*) filter (where exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.clicked)) as clicked,
              count(*) filter (where exists (select 1 from mailcrm_lead_reply r where r.campaign_id = cl.campaign_id and r.lead_id = cl.lead_id)) as replied
         from mailcrm_campaign_lead cl where cl.campaign_id = $1`,
      [campaignId],
    ),
  ]);
  const verification = await verificationSummary(campaignId);
  return {
    total: Number(flags?.total ?? 0),
    status: Object.fromEntries(status.map((r) => [r.k, Number(r.n)])),
    interest: Object.fromEntries(interest.map((r) => [r.k ?? 'unset', Number(r.n)])),
    opened: Number(flags?.opened ?? 0),
    clicked: Number(flags?.clicked ?? 0),
    replied: Number(flags?.replied ?? 0),
    verification: verification.statuses,
  };
}

// ---- Adding leads (by hand, pasted, or from a CSV) ----

export interface AddEntry {
  email: string;
  name?: string;
  customData?: Record<string, unknown>;
  status?: string | null;
  interest?: string | null;
  /** valid / invalid / pending, or '' to clear; anything else is ignored. */
  verificationStatus?: string | null;
}

interface CleanEntry {
  email: string;
  name: string;
  customData: Record<string, unknown>;
  status: string | null;
  interest: string | null;
  verification: string | null | undefined;
}

export interface EnrollOutcome {
  added: Array<{ campaignLeadId: string; leadId: string; email: string }>;
  alreadyEnrolled: Array<{ leadId: string; email: string }>;
}

/**
 * Find or create each lead, then enroll the ones that are not enrolled yet. `skipDuplicates`
 * checks every campaign (a lead already in any campaign is skipped); off, only this one. A lead
 * that already exists keeps its name unless it had none; its custom fields are filled when empty
 * (`fill`, a manual add) or merged with the new values winning (`merge`, a CSV). Rows arrive
 * deduplicated by email.
 */
async function enrollBatch(
  client: PoolClient,
  campaign: CampaignRow,
  entries: CleanEntry[],
  opts: { skipDuplicates: boolean; mergeMode: 'fill' | 'merge'; personalized: boolean },
): Promise<EnrollOutcome> {
  if (entries.length === 0) return { added: [], alreadyEnrolled: [] };
  const customMerge =
    opts.mergeMode === 'merge'
      ? 'mailcrm_lead.custom_data || excluded.custom_data'
      : `case when mailcrm_lead.custom_data = '{}'::jsonb then excluded.custom_data else mailcrm_lead.custom_data end`;
  const leads = (
    await client.query<{ id: string; email: string }>(
      `insert into mailcrm_lead (email, name, custom_data)
       select e, n, c from unnest($1::text[], $2::text[], $3::jsonb[]) as t(e, n, c)
       on conflict (lower(email)) do update
         set name = case when mailcrm_lead.name = '' then excluded.name else mailcrm_lead.name end,
             custom_data = ${customMerge},
             updated_at = now()
       returning id, lower(email) as email`,
      [entries.map((e) => e.email), entries.map((e) => e.name), entries.map((e) => JSON.stringify(e.customData ?? {}))],
    )
  ).rows;
  const leadId = new Map(leads.map((l) => [l.email, l.id]));
  const ids = leads.map((l) => l.id);

  const enrolled = new Set(
    (
      await client.query<{ lead_id: string }>(
        opts.skipDuplicates
          ? 'select distinct lead_id from mailcrm_campaign_lead where lead_id = any($1::uuid[])'
          : 'select lead_id from mailcrm_campaign_lead where campaign_id = $2 and lead_id = any($1::uuid[])',
        opts.skipDuplicates ? [ids] : [ids, campaign.id],
      )
    ).rows.map((r) => r.lead_id),
  );

  const toEnroll = entries.filter((e) => !enrolled.has(leadId.get(e.email)!));
  const alreadyEnrolled = entries.filter((e) => enrolled.has(leadId.get(e.email)!)).map((e) => ({ leadId: leadId.get(e.email)!, email: e.email }));
  if (toEnroll.length === 0) return { added: [], alreadyEnrolled };

  const statusFor = (e: CleanEntry) => {
    const s = e.status ? normalizeEnrollmentStatus(e.status) : 'active';
    // A campaign with personalized steps holds a new lead until its copy is written (not in ASAP mode).
    return opts.personalized && s === 'active' && campaign.custom_sequence_mode !== 'asap' ? 'needs_custom_email' : s;
  };
  // In the rows' order, so `seq` (0060) keeps a file's order and batches are cut from it.
  const inserted = (
    await client.query<{ id: string; lead_id: string }>(
      `insert into mailcrm_campaign_lead (campaign_id, lead_id, enrollment_status, interest_status)
       select $1, l, s, i from unnest($2::uuid[], $3::text[], $4::text[]) with ordinality as t(l, s, i, ord)
        order by ord
       on conflict (campaign_id, lead_id) do nothing
       returning id, lead_id`,
      [
        campaign.id,
        toEnroll.map((e) => leadId.get(e.email)!),
        toEnroll.map(statusFor),
        toEnroll.map((e) => (e.interest === null ? null : normalizeInterest(e.interest))),
      ],
    )
  ).rows;
  const clFor = new Map(inserted.map((r) => [r.lead_id, r.id]));
  // Every new enrollment goes into a batch, which decides when it is first planned (0060).
  await assignToBatches(client, campaign.id, inserted.map((r) => r.id));

  // A verification value given with the row (a CSV column, or the API) is applied to new enrollments only.
  const verify = toEnroll.filter((e) => e.verification !== undefined && clFor.has(leadId.get(e.email)!));
  if (verify.length) {
    await client.query(
      `update mailcrm_lead l set verification_status = t.v, updated_at = now()
         from unnest($1::uuid[], $2::text[]) as t(id, v) where l.id = t.id`,
      [verify.map((e) => leadId.get(e.email)!), verify.map((e) => e.verification ?? null)],
    );
  }

  const added: EnrollOutcome['added'] = [];
  for (const e of toEnroll) {
    const lid = leadId.get(e.email)!;
    const clId = clFor.get(lid);
    if (clId) added.push({ campaignLeadId: clId, leadId: lid, email: e.email });
    else alreadyEnrolled.push({ leadId: lid, email: e.email }); // enrolled by a concurrent request
  }
  return { added, alreadyEnrolled };
}

/**
 * After a batch commits: hand the new leads to verification, or to the planner (only those the
 * sender could actually send to); and look up their mail providers in the background.
 *
 * "Verify after adding" applies only while verification is on and set up. A lead that arrives
 * marked pending (a CSV's email_verification_status column) is checked too, or, with verification
 * off, goes back to unverified: nothing would ever check it, and pending is never sent (Quickly
 * left such leads waiting for good).
 */
async function afterEnroll(campaignId: string, added: EnrollOutcome['added'], verify: boolean): Promise<{ verificationQueued: boolean; queued: number }> {
  if (added.length === 0) return { verificationQueued: false, queued: 0 };
  const leadIds = added.map((a) => a.leadId);
  let verificationQueued = false;
  let queued = 0;
  const active = await verificationActive();
  if (verify && active) {
    await enqueueVerification(leadIds, { campaignId, reason: 'enroll' });
    verificationQueued = true;
  } else {
    const waiting = await many<{ id: string }>(`select id from mailcrm_lead where id = any($1::uuid[]) and verification_status = 'pending'`, [leadIds]);
    if (waiting.length && active) {
      await enqueueVerification(waiting.map((w) => w.id), { campaignId, reason: 'enroll' });
      verificationQueued = true;
    } else if (waiting.length) {
      await many(`update mailcrm_lead set verification_status = null, updated_at = now() where id = any($1::uuid[]) and verification_status = 'pending'`, [
        waiting.map((w) => w.id),
      ]);
    }
    const eligible = await many<{ id: string }>(
      `select cl.id from mailcrm_campaign_lead cl
         join mailcrm_lead l on l.id = cl.lead_id join mailcrm_campaign c on c.id = cl.campaign_id
        where cl.id = any($1::uuid[]) and ${ELIGIBLE_SQL} and ${RELEASED_SQL}`,
      [added.map((a) => a.campaignLeadId)],
    );
    if (eligible.length) {
      await requestReserveLeads(campaignId, eligible.map((r) => r.id));
      queued = eligible.length;
    }
  }
  const missing = await many<{ id: string }>('select id from mailcrm_lead where id = any($1::uuid[]) and mx_provider is null', [leadIds]);
  if (missing.length) await queueProviderDetection(missing.map((m) => m.id));
  // Automatic batches (0064): the new leads went into batches at the stored size; the re-plan sizes
  // and times them to fit the days. Asked only after the commit, so it sees them.
  await requestAutoReplan('leads_added');
  return { verificationQueued, queued };
}

export interface AddOptions {
  skipDuplicates: boolean;
  verifyEmails: boolean;
  confirmOnly: boolean;
}

export interface AddPreview {
  preview: true;
  totalValid: number;
  /** Provider → how many addresses, most first. */
  providers: Record<string, number>;
  totalFlagged: number;
  flagged: { invalidFormat: string[]; invalidFormatCount: number; duplicatesInBatch: number };
}

export interface AddResult {
  ok: true;
  added: number;
  alreadyEnrolled: number;
  /** The first 100 addresses skipped as already enrolled (with skipDuplicates). */
  duplicateLeads: string[];
  duplicatesInBatch: number;
  errors: number;
  results: Array<{ email: string; status: 'added' | 'already_enrolled' | 'error'; leadId?: string; detail?: string }>;
  verificationQueued: boolean;
  /** New leads handed to the planner. */
  queuedForScheduling: number;
}

/**
 * The review's provider counts, within a time budget (fix, 2026-12-14). They were one MX lookup per
 * domain, one after another: a 32,824-lead CSV has 9,506 domains, about 37 minutes at ~230 ms a
 * lookup, so the review of a big file never answered. The panel's proxy gives up after 2 minutes, and
 * production's showed "Could not reach the backend API … (fetch failed)". Now the busiest domains go
 * first, 20 at a time, for at most 15 seconds. Leads on domains not reached by then count as
 * NOT_CHECKED_PROVIDER: the import still queues their lookup (`detect_providers`), so each lead's
 * provider is filled in afterwards, as before.
 */
export const NOT_CHECKED_PROVIDER = 'Not checked yet';
const REVIEW_LOOKUP_BUDGET_MS = 15_000;
const REVIEW_LOOKUP_CONCURRENCY = 20;

export async function providerCounts(
  emails: string[],
  opts: { budgetMs?: number; concurrency?: number } = {},
): Promise<Record<string, number>> {
  const budgetMs = opts.budgetMs ?? REVIEW_LOOKUP_BUDGET_MS;
  const concurrency = opts.concurrency ?? REVIEW_LOOKUP_CONCURRENCY;
  // One address per domain, and how many leads each domain holds.
  const perDomain = new Map<string, { email: string; n: number }>();
  for (const email of emails) {
    const domain = emailDomain(email);
    const d = perDomain.get(domain);
    if (d) d.n += 1;
    else perDomain.set(domain, { email, n: 1 });
  }
  const order = [...perDomain.entries()].sort((a, b) => b[1].n - a[1].n);
  const found = new Map<string, string>();
  let next = 0;
  let open = true;
  const worker = async () => {
    while (open && next < order.length) {
      const [domain, { email }] = order[next++]!;
      // detectProvider never throws: a failed lookup is null.
      const provider = (await detectProvider(email)) ?? UNKNOWN_PROVIDER;
      if (open) found.set(domain, provider);
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs);
  });
  // Lookups still in flight at the deadline finish on their own (each is capped by the resolver's
  // timeout) and only warm the cache; the review no longer waits for them.
  await Promise.race([Promise.all(Array.from({ length: Math.min(concurrency, order.length) }, worker)), deadline]);
  open = false;
  clearTimeout(timer);
  const counts = new Map<string, number>();
  for (const [domain, { n }] of order) {
    const provider = found.get(domain) ?? NOT_CHECKED_PROVIDER;
    counts.set(provider, (counts.get(provider) ?? 0) + n);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]));
}

/**
 * Add leads to a campaign (Quickly's POST /campaigns/{id}/leads). `confirmOnly` reviews the list
 * without writing: valid addresses, their providers, malformed ones, duplicates in the list.
 */
export async function addLeads(campaignId: string, input: AddEntry[], opts: AddOptions): Promise<AddPreview | AddResult> {
  const campaign = await campaignRow(campaignId);
  if (input.length === 0) throw Errors.validation('No leads provided');

  const seen = new Set<string>();
  const deduped: AddEntry[] = [];
  for (const e of input) {
    const norm = (e.email ?? '').trim().toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    deduped.push(e);
  }
  const duplicatesInBatch = input.length - deduped.length;

  if (opts.confirmOnly) {
    const valid: string[] = [];
    const invalid: string[] = [];
    for (const e of deduped) {
      const email = (e.email ?? '').trim().toLowerCase();
      if (emailProblem(email)) invalid.push(e.email || '(empty)');
      else valid.push(email);
    }
    return {
      preview: true,
      totalValid: valid.length,
      providers: await providerCounts(valid),
      totalFlagged: invalid.length + duplicatesInBatch,
      flagged: { invalidFormat: invalid.slice(0, 100), invalidFormatCount: invalid.length, duplicatesInBatch },
    };
  }

  const results: AddResult['results'] = [];
  const clean: CleanEntry[] = [];
  let errors = 0;
  for (const e of deduped) {
    const email = (e.email ?? '').trim().toLowerCase();
    const problem = emailProblem(email);
    if (problem) {
      errors += 1;
      results.push({ email: e.email ?? '', status: 'error', detail: problem === 'empty' ? 'Empty email' : 'Invalid email' });
      continue;
    }
    clean.push({
      email,
      name: (e.name ?? '').trim().slice(0, 255),
      customData: e.customData ?? {},
      status: e.status ?? null,
      interest: e.interest === undefined ? null : e.interest,
      verification: e.verificationStatus === undefined ? undefined : parseVerificationCell(e.verificationStatus),
    });
  }

  const outcome = await transaction(async (client) => {
    const personalized = await hasPersonalizedSteps(campaignId, client);
    return enrollBatch(client, campaign, clean, { skipDuplicates: opts.skipDuplicates, mergeMode: 'fill', personalized });
  });
  const after = await afterEnroll(campaignId, outcome.added, opts.verifyEmails);

  const addedBy = new Map(outcome.added.map((a) => [a.email, a]));
  const dupBy = new Map(outcome.alreadyEnrolled.map((a) => [a.email, a]));
  for (const e of clean) {
    const a = addedBy.get(e.email);
    if (a) results.push({ email: e.email, status: 'added', leadId: a.leadId });
    else results.push({ email: e.email, status: 'already_enrolled', leadId: dupBy.get(e.email)?.leadId });
  }
  return {
    ok: true,
    added: outcome.added.length,
    alreadyEnrolled: outcome.alreadyEnrolled.length,
    duplicateLeads: opts.skipDuplicates ? outcome.alreadyEnrolled.slice(0, 100).map((d) => d.email) : [],
    duplicatesInBatch,
    errors,
    results,
    verificationQueued: after.verificationQueued,
    queuedForScheduling: after.queued,
  };
}

// ---- CSV import ----

export const IMPORT_BATCH = 500;

export interface CsvImportStats {
  added: number;
  alreadyEnrolled: number;
  duplicatesInBatch: number;
  errors: number;
  duplicateLeads: string[];
}

const NUL = '\u0000';

function toEntry(row: CsvLeadRow): CleanEntry {
  return {
    email: row.email,
    name: row.name,
    customData: row.customData,
    status: cell(row.cells, 'status'),
    interest: cell(row.cells, 'interest'),
    verification: (() => {
      const raw = cell(row.cells, 'email_verification_status');
      return raw === null ? undefined : parseVerificationCell(raw);
    })(),
  };
}

/** The dry run: what an import would do, without writing anything. */
export async function previewCsvImport(buf: Buffer): Promise<AddPreview> {
  let invalidCount = 0;
  const invalid: string[] = [];
  let duplicates = 0;
  const seen = new Set<string>();
  const valid: string[] = [];
  for await (const row of readCsvLeads(buf)) {
    if (emailProblem(row.email)) {
      invalidCount += 1;
      if (invalid.length < 100) invalid.push(row.email || '(empty)');
      continue;
    }
    if (seen.has(row.email)) {
      duplicates += 1;
      continue;
    }
    seen.add(row.email);
    valid.push(row.email);
  }
  return {
    preview: true,
    totalValid: valid.length,
    providers: await providerCounts(valid),
    totalFlagged: invalidCount + duplicates,
    flagged: { invalidFormat: invalid, invalidFormatCount: invalidCount, duplicatesInBatch: duplicates },
  };
}

/**
 * Enroll a CSV's rows in batches of 500, each its own transaction. `startRow` data rows are
 * skipped (a resumed import), and `checkpoint` runs after each batch commits so a background job
 * can record its progress. Re-running a row is harmless: enrollment is checked per campaign.
 */
export async function processCsvImport(
  campaignId: string,
  buf: Buffer,
  opts: {
    skipDuplicates: boolean;
    verifyEmails: boolean;
    startRow?: number;
    initial?: CsvImportStats;
    checkpoint?: (rowsDone: number, stats: CsvImportStats) => Promise<void>;
  },
): Promise<CsvImportStats & { totalRows: number; rowsDone: number; verificationQueued: boolean; queuedForScheduling: number }> {
  const campaign = await campaignRow(campaignId);
  const startRow = opts.startRow ?? 0;
  const stats: CsvImportStats = opts.initial
    ? { ...opts.initial, duplicateLeads: [...opts.initial.duplicateLeads] }
    : { added: 0, alreadyEnrolled: 0, duplicatesInBatch: 0, errors: 0, duplicateLeads: [] };
  const seen = new Set<string>();
  let pending: CleanEntry[] = [];
  let rowsDone = startRow;
  let verificationQueued = false;
  let queued = 0;

  const flush = async () => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    const outcome = await transaction(async (client) => {
      const personalized = await hasPersonalizedSteps(campaignId, client);
      return enrollBatch(client, campaign, batch, { skipDuplicates: opts.skipDuplicates, mergeMode: 'merge', personalized });
    });
    stats.added += outcome.added.length;
    stats.alreadyEnrolled += outcome.alreadyEnrolled.length;
    if (opts.skipDuplicates) {
      for (const d of outcome.alreadyEnrolled) if (stats.duplicateLeads.length < 100) stats.duplicateLeads.push(d.email);
    }
    const after = await afterEnroll(campaignId, outcome.added, opts.verifyEmails);
    verificationQueued ||= after.verificationQueued;
    queued += after.queued;
  };

  for await (const row of readCsvLeads(buf)) {
    const dataIndex = row.rowNum - 1;
    if (dataIndex <= startRow) {
      // Rows a previous run committed still count towards the in-file duplicate check.
      if (!emailProblem(row.email)) seen.add(row.email);
      continue;
    }
    rowsDone = dataIndex;
    const hasNul = row.name.includes(NUL) || Object.entries(row.customData).some(([k, v]) => k.includes(NUL) || v.includes(NUL));
    if (emailProblem(row.email) || hasNul) stats.errors += 1;
    else if (seen.has(row.email)) stats.duplicatesInBatch += 1;
    else {
      seen.add(row.email);
      pending.push(toEntry(row));
      if (pending.length >= IMPORT_BATCH) {
        await flush();
        await opts.checkpoint?.(rowsDone, stats);
      }
    }
  }
  await flush();
  if (rowsDone > startRow) await opts.checkpoint?.(rowsDone, stats);

  return {
    ...stats,
    totalRows: stats.added + stats.alreadyEnrolled + stats.duplicatesInBatch + stats.errors,
    rowsDone,
    verificationQueued,
    queuedForScheduling: queued,
  };
}

/** Keep the file for a background import; the job reads it back. */
export async function stageImport(campaignId: string, filename: string, buf: Buffer): Promise<string> {
  const row = await one<{ id: string }>(
    'insert into mailcrm_import_file (campaign_id, filename, size_bytes, data) values ($1, $2, $3, $4) returning id',
    [campaignId, filename.slice(0, 255), buf.length, buf],
  );
  return row!.id;
}

export async function startAsyncImport(campaignId: string, filename: string, buf: Buffer, opts: { skipDuplicates: boolean; verifyEmails: boolean }) {
  await campaignRow(campaignId);
  await many(`delete from mailcrm_import_file where created_at < now() - interval '48 hours'`);
  const fileId = await stageImport(campaignId, filename, buf);
  const jobId = await enqueueJob('csv_import', {
    campaignId,
    fileId,
    skipDuplicates: opts.skipDuplicates,
    verifyEmails: opts.verifyEmails,
    rowOffset: 0,
    added: 0,
    alreadyEnrolled: 0,
    duplicatesInBatch: 0,
    errors: 0,
    duplicateLeads: [],
  });
  return { jobId, status: 'queued', rowOffset: 0 };
}

export async function importStatus(campaignId: string, jobId: string) {
  const job = await one<{ id: string; kind: string; status: string; payload: Record<string, any>; last_error: string | null }>(
    'select id, kind, status, payload, last_error from mailcrm_job where id = $1',
    [jobId],
  );
  const p = job?.payload ?? {};
  if (!job || job.kind !== 'csv_import' || p.campaignId !== campaignId) throw Errors.notFound('Import job not found');
  const n = (k: string) => Number(p[k] ?? 0);
  return {
    jobId: job.id,
    status: job.status,
    rowOffset: n('rowOffset'),
    added: n('added'),
    alreadyEnrolled: n('alreadyEnrolled'),
    duplicatesInBatch: n('duplicatesInBatch'),
    errors: n('errors'),
    totalRows: n('added') + n('alreadyEnrolled') + n('duplicatesInBatch') + n('errors'),
    duplicateLeads: (p.duplicateLeads as string[]) ?? [],
    verificationQueued: !!p.verificationQueued,
    error: job.last_error ?? '',
  };
}

registerJob('csv_import', async (payload, job) => {
  const file = await one<{ data: Buffer }>('select data from mailcrm_import_file where id = $1', [payload.fileId]);
  if (!file) throw new Error('The uploaded file is gone (it was deleted or expired)');
  const exists = await one('select 1 from mailcrm_campaign where id = $1', [payload.campaignId]);
  if (!exists) {
    await many('delete from mailcrm_import_file where id = $1', [payload.fileId]);
    return; // the campaign was deleted mid-import: nothing left to do
  }
  const save = async (extra: Record<string, unknown>) => {
    await many(`update mailcrm_job set payload = payload || $2::jsonb, updated_at = now() where id = $1`, [job.id, JSON.stringify(extra)]);
  };
  const result = await processCsvImport(payload.campaignId, file.data, {
    skipDuplicates: payload.skipDuplicates !== false,
    verifyEmails: !!payload.verifyEmails,
    startRow: Number(payload.rowOffset ?? 0),
    initial: {
      added: Number(payload.added ?? 0),
      alreadyEnrolled: Number(payload.alreadyEnrolled ?? 0),
      duplicatesInBatch: Number(payload.duplicatesInBatch ?? 0),
      errors: Number(payload.errors ?? 0),
      duplicateLeads: (payload.duplicateLeads as string[]) ?? [],
    },
    checkpoint: async (rowsDone, s) => save({ rowOffset: rowsDone, ...s }),
  });
  await save({ verificationQueued: result.verificationQueued || !!payload.verificationQueued });
  await many('delete from mailcrm_import_file where id = $1', [payload.fileId]);
});

// ---- Editing and removing enrollments ----

export interface EnrollmentPatch {
  status?: string;
  interest?: string | null;
  sendingPaused?: boolean;
}

/** Status, interest ('' or null clears it) and the per-lead pause. The queue is rebuilt after. */
export async function patchEnrollment(campaignId: string, leadId: string, patch: EnrollmentPatch) {
  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (sql: string, v?: unknown) => {
    if (v !== undefined) params.push(v);
    sets.push(v !== undefined ? sql.replace('?', `$${params.length}`) : sql);
  };
  if (patch.status !== undefined) {
    const s = patch.status.trim().toLowerCase();
    if (!(ENROLLMENT_STATUSES as readonly string[]).includes(s)) {
      throw Errors.validation(`status must be one of: ${[...ENROLLMENT_STATUSES].sort().join(', ')}`);
    }
    set('enrollment_status = ?', s);
  }
  if (patch.interest !== undefined) {
    const raw = (patch.interest ?? '').trim();
    const norm = normalizeInterest(raw);
    if (raw && raw.toLowerCase() !== 'null' && norm === null) {
      throw Errors.validation(`interest must be one of: ${[...LEAD_INTERESTS].sort().join(', ')} or empty to clear`);
    }
    set('interest_status = ?', norm);
  }
  if (patch.sendingPaused !== undefined) {
    set('sending_paused = ?', patch.sendingPaused);
    // Resumed by hand: it is no longer a mailbox's pause either.
    if (!patch.sendingPaused) set('paused_by_mailbox_id = null');
  }
  if (sets.length === 0) throw Errors.validation('Nothing to change');
  params.push(campaignId, leadId);
  const row = await one<{ enrollment_status: string; interest_status: string | null; sending_paused: boolean }>(
    `update mailcrm_campaign_lead set ${sets.join(', ')}, updated_at = now()
      where campaign_id = $${params.length - 1} and lead_id = $${params.length}
      returning enrollment_status, interest_status, sending_paused`,
    params,
  );
  if (!row) throw Errors.notFound('This lead is not in this campaign');
  await requestGlobalRecalc('enrollment_patch');
  return { ok: true as const, status: row.enrollment_status, interest: row.interest_status, sendingPaused: row.sending_paused };
}

/** Take a lead out of a campaign (its planned sends go too). The lead itself stays. */
export async function removeLead(campaignId: string, leadId: string): Promise<{ ok: true }> {
  const removed = await transaction(async (db) => {
    await holdQueueLock(db); // the enrollment's slots may be the ones a running rebuild is writing
    const r = await db.query('delete from mailcrm_campaign_lead where campaign_id = $1 and lead_id = $2', [campaignId, leadId]);
    if (r.rowCount) await tidyBatches(db, campaignId);
    return r.rowCount ?? 0;
  });
  if (!removed) throw Errors.notFound('This lead is not in this campaign');
  await requestGlobalRecalc('lead_removed');
  return { ok: true };
}

export interface LeadSelection {
  allSelected: boolean;
  leadIds: string[];
  excludedIds: string[];
  filters: CampaignLeadFilters;
}

/** Take the selected leads out of the campaign: listed ids, or everything matching the filters minus exclusions. */
export async function bulkRemove(campaignId: string, sel: LeadSelection): Promise<{ ok: true; removed: number }> {
  await campaignRow(campaignId);
  const params: unknown[] = [campaignId];
  let where: string[];
  if (!sel.allSelected) {
    if (sel.leadIds.length === 0) return { ok: true, removed: 0 };
    params.push(sel.leadIds);
    where = ['cl.campaign_id = $1', 'cl.lead_id = any($2::uuid[])'];
  } else {
    where = ['cl.campaign_id = $1', ...filterSql(sel.filters, params)];
    if (sel.excludedIds.length) {
      params.push(sel.excludedIds);
      where.push(`not (cl.lead_id = any($${params.length}::uuid[]))`);
    }
  }
  const removed = await transaction(async (db) => {
    await holdQueueLock(db);
    const r = await db.query(`delete from mailcrm_campaign_lead cl using mailcrm_lead l where l.id = cl.lead_id and ${where.join(' and ')}`, params);
    if (r.rowCount) await tidyBatches(db, campaignId);
    return r.rowCount ?? 0;
  });
  if (removed) await requestGlobalRecalc('leads_removed');
  return { ok: true, removed };
}

// ---- Export ----

const EXPORT_HEADER = ['email', 'name', 'status', 'interest', 'email_verification_status', 'opened', 'clicked', 'replied'];
const EXPORT_BATCH = 500;

/**
 * Stream the campaign's leads as CSV, 500 at a time: the built-in columns, then every custom field
 * (sorted). Takes the same filters as the Leads tab, so "Export (filtered)" matches the table.
 */
export async function exportCampaignLeads(campaignId: string, filters: CampaignLeadFilters, res: Response): Promise<void> {
  const campaign = await campaignRow(campaignId);
  const baseParams: unknown[] = [campaignId];
  const where = ['cl.campaign_id = $1', ...filterSql(filters, baseParams)].join(' and ');

  const keys = await many<{ k: string }>(
    `select distinct jsonb_object_keys(l.custom_data) as k
       from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id
      where ${where} and jsonb_typeof(l.custom_data) = 'object' order by 1`,
    baseParams,
  );
  const customKeys = keys.map((r) => r.k);

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${exportFileName(campaign.name)}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.write(csvLine([...EXPORT_HEADER, ...customKeys]));

  let cursor: string | null = null;
  for (;;) {
    const params = [...baseParams];
    let page = where;
    if (cursor) {
      params.push(cursor);
      page += ` and cl.id < $${params.length}`;
    }
    const rows: Array<{
      id: string;
      email: string;
      name: string;
      enrollment_status: string;
      interest_status: string | null;
      verification_status: string | null;
      custom_data: Record<string, unknown>;
      opened: boolean;
      clicked: boolean;
      replied: boolean;
    }> = await many(
      `select cl.id, l.email, l.name, cl.enrollment_status, cl.interest_status, l.verification_status, l.custom_data,
              exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.opened) as opened,
              exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.clicked) as clicked,
              exists (select 1 from mailcrm_lead_reply r where r.campaign_id = cl.campaign_id and r.lead_id = cl.lead_id) as replied
         from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id
        where ${page} order by cl.id desc limit ${EXPORT_BATCH}`,
      params,
    );
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;
    let chunk = '';
    for (const r of rows) {
      const cd = r.custom_data ?? {};
      chunk += csvLine([
        r.email,
        r.name ?? '',
        r.enrollment_status || 'active',
        r.interest_status ?? '',
        r.verification_status ?? '',
        r.opened ? '1' : '0',
        r.clicked ? '1' : '0',
        r.replied ? '1' : '0',
        ...customKeys.map((k) => (cd[k] === null || cd[k] === undefined ? '' : cd[k])),
      ]);
    }
    if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve));
    if (rows.length < EXPORT_BATCH) break;
  }
  res.end();
}

// ---- Mail provider lookups ----

const PROVIDER_JOB_BATCH = 1000;

/** Look up mail providers in the background, a job per 1000 leads. */
export async function queueProviderDetection(leadIds: string[]): Promise<number> {
  for (let i = 0; i < leadIds.length; i += PROVIDER_JOB_BATCH) {
    await enqueueJob('detect_providers', { leadIds: leadIds.slice(i, i + PROVIDER_JOB_BATCH) });
  }
  return leadIds.length;
}

/** "Detect providers": look up every lead in the campaign again. */
export async function detectCampaignProviders(campaignId: string): Promise<{ ok: true; queued: number }> {
  await campaignRow(campaignId);
  const rows = await many<{ lead_id: string }>('select lead_id from mailcrm_campaign_lead where campaign_id = $1', [campaignId]);
  return { ok: true, queued: await queueProviderDetection(rows.map((r) => r.lead_id)) };
}

registerJob('detect_providers', async (payload) => {
  const ids = (payload.leadIds as string[]) ?? [];
  if (ids.length === 0) return;
  const leads = await many<{ id: string; email: string; mx_provider: string | null }>(
    'select id, email, mx_provider from mailcrm_lead where id = any($1::uuid[])',
    [ids],
  );
  const updates: Array<[string, string]> = [];
  let next = 0;
  // Ten lookups at a time; addresses on one domain share a cached answer.
  await Promise.all(
    Array.from({ length: Math.min(10, leads.length) }, async () => {
      while (next < leads.length) {
        const l = leads[next++];
        const provider = await detectProvider(l.email);
        if (provider && provider !== l.mx_provider) updates.push([l.id, provider]);
      }
    }),
  );
  if (updates.length) {
    await many(
      `update mailcrm_lead l set mx_provider = t.p, updated_at = now()
         from unnest($1::uuid[], $2::text[]) as t(id, p) where l.id = t.id`,
      [updates.map((u) => u[0]), updates.map((u) => u[1])],
    );
  }
});

/** Size check for an uploaded CSV body (express.raw enforces the hard limit too). */
export function assertCsvSize(buf: unknown): Buffer {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw Errors.validation('Upload a CSV file (send it as the request body with Content-Type: text/csv)');
  }
  if (buf.length > IMPORT_MAX_BYTES) throw new AppError(413, 'PAYLOAD_TOO_LARGE', CSV_TOO_LARGE);
  return buf;
}
