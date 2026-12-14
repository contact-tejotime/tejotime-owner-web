import { env } from '../../config/env';
import { exec, many, one } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { ELIGIBLE_SQL, RELEASED_SQL } from './campaign-lead-status';
import { likePattern } from './campaigns.service';
import { activeJobsOfKind } from './jobs';
import { queueMode, schedulingStrategy } from './queue/planner';
import { RenderContext, leadData, looksLikeHtml, normalizeEmailHtml, renderTemplate } from './render';
import { senderStatus } from './send-worker';
import { getSetting, SETTING } from './settings.service';
import { mailcrmNow, timeOffsetDays } from './time';

/**
 * The Schedule page and each campaign's Queue tab (docs/mailcrm.md §Schedule): Quickly's
 * routers/schedule.py and the campaign queue endpoints. Sent emails show exactly what went out (the
 * stored subject and body); planned ones show what WOULD go out now — the slot's variant, else the
 * lead's own copy or the fallback for a personalized step, rendered for that lead.
 */

const DAY_MS = 86_400_000;

interface CampaignCols {
  campaign_id: string;
  campaign_name: string;
  sending_days: number[];
  sending_hours_start: string;
  sending_hours_end: string;
  stop_on_reply: boolean;
  timezone: string | null;
}

const campaignFields = (r: CampaignCols, waitMinutes: number | null) => ({
  campaignId: r.campaign_id,
  campaignName: r.campaign_name,
  campaignSendingDays: r.sending_days ?? [],
  campaignHoursStart: r.sending_hours_start || '09:00',
  campaignHoursEnd: r.sending_hours_end || '17:00',
  campaignWaitMinutes: waitMinutes || 5,
  campaignStopOnReply: r.stop_on_reply,
  campaignTimezone: r.timezone || 'UTC',
});

// ---- Sent ----

interface SentRow extends CampaignCols {
  id: string;
  sent_at: Date;
  subject: string;
  message_id: string;
  step_position: number;
  body: string;
  is_html: boolean;
  variant_id: string | null;
  opened: boolean;
  clicked: boolean;
  format_override: string | null;
  step_id: string | null;
  wait_days: number | null;
  has_variants: boolean;
  lead_id: string;
  lead_email: string;
  lead_name: string;
  enrollment_status: string | null;
  mailbox_id: string | null;
  mailbox_email: string | null;
  mailbox_display_name: string | null;
  wait_minutes: number | null;
}

const SENT_SELECT = `
  select e.id, e.sent_at, e.subject, e.message_id, e.step_position, e.body, e.is_html, e.variant_id, e.opened, e.clicked, e.format_override,
         s.id as step_id, s.wait_days,
         exists (select 1 from mailcrm_step_variant v where v.step_id = s.id and v.enabled) as has_variants,
         l.id as lead_id, l.email as lead_email, l.name as lead_name, cl.enrollment_status,
         c.id as campaign_id, c.name as campaign_name, c.sending_days, c.sending_hours_start, c.sending_hours_end, c.stop_on_reply, c.timezone,
         m.id as mailbox_id, m.email as mailbox_email, m.display_name as mailbox_display_name, m.wait_minutes
    from mailcrm_email_log e
    join mailcrm_lead l on l.id = e.lead_id
    join mailcrm_campaign c on c.id = e.campaign_id
    left join mailcrm_campaign_lead cl on cl.lead_id = e.lead_id and cl.campaign_id = e.campaign_id
    left join mailcrm_step s on s.campaign_id = e.campaign_id and s.position = e.step_position
    left join mailcrm_mailbox m on m.id = e.mailbox_id`;

interface Event {
  ip: string | null;
  at: string;
}

