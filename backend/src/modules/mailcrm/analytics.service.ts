import { env } from '../../config/env';
import { many, one } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { likePattern } from './campaigns.service';
import type { SentFilter } from './analytics.schemas';
import { addDays, zonedTimeToUtc } from './time';

/**
 * Analytics (docs/mailcrm.md §Analytics; Quickly's routers/analytics.py and the campaign analytics in
 * routers/campaigns.py). Every answer is bounded by its date range or its page size, never by the
 * number of campaigns or emails: totals are grouped in SQL.
 *
 * Quickly's definitions, kept: an email counts on the day it was sent, an open or click on the day it
 * happened; "unique" opens and clicks count distinct IP addresses; a reply counts unless the lead's
 * interest is out-of-office or auto-reply. Changes (fixes):
 * - Quickly cut days at UTC midnight, so a morning in India showed under yesterday. Here a day is the
 *   owner's day, in the browser's time zone (DEFAULT_TIMEZONE when none is given).
 * - Quickly's open and click rates divided every open or click by the emails sent, so they could pass
 *   100%. `emailsOpened` / `emailsClicked` count the emails sent in the range that were opened or
 *   clicked (the log's flags), which is what a rate needs and what Quickly's campaign stats use.
 */

export interface RangeQuery {
  startDate: string;
  endDate: string;
  tz?: string;
  campaignId?: string[];
}

interface Bounds {
  start: Date;
  end: Date;
  tz: string;
}

/** [start of startDate, start of the day after endDate) in the zone. */
export function rangeBounds(startDate: string, endDate: string, tz?: string): Bounds {
  const zone = tz || env.DEFAULT_TIMEZONE;
  return { start: zonedTimeToUtc(startDate, 0, zone), end: zonedTimeToUtc(addDays(endDate, 1), 0, zone), tz: zone };
}

const REPLY_COUNTS = `(cl.interest_status is null or cl.interest_status not in ('out_of_office', 'auto_reply'))`;

/** The four per-range aggregates, as SQL with $1 = start, $2 = end, $3 = zone, $4 = campaign ids or null. */
function aggregates(byCampaign: boolean): { sent: string; opens: string; clicks: string; replies: string } {
  const dayOf = (col: string) => `to_char(${col} at time zone $3, 'YYYY-MM-DD')`;
  const camp = (col: string) => (byCampaign ? `, ${col}` : '');
  const group = byCampaign ? 'group by 1, 2' : 'group by 1';
  return {
    sent: `select ${dayOf('e.sent_at')} as day${camp('e.campaign_id as campaign_id')}, count(*)::int as n,
                  count(*) filter (where e.opened)::int as opened, count(*) filter (where e.clicked)::int as clicked
             from mailcrm_email_log e
            where e.sent_at >= $1 and e.sent_at < $2 and ($4::uuid[] is null or e.campaign_id = any($4))
            ${group}`,
    opens: `select ${dayOf('o.opened_at')} as day${camp('e.campaign_id as campaign_id')},
                   count(*)::int as total, count(distinct o.ip_address)::int as uniq
              from mailcrm_email_open o join mailcrm_email_log e on e.id = o.email_log_id
             where o.opened_at >= $1 and o.opened_at < $2 and ($4::uuid[] is null or e.campaign_id = any($4))
             ${group}`,
    clicks: `select ${dayOf('k.clicked_at')} as day${camp('e.campaign_id as campaign_id')},
                    count(*)::int as total, count(distinct k.ip_address)::int as uniq
               from mailcrm_email_click k join mailcrm_email_log e on e.id = k.email_log_id
              where k.clicked_at >= $1 and k.clicked_at < $2 and ($4::uuid[] is null or e.campaign_id = any($4))
              ${group}`,
    replies: `select ${dayOf('r.replied_at')} as day${camp('r.campaign_id as campaign_id')}, count(*)::int as n
                from mailcrm_lead_reply r
                join mailcrm_campaign_lead cl on cl.lead_id = r.lead_id and cl.campaign_id = r.campaign_id
               where r.replied_at >= $1 and r.replied_at < $2 and ${REPLY_COUNTS}
                 and ($4::uuid[] is null or r.campaign_id = any($4))
               ${group}`,
  };
}

export interface DayTotals {
  date: string;
  sent: number;
  /** Of the emails sent that day, how many were opened / clicked (at any time). */
  emailsOpened: number;
  emailsClicked: number;
  totalOpens: number;
  uniqueOpens: number;
  totalClicks: number;
  uniqueClicks: number;
  totalReplies: number;
}

