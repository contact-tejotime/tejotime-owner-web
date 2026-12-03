import { many, one } from '../../db/pool';
import { marketingSendingReady } from '../../integrations/whatsapp';
import { broadcastStatus, type BatchStatus } from '../../lib/wacrm-broadcast';
import { DEMO_PHONES } from './contacts.service';
import { fromMinor } from './pipelines.service';

/**
 * The WACRM dashboard (docs/wacrm.md "Dashboard"): the CRM's `dashboard_overview` function
 * (supabase/migrations/059), ported section by section onto WACRM's tables and returned in the
 * same DashboardOverview shape, so the CRM's dashboard components render it unchanged.
 *
 * What differs from the CRM, and why:
 *   - Contacts are stores: a contact's name is the store owner's login name (else the store's),
 *     its phone the store's WhatsApp number, its avatar the store's logo.
 *   - Broadcasts are WhatsApp Messaging batches with source 'wacrm', counted from their messages.
 *   - Team = the active platform-owner admins (WACRM's only users).
 *   - Money: the CRM added deal values across currencies. Here a total of rupees and dollars is never
 *     made: each pipeline has one currency (0050), so its stage totals are in that, and the won value
 *     is one figure per currency, the default currency (Settings → Deals & currency) first.
 *   - Automations, flows and AI arrive in later phases; until then their figures are zero.
 *   - "WhatsApp connected" is whether this server can send (env credentials), not a saved config.
 */

export const OVERVIEW_RANGES = [1, 7, 30, 90] as const;
export type OverviewRange = (typeof OVERVIEW_RANGES)[number];

/** The contact columns for a conversation `c`, as in contacts.service contactDto. */
const CONTACT_JOIN = `
  left join business ct on ct.id = c.business_id
  left join app_user cu on cu.business_id = ct.id and cu.is_super_owner`;
// contacts.service storeContactName in SQL: the owner's name without a trailing " Owner" word
// (Postgres spells the word boundary \y), else the store's name. Change the two together.
const CONTACT_NAME = `coalesce(nullif(btrim(regexp_replace(coalesce(cu.name, ''), '\\s*\\yowner\\s*$', '', 'i')), ''), ct.name)`;
const CONTACT_PHONE = `nullif('+' || regexp_replace(coalesce(nullif(ct.whatsapp_phone, ''), ct.phone_full, ''), '\\D', '', 'g'), '+')`;

/** Message counts of a WACRM broadcast, a funnel like the CRM's. */
const BATCH_COUNTS = `
  select b.id, b.name, b.template_name, b.status, b.total, b.created_at, b.scheduled_at,
         count(m.id) filter (where m.status in ('delivered', 'read', 'replied'))::int as delivered,
         count(m.id) filter (where m.status in ('read', 'replied'))::int as read,
         count(m.id) filter (where m.status = 'replied')::int as replied,
         count(m.id) filter (where m.status = 'failed')::int as failed
    from whatsapp_batch b
    left join whatsapp_message m on m.batch_id = b.id`;

/** A time zone Postgres knows, else UTC (the CRM's rule for a bad `p_tz`). */
async function safeTimeZone(tz: string | undefined): Promise<string> {
  if (!tz) return 'UTC';
  const row = await one<{ ok: boolean }>('select exists (select 1 from pg_timezone_names where name = $1) as ok', [tz]);
  return row?.ok ? tz : 'UTC';
}

interface Period {
  now: string;
  start: string;
  prevStart: string;
  prevEnd: string;
}

async function period(days: OverviewRange, tz: string): Promise<Period> {
  const row = await one<{ now: Date; start: Date; prev_start: Date; prev_end: Date }>(
    `with p as (
       select now() as now,
              (date_trunc('day', now() at time zone $2) - make_interval(days => $1 - 1)) at time zone $2 as start)
     select now, start, start - make_interval(days => $1) as prev_start, now - make_interval(days => $1) as prev_end from p`,
    [days, tz],
  );
  return {
    now: row!.now.toISOString(),
    start: row!.start.toISOString(),
    prevStart: row!.prev_start.toISOString(),
    prevEnd: row!.prev_end.toISOString(),
  };
}