async function eventsFor(logIds: string[]): Promise<Map<string, { opens: Event[]; clicks: Event[] }>> {
  const out = new Map<string, { opens: Event[]; clicks: Event[] }>(logIds.map((id) => [id, { opens: [], clicks: [] }]));
  if (!logIds.length) return out;
  const opens = await many<{ email_log_id: string; ip_address: string | null; at: Date }>(
    'select email_log_id, ip_address, opened_at as at from mailcrm_email_open where email_log_id = any($1::uuid[]) order by opened_at',
    [logIds],
  );
  const clicks = await many<{ email_log_id: string; ip_address: string | null; at: Date }>(
    'select email_log_id, ip_address, clicked_at as at from mailcrm_email_click where email_log_id = any($1::uuid[]) order by clicked_at',
    [logIds],
  );
  for (const o of opens) out.get(o.email_log_id)!.opens.push({ ip: o.ip_address, at: o.at.toISOString() });
  for (const c of clicks) out.get(c.email_log_id)!.clicks.push({ ip: c.ip_address, at: c.at.toISOString() });
  return out;
}

function sentDto(r: SentRow, includeBody: boolean, events?: { opens: Event[]; clicks: Event[] }) {
  return {
    type: 'sent' as const,
    logId: r.id,
    sentAt: r.sent_at.toISOString(),
    sentDate: r.sent_at.toISOString().slice(0, 10),
    subject: r.subject || '',
    messageId: r.message_id || '',
    stepPosition: r.step_position,
    stepId: r.step_id,
    body: includeBody ? (r.is_html && r.body ? normalizeEmailHtml(r.body) : r.body) : '',
    isHtml: r.is_html,
    formatOverride: r.format_override,
    waitDays: r.wait_days ?? 0,
    variantId: r.variant_id,
    hasVariants: r.has_variants,
    leadId: r.lead_id,
    leadEmail: r.lead_email,
    leadName: r.lead_name || '',
    leadStatus: r.enrollment_status || 'active',
    ...campaignFields(r, r.wait_minutes),
    mailboxId: r.mailbox_id,
    mailboxEmail: r.mailbox_email ?? '',
    mailboxDisplayName: r.mailbox_display_name ?? '',
    opens: events?.opens ?? [],
    clicks: events?.clicks ?? [],
    opened: events ? events.opens.length > 0 : r.opened,
    clicked: events ? events.clicks.length > 0 : r.clicked,
  };
}
export type SentItem = ReturnType<typeof sentDto>;

export interface SentQuery {
  daysBack: number;
  limit: number;
  offset: number;
  includeBody: boolean;
  includeEvents: boolean;
  campaignId?: string;
  q?: string;
}

export async function listSent(f: SentQuery): Promise<SentItem[]> {
  const params: unknown[] = [];
  // In-flight sends (no Message-ID yet) are not "sent" until the relay accepted them.
  const where = [`e.message_id <> ''`];
  if (f.daysBack > 0) where.push(`e.sent_at >= $${params.push(new Date((await mailcrmNow()).getTime() - f.daysBack * DAY_MS))}`);
  if (f.campaignId) where.push(`e.campaign_id = $${params.push(f.campaignId)}`);
  if (f.q) {
    const p = `$${params.push(likePattern(f.q))}`;
    where.push(`(l.email ilike ${p} or l.name ilike ${p} or e.subject ilike ${p} or c.name ilike ${p} or m.email ilike ${p})`);
  }
  const rows = await many<SentRow>(
    `${SENT_SELECT} where ${where.join(' and ')} order by e.sent_at desc, e.id desc limit $${params.push(f.limit)} offset $${params.push(f.offset)}`,
    params,
  );
  const events = f.includeEvents ? await eventsFor(rows.map((r) => r.id)) : null;
  return rows.map((r) => sentDto(r, f.includeBody, events?.get(r.id)));
}

export async function sentDetail(logId: string): Promise<SentItem> {
  const r = await one<SentRow>(`${SENT_SELECT} where e.id = $1`, [logId]);
  if (!r) throw Errors.notFound('Sent email not found');
  return sentDto(r, true, (await eventsFor([r.id])).get(r.id));
}

// ---- Scheduled ----