export interface DailyCampaignRow extends DayTotals {
  campaignId: string;
  campaignName: string;
}

const zero = (date: string): DayTotals => ({
  date,
  sent: 0,
  emailsOpened: 0,
  emailsClicked: 0,
  totalOpens: 0,
  uniqueOpens: 0,
  totalClicks: 0,
  uniqueClicks: 0,
  totalReplies: 0,
});

/** Per-day rows split by campaign: the given campaigns, else every campaign with activity in the range. */
export async function dailyRows(q: RangeQuery): Promise<DailyCampaignRow[]> {
  const b = rangeBounds(q.startDate, q.endDate, q.tz);
  const ids = q.campaignId?.length ? q.campaignId : null;
  const params = [b.start, b.end, b.tz, ids];
  const sql = aggregates(true);
  type R = { day: string; campaign_id: string; n?: number; opened?: number; clicked?: number; total?: number; uniq?: number };
  const [sent, opens, clicks, replies, names] = await Promise.all([
    many<R>(sql.sent, params),
    many<R>(sql.opens, params),
    many<R>(sql.clicks, params),
    many<R>(sql.replies, params),
    many<{ id: string; name: string }>(`select id, name from mailcrm_campaign where ($1::uuid[] is null or id = any($1))`, [ids]),
  ]);
  const nameOf = new Map(names.map((c) => [c.id, c.name]));
  const rows = new Map<string, DailyCampaignRow>();
  const at = (day: string, cid: string) => {
    const k = `${day}|${cid}`;
    let r = rows.get(k);
    if (!r) {
      r = { ...zero(day), campaignId: cid, campaignName: nameOf.get(cid) ?? '' };
      rows.set(k, r);
    }
    return r;
  };
  for (const r of sent) Object.assign(at(r.day, r.campaign_id), { sent: r.n!, emailsOpened: r.opened!, emailsClicked: r.clicked! });
  for (const r of opens) Object.assign(at(r.day, r.campaign_id), { totalOpens: r.total!, uniqueOpens: r.uniq! });
  for (const r of clicks) Object.assign(at(r.day, r.campaign_id), { totalClicks: r.total!, uniqueClicks: r.uniq! });
  for (const r of replies) at(r.day, r.campaign_id).totalReplies = r.n!;
  return [...rows.values()].sort((a, c) => a.date.localeCompare(c.date) || a.campaignId.localeCompare(c.campaignId));
}

/** One row per day with activity, totalled in SQL without the campaign split (the chart and the KPIs). */
export async function dailySummary(q: RangeQuery): Promise<DayTotals[]> {
  const b = rangeBounds(q.startDate, q.endDate, q.tz);
  const params = [b.start, b.end, b.tz, q.campaignId?.length ? q.campaignId : null];
  const sql = aggregates(false);
  type R = { day: string; n?: number; opened?: number; clicked?: number; total?: number; uniq?: number };
  const [sent, opens, clicks, replies] = await Promise.all([
    many<R>(sql.sent, params),
    many<R>(sql.opens, params),
    many<R>(sql.clicks, params),
    many<R>(sql.replies, params),
  ]);
  const days = new Map<string, DayTotals>();
  const at = (day: string) => {
    let r = days.get(day);
    if (!r) {
      r = zero(day);
      days.set(day, r);
    }
    return r;
  };
  for (const r of sent) Object.assign(at(r.day), { sent: r.n!, emailsOpened: r.opened!, emailsClicked: r.clicked! });
  for (const r of opens) Object.assign(at(r.day), { totalOpens: r.total!, uniqueOpens: r.uniq! });
  for (const r of clicks) Object.assign(at(r.day), { totalClicks: r.total!, uniqueClicks: r.uniq! });
  for (const r of replies) at(r.day).totalReplies = r.n!;
  return [...days.values()].sort((a, c) => a.date.localeCompare(c.date));
}

/** Distinct leads emailed in the range: distinct over the whole range, so days can't be summed. */
export async function distinctLeads(q: RangeQuery): Promise<{ leads: number }> {
  const b = rangeBounds(q.startDate, q.endDate, q.tz);
  const row = await one<{ n: number }>(
    `select count(distinct lead_id)::int as n from mailcrm_email_log
      where sent_at >= $1 and sent_at < $2 and ($3::uuid[] is null or campaign_id = any($3))`,
    [b.start, b.end, q.campaignId?.length ? q.campaignId : null],
  );
  return { leads: row?.n ?? 0 };
}