/** Needs a reply: waiting stores, the oldest wait, unassigned, windows closing, recent failures. */
async function attention(p: Period, target: number) {
  const row = await one<{ j: unknown }>(
    `with awaiting as (
       select c.id, c.business_id, c.assigned_admin_id, c.last_message_text, c.last_inbound_at,
              coalesce((
                select min(m.created_at) from wacrm_message m
                 where m.conversation_id = c.id and m.sender_type = 'customer'
                   and m.created_at > coalesce(c.last_reply_at, '-infinity'::timestamptz)
              ), c.last_inbound_at) as waiting_since
         from wacrm_conversation c
        where c.status <> 'closed' and c.last_inbound_at is not null
          and (c.last_reply_at is null or c.last_reply_at < c.last_inbound_at)
     ),
     failed as (
       select m.id, m.conversation_id, m.content_text, m.error_code, m.error_title, m.created_at,
              ${CONTACT_NAME} as contact_name, ${CONTACT_PHONE} as contact_phone
         from wacrm_message m
         join wacrm_conversation c on c.id = m.conversation_id
         ${CONTACT_JOIN}
        where m.sender_type <> 'customer' and m.status = 'failed' and m.created_at >= $1::timestamptz - interval '24 hours'
     )
     select jsonb_build_object(
       'waiting', (select count(*) from awaiting),
       'oldestWaitingSince', (select min(waiting_since) from awaiting),
       'waitingOverTarget', (select count(*) from awaiting where waiting_since < $1::timestamptz - make_interval(mins => $2)),
       'unassigned', (select count(*) from wacrm_conversation c where c.status = 'open' and c.assigned_admin_id is null),
       'windowsClosing', (
         select count(*) from awaiting
          where last_inbound_at > $1::timestamptz - interval '24 hours' and last_inbound_at <= $1::timestamptz - interval '22 hours'),
       'failed', (select count(*) from failed),
       'failedMessages', coalesce((
         select jsonb_agg(jsonb_build_object(
           'id', f.id, 'conversationId', f.conversation_id, 'contactName', f.contact_name, 'contactPhone', f.contact_phone,
           'preview', left(f.content_text, 120), 'errorCode', f.error_code, 'errorTitle', f.error_title, 'at', f.created_at
         ) order by f.created_at desc)
         from (select * from failed order by created_at desc limit 10) f
       ), '[]'::jsonb),
       'queue', coalesce((
         select jsonb_agg(jsonb_build_object(
           'conversationId', c.id, 'contactName', ${CONTACT_NAME}, 'contactPhone', ${CONTACT_PHONE}, 'avatarUrl', ct.logo_url,
           'preview', left(c.last_message_text, 120), 'waitingSince', c.waiting_since,
           'windowClosesAt', c.last_inbound_at + interval '24 hours', 'assignedAgentId', c.assigned_admin_id, 'handedOff', false
         ) order by c.waiting_since)
         from (select * from awaiting order by waiting_since limit 6) c
         ${CONTACT_JOIN}
       ), '[]'::jsonb)
     ) as j`,
    [p.now, target],
  );
  return row!.j;
}

/**
 * Reply times: for each first customer message of a run, minutes to the next agent reply (and,
 * from phase 3, the next AI reply), as medians, overall and per owner admin.
 */