interface ScheduledRow extends CampaignCols {
  id: string;
  scheduled_at: Date;
  scheduled_date: string;
  position_in_day: number;
  step_position: number;
  variant_id: string | null;
  campaign_lead_id: string;
  enrollment_status: string;
  lead_id: string;
  lead_email: string;
  lead_name: string;
  custom_data: Record<string, unknown>;
  mailbox_id: string;
  mailbox_email: string;
  mailbox_display_name: string;
  mailbox_signature: string;
  max_per_day: number;
  wait_minutes: number;
  step_id: string | null;
  step_subject: string | null;
  step_body: string | null;
  step_is_html: boolean | null;
  sequence_type: string | null;
  fallback_subject: string | null;
  fallback_body: string | null;
  wait_days: number | null;
}

const SCHEDULED_SELECT = `
  select q.id, q.scheduled_at, to_char(q.scheduled_date, 'YYYY-MM-DD') as scheduled_date, q.position_in_day, q.step_position, q.variant_id,
         cl.id as campaign_lead_id, cl.enrollment_status,
         l.id as lead_id, l.email as lead_email, l.name as lead_name, l.custom_data,
         c.id as campaign_id, c.name as campaign_name, c.sending_days, c.sending_hours_start, c.sending_hours_end, c.stop_on_reply, c.timezone,
         m.id as mailbox_id, m.email as mailbox_email, m.display_name as mailbox_display_name, m.signature as mailbox_signature,
         m.max_per_day, m.wait_minutes,
         s.id as step_id, s.subject as step_subject, s.body as step_body, s.is_html as step_is_html, s.sequence_type,
         s.fallback_subject, s.fallback_body, s.wait_days
    from mailcrm_queue_slot q
    join mailcrm_campaign_lead cl on cl.id = q.campaign_lead_id
    join mailcrm_lead l on l.id = cl.lead_id
    join mailcrm_campaign c on c.id = q.campaign_id
    join mailcrm_mailbox m on m.id = q.mailbox_id
    left join mailcrm_step s on s.campaign_id = q.campaign_id and s.position = q.step_position`;

interface VariantCopy {
  id: string;
  step_id: string;
  subject: string | null;
  body: string;
  is_html: boolean | null;
}

/** Variants and personalized copies for these rows, fetched once for the whole page. */
async function copiesFor(rows: ScheduledRow[]) {
  const stepIds = [...new Set(rows.map((r) => r.step_id).filter((x): x is string => !!x))];
  const variants = stepIds.length
    ? await many<VariantCopy>('select id, step_id, subject, body, is_html from mailcrm_step_variant where step_id = any($1::uuid[]) and enabled', [stepIds])
    : [];
  const own = rows.some((r) => r.sequence_type === 'personalized')
    ? await many<{ campaign_lead_id: string; step_id: string; subject: string | null; body: string | null; is_html: boolean | null }>(
        `select campaign_lead_id, step_id, subject, body, is_html from mailcrm_custom_email
          where campaign_lead_id = any($1::uuid[]) and step_id = any($2::uuid[])`,
        [rows.map((r) => r.campaign_lead_id), stepIds],
      )
    : [];
  return {
    variantsOf: (stepId: string | null) => variants.filter((v) => v.step_id === stepId),
    ownOf: (clId: string, stepId: string | null) => own.find((o) => o.campaign_lead_id === clId && o.step_id === stepId),
  };
}