export interface LeaderboardRow {
  campaignId: string;
  campaignName: string;
  leads: number;
  sent: number;
  /** Of the emails sent in the range, how many were opened / clicked. */
  emailsOpened: number;
  emailsClicked: number;
  totalOpens: number;
  uniqueOpens: number;
  totalClicks: number;
  uniqueClicks: number;
  replies: number;
  allTimeSent: number;
  pending: number;
}

const LEADERBOARD_ORDER: Record<string, string> = {
  sent: 'coalesce(s.sent, 0) desc, c.id',
  replies: 'coalesce(r.replies, 0) desc, c.id',
  clicks: 'coalesce(k.total_clicks, 0) desc, c.id',
  name: 'lower(c.name), c.id',
};

/**
 * The campaign table: campaigns that sent at least one email in the range, a page at a time, so its
 * size follows activity rather than the number of campaigns. All-time sent and pending sends give the
 * progress bar.
 */
export async function campaignLeaderboard(
  q: RangeQuery & { page: number; pageSize: number; search?: string; sort: string },
): Promise<{ items: LeaderboardRow[]; total: number; page: number; pageSize: number }> {
  const b = rangeBounds(q.startDate, q.endDate, q.tz);
  const ids = q.campaignId?.length ? q.campaignId : null;
  const search = q.search?.trim() ? likePattern(q.search.trim()) : null;
  const ctes = `
    with s as (
      select campaign_id as cid, count(*)::int as sent, count(distinct lead_id)::int as leads,
             count(*) filter (where opened)::int as emails_opened, count(*) filter (where clicked)::int as emails_clicked
        from mailcrm_email_log where sent_at >= $1 and sent_at < $2 group by 1
    ), o as (
      select e.campaign_id as cid, count(*)::int as total_opens, count(distinct x.ip_address)::int as unique_opens
        from mailcrm_email_open x join mailcrm_email_log e on e.id = x.email_log_id
       where x.opened_at >= $1 and x.opened_at < $2 group by 1
    ), k as (
      select e.campaign_id as cid, count(*)::int as total_clicks, count(distinct x.ip_address)::int as unique_clicks
        from mailcrm_email_click x join mailcrm_email_log e on e.id = x.email_log_id
       where x.clicked_at >= $1 and x.clicked_at < $2 group by 1
    ), r as (
      select rr.campaign_id as cid, count(*)::int as replies
        from mailcrm_lead_reply rr
        join mailcrm_campaign_lead cl on cl.lead_id = rr.lead_id and cl.campaign_id = rr.campaign_id
       where rr.replied_at >= $1 and rr.replied_at < $2 and ${REPLY_COUNTS} group by 1
    )`;
  const where = `where ($3::uuid[] is null or c.id = any($3)) and ($4::text is null or c.name ilike $4 escape '\\')`;
  const params = [b.start, b.end, ids, search];
  const total =
    (await one<{ n: number }>(`${ctes} select count(*)::int as n from mailcrm_campaign c join s on s.cid = c.id ${where}`, params))?.n ?? 0;
  const rows = await many<{
    id: string;
    name: string;
    sent: number;
    leads: number;
    emails_opened: number;
    emails_clicked: number;
    total_opens: number | null;
    unique_opens: number | null;
    total_clicks: number | null;
    unique_clicks: number | null;
    replies: number | null;
  }>(
    `${ctes}
     select c.id, c.name, s.sent, s.leads, s.emails_opened, s.emails_clicked, o.total_opens, o.unique_opens, k.total_clicks, k.unique_clicks, r.replies
       from mailcrm_campaign c
       join s on s.cid = c.id
       left join o on o.cid = c.id
       left join k on k.cid = c.id
       left join r on r.cid = c.id
      ${where}
      order by ${LEADERBOARD_ORDER[q.sort] ?? LEADERBOARD_ORDER.sent}
      limit $5 offset $6`,
    [...params, q.pageSize, (q.page - 1) * q.pageSize],
  );
  const pageIds = rows.map((r) => r.id);
  const allSent = new Map<string, number>();
  const pending = new Map<string, number>();
  if (pageIds.length) {
    const [a, p] = await Promise.all([
      many<{ cid: string; n: number }>(
        `select campaign_id as cid, count(*)::int as n from mailcrm_email_log where campaign_id = any($1) group by 1`,
        [pageIds],
      ),
      many<{ cid: string; n: number }>(
        `select campaign_id as cid, count(*)::int as n from mailcrm_queue_slot where campaign_id = any($1) group by 1`,
        [pageIds],
      ),
    ]);
    for (const r of a) allSent.set(r.cid, r.n);
    for (const r of p) pending.set(r.cid, r.n);
  }
  return {
    items: rows.map((r) => ({
      campaignId: r.id,
      campaignName: r.name,
      leads: r.leads,
      sent: r.sent,
      emailsOpened: r.emails_opened,
      emailsClicked: r.emails_clicked,
      totalOpens: r.total_opens ?? 0,
      uniqueOpens: r.unique_opens ?? 0,
      totalClicks: r.total_clicks ?? 0,
      uniqueClicks: r.unique_clicks ?? 0,
      replies: r.replies ?? 0,
      allTimeSent: allSent.get(r.id) ?? 0,
      pending: pending.get(r.id) ?? 0,
    })),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

// ---- One campaign ----

async function assertCampaign(id: string): Promise<void> {
  if (!(await one('select 1 from mailcrm_campaign where id = $1', [id]))) throw Errors.notFound('Campaign not found');
}

export interface VariantStats {
  /** null = the step's own content ("Default"). */
  variantId: string | null;
  label: string;
  /** 1-based order among the step's variants; 0 for the default. */
  index: number;
  enabled: boolean;
  sent: number;
  opens: number;
  clicks: number;
  replies: number;
  opportunities: number;
}

export interface StepStats {
  stepId: string;
  position: number;
  subject: string;
  sequenceType: string;
  totalSent: number;
  totalOpens: number;
  totalClicks: number;
  totalReplies: number;
  totalOpportunities: number;
  variants: VariantStats[];
}

/**
 * Per step, and per variant within it (Quickly's step analytics). An email belongs to the step it was
 * sent for; one whose step was deleted counts under the step now at its position, as in Quickly, and
 * one whose variant was deleted under the default. A reply counts for every email of a lead who
 * replied in this campaign; an opportunity for every email of a lead marked interested.
 */
export async function stepAnalytics(campaignId: string): Promise<StepStats[]> {
  await assertCampaign(campaignId);
  const [steps, variants, groups] = await Promise.all([
    many<{ id: string; position: number; subject: string | null; fallback_subject: string | null; sequence_type: string }>(
      `select id, position, subject, fallback_subject, sequence_type from mailcrm_step where campaign_id = $1 order by position`,
      [campaignId],
    ),
    many<{ id: string; step_id: string; label: string; enabled: boolean }>(
      `select v.id, v.step_id, v.label, v.enabled from mailcrm_step_variant v
         join mailcrm_step s on s.id = v.step_id where s.campaign_id = $1 order by v.created_at, v.id`,
      [campaignId],
    ),
    many<{
      step_id: string | null;
      step_position: number;
      variant_id: string | null;
      sent: number;
      opens: number;
      clicks: number;
      replies: number;
      opportunities: number;
    }>(
      `select e.step_id, e.step_position, e.variant_id,
              count(*)::int as sent,
              count(*) filter (where e.opened)::int as opens,
              count(*) filter (where e.clicked)::int as clicks,
              count(*) filter (where exists (select 1 from mailcrm_lead_reply r
                                              where r.campaign_id = e.campaign_id and r.lead_id = e.lead_id))::int as replies,
              count(*) filter (where cl.interest_status = 'interested')::int as opportunities
         from mailcrm_email_log e
         left join mailcrm_campaign_lead cl on cl.campaign_id = e.campaign_id and cl.lead_id = e.lead_id
        where e.campaign_id = $1
        group by 1, 2, 3`,
      [campaignId],
    ),
  ]);
  const out = steps.map((s): StepStats => {
    const own = variants.filter((v) => v.step_id === s.id);
    return {
      stepId: s.id,
      position: s.position,
      subject: s.subject || (s.sequence_type === 'personalized' ? s.fallback_subject || '' : ''),
      sequenceType: s.sequence_type,
      totalSent: 0,
      totalOpens: 0,
      totalClicks: 0,
      totalReplies: 0,
      totalOpportunities: 0,
      variants: [
        { variantId: null, label: '', index: 0, enabled: true, sent: 0, opens: 0, clicks: 0, replies: 0, opportunities: 0 },
        ...own.map((v, i) => ({
          variantId: v.id,
          label: v.label,
          index: i + 1,
          enabled: v.enabled,
          sent: 0,
          opens: 0,
          clicks: 0,
          replies: 0,
          opportunities: 0,
        })),
      ],
    };
  });
  const byId = new Map(out.map((s) => [s.stepId, s]));
  const byPosition = new Map(out.map((s) => [s.position, s]));
  for (const g of groups) {
    const step = (g.step_id && byId.get(g.step_id)) || byPosition.get(g.step_position);
    if (!step) continue;
    const bucket = step.variants.find((v) => v.variantId === g.variant_id) ?? step.variants[0]!;
    bucket.sent += g.sent;
    bucket.opens += g.opens;
    bucket.clicks += g.clicks;
    bucket.replies += g.replies;
    bucket.opportunities += g.opportunities;
  }
  for (const s of out) {
    for (const v of s.variants) {
      s.totalSent += v.sent;
      s.totalOpens += v.opens;
      s.totalClicks += v.clicks;
      s.totalReplies += v.replies;
      s.totalOpportunities += v.opportunities;
    }
  }
  return out;
}

export interface SentRow {
  logId: string;
  sentAt: string;
  stepPosition: number;
  subject: string;
  leadId: string;
  leadEmail: string;
  leadName: string;
  leadStatus: string | null;
  interest: string | null;
  opened: boolean;
  clicked: boolean;
  replied: boolean;
  variantId: string | null;
  variantLabel: string | null;
  mailboxEmail: string | null;
}

/** The Sent emails filters (Quickly's _sent_filter_clause). */
export function sentFilterSql(filter: SentFilter): string | null {
  switch (filter) {
    case 'opened':
      return 'e.opened';
    case 'not_opened':
      return 'not e.opened';
    case 'clicked':
      return 'e.clicked';
    case 'replied':
      return 'exists (select 1 from mailcrm_lead_reply r where r.campaign_id = e.campaign_id and r.lead_id = e.lead_id)';
    case 'interested':
      return `cl.interest_status = 'interested'`;
    case 'bounced':
      return `cl.enrollment_status = 'bounced'`;
    case 'unsubscribed':
      return `cl.enrollment_status = 'unsubscribed'`;
    default:
      return null;
  }
}

/**
 * The campaign's sent emails, newest first. With `page`, one page and the total; without, every
 * email (Quickly's plain list, kept for API clients; the panel always pages).
 */
export async function campaignSent(
  campaignId: string,
  q: { page?: number; pageSize?: number; leadEmail?: string; filter?: SentFilter } = {},
): Promise<{ items: SentRow[]; total: number }> {
  await assertCampaign(campaignId);
  const conds = ['e.campaign_id = $1'];
  const params: unknown[] = [campaignId];
  const email = q.leadEmail?.trim().toLowerCase();
  if (email) {
    params.push(email);
    conds.push(`l.email = $${params.length}`);
  }
  const f = sentFilterSql(q.filter ?? 'all');
  if (f) conds.push(f);
  const from = `from mailcrm_email_log e
                join mailcrm_lead l on l.id = e.lead_id
                left join mailcrm_campaign_lead cl on cl.campaign_id = e.campaign_id and cl.lead_id = e.lead_id`;
  const where = `where ${conds.join(' and ')}`;
  const total = (await one<{ n: number }>(`select count(*)::int as n ${from} ${where}`, params))?.n ?? 0;
  let paging = '';
  if (q.page !== undefined) {
    const size = q.pageSize ?? 100;
    params.push(size, (q.page - 1) * size);
    paging = `limit $${params.length - 1} offset $${params.length}`;
  }
  const rows = await many<{
    id: string;
    sent_at: Date;
    step_position: number;
    subject: string;
    lead_id: string;
    email: string;
    name: string | null;
    enrollment_status: string | null;
    interest_status: string | null;
    opened: boolean;
    clicked: boolean;
    replied: boolean;
    variant_id: string | null;
    variant_label: string | null;
    mailbox_email: string | null;
  }>(
    `select e.id, e.sent_at, e.step_position, e.subject, e.lead_id, l.email, l.name,
            cl.enrollment_status, cl.interest_status, e.opened, e.clicked,
            exists (select 1 from mailcrm_lead_reply r where r.campaign_id = e.campaign_id and r.lead_id = e.lead_id) as replied,
            e.variant_id, v.label as variant_label, m.email as mailbox_email
       ${from}
       left join mailcrm_step_variant v on v.id = e.variant_id
       left join mailcrm_mailbox m on m.id = e.mailbox_id
      ${where}
      order by e.sent_at desc, e.id desc
      ${paging}`,
    params,
  );
  return {
    items: rows.map((r) => ({
      logId: r.id,
      sentAt: new Date(r.sent_at).toISOString(),
      stepPosition: r.step_position,
      subject: r.subject,
      leadId: r.lead_id,
      leadEmail: r.email,
      leadName: r.name ?? '',
      leadStatus: r.enrollment_status,
      interest: r.interest_status,
      opened: r.opened,
      clicked: r.clicked,
      replied: r.replied,
      variantId: r.variant_id,
      variantLabel: r.variant_label,
      mailboxEmail: r.mailbox_email,
    })),
    total,
  };
}