async function replies(p: Period) {
  const row = await one<{ j: unknown }>(
    `with msgs as (
       select m.id, m.conversation_id, m.sender_type, m.ai_generated, m.status, m.created_at
         from wacrm_message m
        where m.created_at >= $2::timestamptz - interval '1 day'
     ),
     streams as (
       select 'human'::text as kind, conversation_id, created_at, sender_type = 'customer' as is_customer,
              lag(sender_type = 'customer') over (partition by conversation_id order by created_at, id) as prev_customer
         from msgs
        where sender_type = 'customer' or (sender_type = 'agent' and status <> 'failed')
       union all
       select 'ai'::text, conversation_id, created_at, sender_type = 'customer',
              lag(sender_type = 'customer') over (partition by conversation_id order by created_at, id)
         from msgs
        where sender_type = 'customer' or (ai_generated and status <> 'failed')
     ),
     turns as (
       select s.kind, s.created_at as asked_at, r.sender_admin_id as reply_agent,
              extract(epoch from r.created_at - s.created_at) / 60.0 as minutes
         from streams s
         cross join lateral (
           select m2.sender_admin_id, m2.created_at from wacrm_message m2
            where m2.conversation_id = s.conversation_id and m2.created_at > s.created_at and m2.status <> 'failed'
              and case when s.kind = 'human' then m2.sender_type = 'agent' else m2.ai_generated end
            order by m2.created_at, m2.id
            limit 1
         ) r
        where s.is_customer and s.prev_customer is not true and s.created_at >= $2::timestamptz
     ),
     members as (select a.id as user_id, a.name as full_name from admins a where a.role = 'owner' and a.is_active)
     select jsonb_build_object(
       'medianHuman', (select percentile_cont(0.5) within group (order by minutes) from turns where kind = 'human' and asked_at >= $1::timestamptz),
       'medianHumanPrevious', (
         select percentile_cont(0.5) within group (order by minutes) from turns
          where kind = 'human' and asked_at >= $2::timestamptz and asked_at < $3::timestamptz),
       'team', coalesce((
         select jsonb_agg(jsonb_build_object(
           'userId', mb.user_id, 'name', mb.full_name, 'avatarUrl', null, 'role', 'owner',
           'presence', mp.status, 'lastSeenAt', mp.last_seen_at,
           'open', (select count(*) from wacrm_conversation c where c.status <> 'closed' and c.assigned_admin_id = mb.user_id),
           'replies', (select count(*) from turns where kind = 'human' and reply_agent = mb.user_id and asked_at >= $1::timestamptz),
           'medianMinutes', (
             select percentile_cont(0.5) within group (order by minutes) from turns
              where kind = 'human' and reply_agent = mb.user_id and asked_at >= $1::timestamptz)
         ) order by mb.full_name nulls last)
         from members mb
         left join wacrm_presence mp on mp.admin_id = mb.user_id
       ), '[]'::jsonb),
       'ai', jsonb_build_object(
         'replies', (select count(*) from wacrm_message m where m.ai_generated and m.created_at >= $1::timestamptz),
         'medianMinutes', (select percentile_cont(0.5) within group (order by minutes) from turns where kind = 'ai' and asked_at >= $1::timestamptz)
       )
     ) as j`,
    [p.start, p.prevStart, p.prevEnd],
  );
  return row!.j;
}

/** Messages, new conversations, resolved and deals won per hour (1 day) or per day, in `tz`. */
async function volume(p: Period, tz: string, unit: 'hour' | 'day') {
  const row = await one<{ j: unknown }>(
    `with buckets as (
       select b from generate_series(
         date_trunc($4, $1::timestamptz at time zone $3), date_trunc($4, $2::timestamptz at time zone $3), $5::interval) as b
     ),
     period_msgs as (
       select m.sender_type, m.created_at at time zone $3 as local_at from wacrm_message m where m.created_at >= $1::timestamptz
     ),
     msg_counts as (
       select date_trunc($4, local_at) as b,
              count(*) filter (where sender_type = 'customer') as incoming,
              count(*) filter (where sender_type <> 'customer') as outgoing
         from period_msgs group by 1
     ),
     conv_counts as (
       select date_trunc($4, created_at at time zone $3) as b, count(*) as n
         from wacrm_conversation where created_at >= $1::timestamptz group by 1
     ),
     resolved_counts as (
       select date_trunc($4, closed_at at time zone $3) as b, count(*) as n
         from wacrm_conversation where status = 'closed' and closed_at >= $1::timestamptz group by 1
     ),
     won_counts as (
       select date_trunc($4, closed_at at time zone $3) as b, count(*) as n
         from wacrm_deal where status = 'won' and closed_at >= $1::timestamptz group by 1
     )
     select jsonb_build_object(
       'series', coalesce((
         select jsonb_agg(jsonb_build_object(
           't', to_char(bk.b, 'YYYY-MM-DD"T"HH24:MI'),
           'incoming', coalesce(mc.incoming, 0), 'outgoing', coalesce(mc.outgoing, 0),
           'newConversations', coalesce(cc.n, 0), 'resolved', coalesce(rc.n, 0), 'dealsWon', coalesce(wc.n, 0)
         ) order by bk.b)
         from buckets bk
         left join msg_counts mc on mc.b = bk.b
         left join conv_counts cc on cc.b = bk.b
         left join resolved_counts rc on rc.b = bk.b
         left join won_counts wc on wc.b = bk.b
       ), '[]'::jsonb),
       'hourly', (
         select jsonb_agg(coalesce(h.n, 0) order by hr.hour)
           from generate_series(0, 23) as hr(hour)
           left join (
             select extract(hour from local_at)::int as hour, count(*) as n from period_msgs where sender_type = 'customer' group by 1
           ) h on h.hour = hr.hour
       )
     ) as j`,
    [p.start, p.now, tz, unit, unit === 'hour' ? '1 hour' : '1 day'],
  );
  return row!.j;
}