/** Quickly's _resolve_content: variant → the lead's copy or the fallback → "(reply in thread)" → render. */
function resolvePlanned(r: ScheduledRow, copies: Awaited<ReturnType<typeof copiesFor>>) {
  if (!r.step_id) return { subject: '(reply in thread)', body: '', isHtml: false, variantId: null as string | null, hasVariants: false };
  let subject = r.step_subject;
  let body = r.step_body ?? '';
  let isHtml = r.step_is_html;
  let variantId: string | null = null;
  let hasVariants = false;
  if (r.sequence_type !== 'personalized') {
    const enabled = copies.variantsOf(r.step_id);
    hasVariants = enabled.length > 0;
    const chosen = r.variant_id ? enabled.find((v) => v.id === r.variant_id) : undefined;
    if (chosen) {
      variantId = chosen.id;
      if (chosen.subject !== null) subject = chosen.subject;
      if (chosen.body) body = chosen.body;
      if (chosen.is_html !== null) isHtml = chosen.is_html;
    }
  } else {
    const own = copies.ownOf(r.campaign_lead_id, r.step_id);
    subject = own?.subject ?? (r.fallback_subject || subject);
    body = own?.body ?? (r.fallback_body || body);
    if (own && own.is_html !== null) isHtml = own.is_html;
  }
  const html = isHtml ?? looksLikeHtml(body);
  const vars = leadData({ name: r.lead_name, email: r.lead_email, customData: r.custom_data });
  if (r.mailbox_signature && !Object.prototype.hasOwnProperty.call(vars, 'signature')) vars.signature = r.mailbox_signature;
  const ctx = new RenderContext();
  const shownSubject = renderTemplate((subject ?? '').trim() || '(reply in thread)', vars, ctx);
  let rendered = body ? renderTemplate(body, vars, ctx) : '';
  if (html && rendered) rendered = normalizeEmailHtml(rendered);
  return { subject: shownSubject, body: rendered, isHtml: html, variantId, hasVariants };
}

function scheduledDto(r: ScheduledRow, includeBody: boolean, copies: Awaited<ReturnType<typeof copiesFor>>) {
  const c = resolvePlanned(r, copies);
  return {
    type: 'scheduled' as const,
    slotId: r.id,
    scheduledAt: r.scheduled_at.toISOString(),
    scheduledDate: r.scheduled_date,
    positionInDay: r.position_in_day,
    stepPosition: r.step_position,
    subject: c.subject,
    stepId: r.step_id,
    body: includeBody ? c.body : '',
    isHtml: c.isHtml,
    waitDays: r.wait_days ?? 0,
    variantId: c.variantId,
    hasVariants: c.hasVariants,
    mailboxId: r.mailbox_id,
    mailboxEmail: r.mailbox_email,
    mailboxDisplayName: r.mailbox_display_name || '',
    mailboxMaxPerDay: r.max_per_day,
    leadId: r.lead_id,
    leadEmail: r.lead_email,
    leadName: r.lead_name || '',
    leadStatus: r.enrollment_status || 'active',
    ...campaignFields(r, r.wait_minutes),
  };
}
export type ScheduledItem = ReturnType<typeof scheduledDto>;

export interface ScheduledQuery {
  daysAhead: number;
  limit: number;
  offset: number;
  includeBody: boolean;
  campaignId?: string;
  q?: string;
}

/** Upcoming sends of leads that can still be sent to (Quickly showed only active or contacted, unpaused). */
export async function listScheduled(f: ScheduledQuery): Promise<ScheduledItem[]> {
  const now = await mailcrmNow();
  const params: unknown[] = [now];
  const where = [`cl.sending_paused = false`, `cl.enrollment_status in ('active', 'contacted')`, `q.scheduled_at >= $1`];
  if (f.daysAhead > 0) where.push(`q.scheduled_at <= $${params.push(new Date(now.getTime() + f.daysAhead * DAY_MS))}`);
  if (f.campaignId) where.push(`q.campaign_id = $${params.push(f.campaignId)}`);
  if (f.q) {
    const p = `$${params.push(likePattern(f.q))}`;
    where.push(`(l.email ilike ${p} or l.name ilike ${p} or c.name ilike ${p} or m.email ilike ${p})`);
  }
  const rows = await many<ScheduledRow>(
    `${SCHEDULED_SELECT} where ${where.join(' and ')}
      order by q.scheduled_at, q.position_in_day, q.id limit $${params.push(f.limit)} offset $${params.push(f.offset)}`,
    params,
  );
  const copies = await copiesFor(rows);
  return rows.map((r) => scheduledDto(r, f.includeBody, copies));
}

export async function scheduledDetail(slotId: string): Promise<ScheduledItem> {
  const r = await one<ScheduledRow>(`${SCHEDULED_SELECT} where q.id = $1`, [slotId]);
  if (!r) throw Errors.notFound('Scheduled slot not found');
  return scheduledDto(r, true, await copiesFor([r]));
}