async function kpis(p: Period, currency: string) {
  const row = await one<{
    new_conversations: number;
    new_conversations_previous: number;
    resolved: number;
    resolved_previous: number;
    deals_won: number;
    deals_won_previous: number;
    deals_won_by_currency: { currency: string; minor: string }[];
    broadcast_delivered: number;
    broadcast_read: number;
    broadcast_delivered_previous: number;
    broadcast_read_previous: number;
  }>(
    `with bc as (
       ${BATCH_COUNTS}
        where b.source = 'wacrm' and b.status in ('sending', 'completed')
        group by b.id
     )
     select
       (select count(*)::int from wacrm_conversation where created_at >= $1::timestamptz) as new_conversations,
       (select count(*)::int from wacrm_conversation where created_at >= $2::timestamptz and created_at < $3::timestamptz) as new_conversations_previous,
       (select count(*)::int from wacrm_conversation where status = 'closed' and closed_at >= $1::timestamptz) as resolved,
       (select count(*)::int from wacrm_conversation
         where status = 'closed' and closed_at >= $2::timestamptz and closed_at < $3::timestamptz) as resolved_previous,
       (select count(*)::int from wacrm_deal where status = 'won' and closed_at >= $1::timestamptz) as deals_won,
       (select count(*)::int from wacrm_deal where status = 'won' and closed_at >= $2::timestamptz and closed_at < $3::timestamptz) as deals_won_previous,
       (select coalesce(json_agg(json_build_object('currency', w.currency, 'minor', w.minor::text)
                                 order by w.currency <> $4, w.minor desc, w.currency), '[]'::json)
          from (select currency, sum(value_minor) as minor from wacrm_deal
                 where status = 'won' and closed_at >= $1::timestamptz group by currency) w) as deals_won_by_currency,
       (select coalesce(sum(delivered), 0)::int from bc where coalesce(scheduled_at, created_at) >= $1::timestamptz) as broadcast_delivered,
       (select coalesce(sum(read), 0)::int from bc where coalesce(scheduled_at, created_at) >= $1::timestamptz) as broadcast_read,
       (select coalesce(sum(delivered), 0)::int from bc
         where coalesce(scheduled_at, created_at) >= $2::timestamptz and coalesce(scheduled_at, created_at) < $3::timestamptz) as broadcast_delivered_previous,
       (select coalesce(sum(read), 0)::int from bc
         where coalesce(scheduled_at, created_at) >= $2::timestamptz and coalesce(scheduled_at, created_at) < $3::timestamptz) as broadcast_read_previous`,
    [p.start, p.prevStart, p.prevEnd, currency],
  );
  const r = row!;
  return {
    newConversations: r.new_conversations,
    newConversationsPrevious: r.new_conversations_previous,
    resolved: r.resolved,
    resolvedPrevious: r.resolved_previous,
    dealsWon: r.deals_won,
    dealsWonPrevious: r.deals_won_previous,
    // The default currency's alone, as before (older dashboards read it), and every currency's.
    dealsWonValue: fromMinor(r.deals_won_by_currency.find((w) => w.currency === currency)?.minor ?? 0, currency),
    dealsWonValues: r.deals_won_by_currency.map((w) => ({ currency: w.currency, value: fromMinor(w.minor, w.currency) })),
    broadcastDelivered: r.broadcast_delivered,
    broadcastRead: r.broadcast_read,
    broadcastDeliveredPrevious: r.broadcast_delivered_previous,
    broadcastReadPrevious: r.broadcast_read_previous,
  };
}

async function pipeline(p: Period) {
  const [pipelines, stages, stats] = await Promise.all([
    many<{ id: string; name: string; currency: string }>('select id, name, currency from wacrm_pipeline order by created_at, id'),
    // Every deal in a pipeline is in the pipeline's currency (0050's foreign key), so a stage's
    // open deals add up in it with no filter.
    many<{ id: string; pipeline_id: string; name: string; color: string; currency: string; deal_count: number; open_minor: string }>(
      `select s.id, s.pipeline_id, s.name, s.color, pl.currency,
              (select count(*)::int from wacrm_deal d where d.stage_id = s.id and d.status = 'open') as deal_count,
              (select coalesce(sum(d.value_minor), 0)::text from wacrm_deal d
                where d.stage_id = s.id and d.status = 'open') as open_minor
         from wacrm_stage s
         join wacrm_pipeline pl on pl.id = s.pipeline_id
        order by s.position, s.created_at`,
    ),
    many<{ pipeline_id: string; won: number; lost: number; avg_days_to_win: number | null; idle_deals: number }>(
      `select pl.id as pipeline_id,
              (select count(*)::int from wacrm_deal d where d.pipeline_id = pl.id and d.status = 'won' and d.closed_at >= $1::timestamptz) as won,
              (select count(*)::int from wacrm_deal d where d.pipeline_id = pl.id and d.status = 'lost' and d.closed_at >= $1::timestamptz) as lost,
              (select avg(extract(epoch from d.closed_at - d.created_at) / 86400.0)::float8 from wacrm_deal d
                where d.pipeline_id = pl.id and d.status = 'won' and d.closed_at >= $1::timestamptz) as avg_days_to_win,
              (select count(*)::int from wacrm_deal d
                where d.pipeline_id = pl.id and d.status = 'open' and d.updated_at < $2::timestamptz - interval '7 days') as idle_deals
         from wacrm_pipeline pl`,
      [p.start, p.now],
    ),
  ]);
  return {
    pipelines,
    stages: stages.map((s) => ({
      id: s.id,
      pipelineId: s.pipeline_id,
      name: s.name,
      color: s.color,
      dealCount: s.deal_count,
      totalValue: fromMinor(s.open_minor, s.currency),
    })),
    stats: stats.map((s) => ({
      pipelineId: s.pipeline_id,
      won: s.won,
      lost: s.lost,
      avgDaysToWin: s.avg_days_to_win,
      idleDeals: s.idle_deals,
    })),
  };
}

async function campaigns() {
  const [latest, templates] = await Promise.all([
    one<{
      id: string;
      name: string | null;
      template_name: string;
      status: BatchStatus;
      total: number;
      created_at: Date;
      scheduled_at: Date | null;
      delivered: number;
      read: number;
      replied: number;
      failed: number;
    }>(
      `${BATCH_COUNTS}
        where b.source = 'wacrm' and b.status in ('sending', 'completed')
        group by b.id
        order by coalesce(b.scheduled_at, b.created_at) desc
        limit 1`,
    ),
    one<{ approved: number; rejected: number }>(
      `select count(*) filter (where status = 'APPROVED')::int as approved, count(*) filter (where status = 'REJECTED')::int as rejected
         from wacrm_template`,
    ),
  ]);
  return {
    latestBroadcast: latest
      ? {
          id: latest.id,
          name: latest.name ?? latest.template_name,
          status: broadcastStatus(latest.status, { total: latest.total, failed: latest.failed }),
          at: (latest.scheduled_at ?? latest.created_at).toISOString(),
          recipients: latest.total,
          delivered: latest.delivered,
          read: latest.read,
          replied: latest.replied,
          failed: latest.failed,
        }
      : null,
    // Automations and flows are phase 2.
    automationRuns: 0,
    automationFailed: 0,
    flowFailed: 0,
    topFailingFlow: null,
    templatesApproved: templates?.approved ?? 0,
    templatesRejected: templates?.rejected ?? 0,
  };
}

async function setup() {
  // No owner-admin count: the "Add another owner" step left the checklist (client, 2026-12-02).
  const row = await one<{ has_contacts: boolean; has_approved: boolean; has_conversations: boolean }>(
    `select exists (select 1 from business b
                     where not (coalesce(b.phone_full, '') = any($1::text[])) and coalesce(b.slug, '') <> 'demo-store') as has_contacts,
            exists (select 1 from wacrm_template where status = 'APPROVED') as has_approved,
            exists (select 1 from wacrm_conversation) as has_conversations`,
    [DEMO_PHONES],
  );
  return {
    whatsappConnected: marketingSendingReady(),
    hasContacts: row?.has_contacts ?? false,
    hasApprovedTemplate: row?.has_approved ?? false,
    hasConversations: row?.has_conversations ?? false,
  };
}