// ---- Header, status bar, dev tools ----

export async function scheduleStats() {
  const r = await one<{ sent: string; scheduled: string; campaigns: string }>(
    `select (select count(*) from mailcrm_email_log where message_id <> '') as sent,
            (select count(*) from mailcrm_queue_slot) as scheduled,
            (select count(*) from mailcrm_campaign) as campaigns`,
  );
  return {
    totalSent: Number(r?.sent ?? 0),
    totalScheduled: Number(r?.scheduled ?? 0),
    totalCampaigns: Number(r?.campaigns ?? 0),
    globalRecalcFinishedAt: await getSetting<string | null>(SETTING.globalRecalcFinishedAt, null),
  };
}

/** The Schedule status bar (Quickly's /api/status). `nextSendAt` is real here; Quickly's was always null. */
export async function scheduleStatus() {
  const now = await mailcrmNow();
  const next = await one<{ at: Date | null }>(
    `select min(q.scheduled_at) as at
       from mailcrm_queue_slot q
       join mailcrm_campaign_lead cl on cl.id = q.campaign_lead_id
       join mailcrm_lead l on l.id = cl.lead_id
       join mailcrm_campaign c on c.id = q.campaign_id
       join mailcrm_mailbox m on m.id = q.mailbox_id
      where not c.paused and not m.paused and not m.detached and ${ELIGIBLE_SQL} and ${RELEASED_SQL}`,
  );
  return {
    testMode: (await getSetting<boolean>(SETTING.testMode, false)) === true,
    mode: env.MAILCRM_MODE,
    serverTime: now.toISOString(),
    timeOffsetDays: await timeOffsetDays(),
    nextSendAt: next?.at ? next.at.toISOString() : null,
    sender: senderStatus(),
    strategy: await schedulingStrategy(),
    queueMode: await queueMode(),
    globalRecalcFinishedAt: await getSetting<string | null>(SETTING.globalRecalcFinishedAt, null),
    rebuildPending: (await activeJobsOfKind('recalculate')) > 0,
  };
}

/** Dev tools: record an open or click by hand (Quickly's POST /sent/{id}/open|click). */
export async function simulateEvent(logId: string, kind: 'open' | 'click', ip: string | null): Promise<{ ok: true }> {
  const log = await one<{ id: string }>('select id from mailcrm_email_log where id = $1', [logId]);
  if (!log) throw Errors.notFound('Sent email not found');
  // Stamped with MailCRM's clock, like a real open or click (tracking-events.ts).
  const at = await mailcrmNow();
  if (kind === 'open') {
    await exec('insert into mailcrm_email_open (email_log_id, ip_address, opened_at) values ($1, $2, $3)', [logId, ip, at]);
    await exec('update mailcrm_email_log set opened = true where id = $1', [logId]);
  } else {
    await exec(
      `insert into mailcrm_email_click (email_log_id, original_url, ip_address, clicked_at) values ($1, 'https://example.com/test-link', $2, $3)`,
      [logId, ip, at],
    );
    await exec('update mailcrm_email_log set clicked = true where id = $1', [logId]);
  }
  return { ok: true };
}

// ---- A campaign's Queue tab ----

export interface QueueRow {
  slotId: string;
  scheduledAt: string;
  scheduledDate: string;
  positionInDay: number;
  stepPosition: number;
  mailboxId: string;
  mailboxEmail: string;
  leadEmail: string;
  leadName: string;
  campaignTimezone: string;
}