/** The whole dashboard for the last `days` days, bucketed in the viewer's time zone. */
export async function overview(days: OverviewRange, timeZone: string | undefined) {
  const tz = await safeTimeZone(timeZone);
  const settings = await one<{ default_currency: string; reply_target_minutes: number }>(
    'select default_currency, reply_target_minutes from wacrm_settings where id',
  );
  const currency = settings?.default_currency ?? 'INR';
  const target = settings?.reply_target_minutes ?? 5;
  const p = await period(days, tz);
  const unit = days === 1 ? 'hour' : 'day';
  const [att, rep, vol, kpi, pipe, camp, set] = await Promise.all([
    attention(p, target),
    replies(p),
    volume(p, tz, unit),
    kpis(p, currency),
    pipeline(p),
    campaigns(),
    setup(),
  ]);
  return {
    generatedAt: p.now,
    timeZone: tz,
    days,
    unit,
    periodStart: p.start,
    previousStart: p.prevStart,
    previousEnd: p.prevEnd,
    replyTargetMinutes: target,
    /** The default currency: the won value's first figure (WACRM addition; see the header comment). */
    currency,
    attention: att,
    replies: rep,
    volume: vol,
    kpis: kpi,
    pipeline: pipe,
    campaigns: camp,
    setup: set,
  };
}

/**
 * The activity feed's raw rows (the CRM's loadActivity queries). The panel groups and words them
 * itself, as the CRM did, so the feed reads in the CRM's translated sentences.
 */
export async function activity() {
  const [messages, contacts, deals, broadcasts] = await Promise.all([
    many<{ id: string; conversation_id: string; created_at: Date; contact_name: string | null; contact_phone: string | null }>(
      `select m.id, m.conversation_id, m.created_at, ${CONTACT_NAME} as contact_name, ${CONTACT_PHONE} as contact_phone
         from wacrm_message m
         join wacrm_conversation c on c.id = m.conversation_id
         ${CONTACT_JOIN}
        where m.sender_type = 'customer'
        order by m.created_at desc
        limit 40`,
    ),
    // A new contact is a new store.
    many<{ id: string; name: string | null; phone: string | null; created_at: Date }>(
      `select c.business_id as id, ${CONTACT_NAME} as name, ${CONTACT_PHONE} as phone, ct.created_at
         from (select b.id as business_id from business b
                where not (coalesce(b.phone_full, '') = any($1::text[])) and coalesce(b.slug, '') <> 'demo-store'
                order by b.created_at desc limit 10) c
         ${CONTACT_JOIN}
        order by ct.created_at desc`,
      [DEMO_PHONES],
    ),
    many<{ id: string; title: string; updated_at: Date; stage_name: string | null }>(
      `select d.id, d.title, d.updated_at, s.name as stage_name
         from wacrm_deal d left join wacrm_stage s on s.id = d.stage_id
        order by d.updated_at desc limit 10`,
    ),
    many<{ id: string; name: string | null; template_name: string; status: BatchStatus; total: number; failed: number; created_at: Date }>(
      `${BATCH_COUNTS} where b.source = 'wacrm' group by b.id order by b.created_at desc limit 5`,
    ),
  ]);
  return {
    messages: messages.map((m) => ({
      id: m.id,
      conversation_id: m.conversation_id,
      created_at: m.created_at.toISOString(),
      contact: { name: m.contact_name, phone: m.contact_phone },
    })),
    contacts: contacts.map((c) => ({ id: c.id, name: c.name, phone: c.phone ?? '', created_at: c.created_at.toISOString() })),
    deals: deals.map((d) => ({ id: d.id, title: d.title, updated_at: d.updated_at.toISOString(), stage: d.stage_name ? { name: d.stage_name } : null })),
    broadcasts: broadcasts.map((b) => ({
      id: b.id,
      name: b.name ?? b.template_name,
      status: broadcastStatus(b.status, { total: b.total, failed: b.failed }),
      total_recipients: b.total,
      created_at: b.created_at.toISOString(),
    })),
    // Automations are phase 2.
    automation_logs: [],
  };
}