export async function campaignQueue(
  campaignId: string,
  f: { page?: number; pageSize?: number; leadEmail?: string },
): Promise<QueueRow[] | { items: QueueRow[]; total: number; page: number; pageSize: number; hasMore: boolean }> {
  const c = await one<{ timezone: string | null }>('select timezone from mailcrm_campaign where id = $1', [campaignId]);
  if (!c) throw Errors.notFound('Campaign not found');
  const params: unknown[] = [campaignId];
  const where = ['q.campaign_id = $1'];
  if (f.leadEmail) where.push(`lower(l.email) = lower($${params.push(f.leadEmail)})`);
  const from = `from mailcrm_queue_slot q
      join mailcrm_campaign_lead cl on cl.id = q.campaign_lead_id
      join mailcrm_lead l on l.id = cl.lead_id
      join mailcrm_mailbox m on m.id = q.mailbox_id
     where ${where.join(' and ')}`;
  const select = `select q.id, q.scheduled_at, to_char(q.scheduled_date, 'YYYY-MM-DD') as scheduled_date, q.position_in_day, q.step_position,
                         m.id as mailbox_id, m.email as mailbox_email, l.email as lead_email, l.name as lead_name ${from}
                   order by q.scheduled_at, q.position_in_day, q.id`;
  const map = (r: any): QueueRow => ({
    slotId: r.id,
    scheduledAt: r.scheduled_at.toISOString(),
    scheduledDate: r.scheduled_date,
    positionInDay: r.position_in_day,
    stepPosition: r.step_position,
    mailboxId: r.mailbox_id,
    mailboxEmail: r.mailbox_email,
    leadEmail: r.lead_email,
    leadName: r.lead_name,
    campaignTimezone: c.timezone || 'UTC',
  });
  // A plain list unless paging was asked for (the response-shape rule).
  if (f.page === undefined && f.pageSize === undefined) return (await many(select, params)).map(map);
  const page = Math.max(1, f.page ?? 1);
  const pageSize = Math.min(Math.max(1, f.pageSize ?? 100), 500);
  const total = Number((await one<{ n: string }>(`select count(*) as n ${from}`, params))?.n ?? 0);
  const items = (await many(`${select} limit $${params.length + 1} offset $${params.length + 2}`, [...params, pageSize, (page - 1) * pageSize])).map(map);
  return { items, total, page, pageSize, hasMore: page * pageSize < total };
}

/** Totals, load per day and per mailbox, and leads whose plan skips a step (their first email was never placed). */
export async function campaignQueueSummary(campaignId: string) {
  if (!(await one('select 1 from mailcrm_campaign where id = $1', [campaignId]))) throw Errors.notFound('Campaign not found');
  const perDay = await many<{ day: string; n: string }>(
    `select to_char(scheduled_date, 'YYYY-MM-DD') as day, count(*) as n from mailcrm_queue_slot
      where campaign_id = $1 group by scheduled_date order by scheduled_date`,
    [campaignId],
  );
  const perMailbox = await many<{ id: string; email: string; n: string }>(
    `select m.id, m.email, count(*) as n from mailcrm_queue_slot q join mailcrm_mailbox m on m.id = q.mailbox_id
      where q.campaign_id = $1 group by m.id, m.email order by count(*) desc`,
    [campaignId],
  );
  const extra = await one<{ incomplete: string; total: string }>(
    `select (select count(*) from (
               select q.campaign_lead_id, min(q.step_position) as first_pos, cl.lead_id
                 from mailcrm_queue_slot q join mailcrm_campaign_lead cl on cl.id = q.campaign_lead_id
                where q.campaign_id = $1 group by q.campaign_lead_id, cl.lead_id) f
              left join (select lead_id, max(step_position) as last_pos from mailcrm_email_log where campaign_id = $1 group by lead_id) s
                on s.lead_id = f.lead_id
             where f.first_pos > coalesce(s.last_pos, -1) + 1) as incomplete,
            (select count(*) from mailcrm_campaign_lead where campaign_id = $1) as total`,
    [campaignId],
  );
  return {
    totalSlots: perDay.reduce((a, r) => a + Number(r.n), 0),
    firstScheduledDate: perDay[0]?.day ?? null,
    lastScheduledDate: perDay[perDay.length - 1]?.day ?? null,
    slotsPerDay: perDay.map((r) => ({ date: r.day, count: Number(r.n) })),
    slotsPerMailbox: perMailbox.map((r) => ({ mailboxId: r.id, mailboxEmail: r.email, count: Number(r.n) })),
    incompleteLeads: Number(extra?.incomplete ?? 0),
    totalLeads: Number(extra?.total ?? 0),
  };
}
