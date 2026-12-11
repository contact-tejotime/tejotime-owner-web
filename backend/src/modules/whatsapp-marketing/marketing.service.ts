import { env, whatsappCountryCodes } from '../../config/env';
import { logger } from '../../config/logger';
import {
  WHATSAPP_COST,
  WHATSAPP_TEMPLATES,
  findWhatsAppTemplate,
  type WhatsAppTemplateDef,
} from '../../config/whatsapp-templates';
import { exec, many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { marketingSendingReady, sendWhatsAppTemplate } from '../../integrations/whatsapp';
import { plainErrorReason } from '../../lib/whatsapp-errors';
import {
  SAMPLE_STORE,
  displayPhone,
  estimateCost,
  recipientDigits,
  recipientProblem,
  renderTemplate,
  type MarketingStore,
  type RenderedTemplate,
} from '../../lib/whatsapp-marketing-render';
import {
  STORE_SELECT,
  countExclusions,
  judge,
  storesByIds,
  toStore,
  type ExclusionReason,
  type Judged,
  type StoreRow,
} from './audience';
import { pokeMarketingWorker } from './marketing-worker';
import { buildStoreFilterSql, type StoreFilters } from './store-filters';

/**
 * WhatsApp Messaging: the platform owner's template messages to STORES (docs/whatsapp-marketing.md).
 * Every route reaching this is owner-only (marketing.routes.ts, behind requireOwner).
 *
 * Who can be messaged is decided once (audience.ts, shared with WACRM broadcasts), for the store
 * table, the Review step and the send itself: a demo store, an opted-out store, a number marked
 * invalid, a number that isn't a phone number or isn't in WHATSAPP_COUNTRY_CODES, and every store
 * after the first that shares a number are left out, and the Review step says how many of each.
 *
 * WACRM broadcasts (docs/wacrm.md) are batches here too, with source = 'wacrm': they ride the same
 * background sender and webhook, and show in History under their own name. Their failures are not
 * on this page's Failed list: they are retried from the WACRM broadcast, which knows how to
 * re-render a WACRM template (retryFailed below only knows the code-defined ones).
 */

export { EXCLUSION_REASONS, type ExclusionReason } from './audience';

/** More stores than this matching the filters is refused: narrow them. The platform has hundreds. */
const MAX_STORES = 5000;

const WHATSAPP_DISABLED_MESSAGE =
  'WhatsApp is not set up on this server: WHATSAPP_ACCESS_TOKEN and a phone number ID are needed (WHATSAPP_ENABLED is not).';

function requireTemplate(name: string): WhatsAppTemplateDef {
  const def = findWhatsAppTemplate(name);
  if (!def) throw Errors.notFound(`No template named "${name}" in config/whatsapp-templates.ts`);
  return def;
}

function assertSendingReady(): void {
  if (!marketingSendingReady()) throw Errors.conflict('WHATSAPP_DISABLED', WHATSAPP_DISABLED_MESSAGE);
}

async function storesMatching(filters: StoreFilters): Promise<{ rows: StoreRow[]; truncated: boolean }> {
  const { where, params } = buildStoreFilterSql(filters, env.DEFAULT_TIMEZONE);
  const rows = await many<StoreRow>(
    `${STORE_SELECT} where ${where} order by b.created_at desc, b.id limit ${MAX_STORES + 1}`,
    params,
  );
  return { rows: rows.slice(0, MAX_STORES), truncated: rows.length > MAX_STORES };
}

function storeDto(it: Judged) {
  const r = it.row;
  return {
    id: r.id,
    name: r.name ?? '',
    category: r.category,
    area: r.area,
    city: r.city,
    /** The number the message goes to (the override, else the store's own), digits. */
    phone: it.phone || null,
    phoneDisplay: displayPhone(it.phone),
    businessPhone: r.phone_full,
    whatsappPhone: r.whatsapp_phone,
    isActive: r.is_active,
    createdAt: r.created_at,
    optedOut: r.whatsapp_opted_out,
    invalid: r.whatsapp_invalid,
    interested: r.whatsapp_interested,
    lastMessageAt: r.last_message_at,
    lastStatus: r.last_status,
    lastTemplate: r.last_template,
    exclusion: it.exclusion,
  };
}

function previewDto(r: RenderedTemplate) {
  return { body: r.body, params: r.params, header: r.header, footer: r.footer, buttons: r.buttons };
}

function maskedTestTo(): string | null {
  const d = env.WHATSAPP_TEST_TO.replace(/\D/g, '');
  if (!d) return null;
  return `+${d.slice(0, Math.min(2, d.length - 4))} ••••${d.slice(-4)}`;
}

// ---- Templates --------------------------------------------------------------------------------

/** The template list for the Templates and Send tabs, each with a preview on a made-up store. */
export function listTemplates() {
  return {
    data: WHATSAPP_TEMPLATES.map((def) => ({
      name: def.name,
      label: def.label,
      language: def.language,
      category: def.category,
      bodyPreview: def.bodyPreview,
      variables: def.variables,
      headerMedia: def.headerMedia ?? null,
      footer: def.footer ?? null,
      buttons: def.buttons ?? [],
      rateInr: def.rateInr ?? WHATSAPP_COST.defaultRateInr,
      preview: previewDto(renderTemplate(def, SAMPLE_STORE, env.PUBLIC_WEB_URL)),
    })),
    settings: {
      /** Whether a message can reach Meta at all from this server. */
      enabled: marketingSendingReady(),
      /** WHATSAPP_TEST_TO is set: every message goes to that one number. */
      testMode: Boolean(env.WHATSAPP_TEST_TO.replace(/\D/g, '')),
      testTo: maskedTestTo(),
      separateSender: Boolean(env.WHATSAPP_MARKETING_PHONE_NUMBER_ID),
      defaultRateInr: WHATSAPP_COST.defaultRateInr,
      gstPercent: WHATSAPP_COST.gstPercent,
    },
  };
}

async function loadMarketingStore(businessId: string): Promise<MarketingStore> {
  const r = await one<StoreRow>(
    'select id, name, area, city, category, phone_full, whatsapp_phone, timezone from business where id = $1',
    [businessId],
  );
  if (!r) throw Errors.notFound('Store not found');
  return toStore(r);
}

/** A template filled with one real store's data (or the sample store). */
export async function templatePreview(name: string, businessId?: string) {
  const def = requireTemplate(name);
  const store = businessId ? await loadMarketingStore(businessId) : SAMPLE_STORE;
  return { template: def.name, store: { id: businessId ?? null, name: store.name }, preview: previewDto(renderTemplate(def, store, env.PUBLIC_WEB_URL)) };
}

// ---- Stores and the audience --------------------------------------------------------------------

async function filterOptions() {
  const row = await one<{ countries: string[]; cities: string[]; areas: string[]; categories: string[] }>(
    `select coalesce(array_agg(distinct country_code) filter (where coalesce(country_code, '') <> ''), '{}') as countries,
            coalesce(array_agg(distinct city) filter (where coalesce(city, '') <> ''), '{}') as cities,
            coalesce(array_agg(distinct area) filter (where coalesce(area, '') <> ''), '{}') as areas,
            coalesce(array_agg(distinct category) filter (where coalesce(category, '') <> ''), '{}') as categories
       from business`,
  );
  const sort = (xs: string[] | undefined) => [...(xs ?? [])].sort((a, b) => a.localeCompare(b));
  return {
    // Calling codes ("1", "91"); the panel names them.
    countries: [...(row?.countries ?? [])].sort((a, b) => Number(a) - Number(b)),
    cities: sort(row?.cities),
    areas: sort(row?.areas),
    categories: sort(row?.categories),
  };
}

/** Step 2's table: every store matching the filters, each with why it would be left out (if it would). */
export async function listStores(filters: StoreFilters) {
  const [{ rows, truncated }, options] = await Promise.all([storesMatching(filters), filterOptions()]);
  const items = judge(rows);
  return {
    data: items.map(storeDto),
    total: items.length,
    eligible: items.filter((i) => !i.exclusion).length,
    excluded: countExclusions(items),
    truncated,
    options,
  };
}

export type Selection = { mode: 'all'; excludeIds: string[] } | { mode: 'ids'; ids: string[] };

export interface AudienceInput {
  templateName: string;
  filters: StoreFilters;
  selection: Selection;
}

/**
 * The stores a send would actually reach. "All" re-runs the filters here, so it is every store
 * matching them — not just the page the browser shows — minus the ones unticked. "Ids" is exactly
 * the ticked stores, whatever the filters say now.
 */
async function audienceOf(input: AudienceInput) {
  const def = requireTemplate(input.templateName);
  let rows: StoreRow[];
  if (input.selection.mode === 'ids') {
    rows = await storesByIds(input.selection.ids);
  } else {
    const matching = await storesMatching(input.filters);
    if (matching.truncated) {
      throw Errors.conflict('TOO_MANY_STORES', `More than ${MAX_STORES} stores match these filters. Narrow them first.`);
    }
    const unticked = new Set(input.selection.excludeIds);
    rows = matching.rows.filter((r) => !unticked.has(r.id));
  }
  const items = judge(rows);
  return { def, selected: rows.length, items, recipients: items.filter((i) => !i.exclusion) };
}

/** Stores among these that already got (or are about to get) this template in the last 7 days. */
async function recentSameTemplate(templateName: string, businessIds: string[]) {
  if (businessIds.length === 0) return [];
  const rows = await many<{ business_id: string; name: string | null; at: Date; status: string }>(
    `select distinct on (m.business_id) m.business_id, b.name, coalesce(m.sent_at, m.created_at) as at, m.status
       from whatsapp_message m
       join business b on b.id = m.business_id
      where m.template_name = $1 and m.business_id = any($2::uuid[])
        and m.status not in ('cancelled', 'skipped', 'failed')
        and coalesce(m.sent_at, m.created_at) >= now() - interval '7 days'
      order by m.business_id, m.created_at desc`,
    [templateName, businessIds],
  );
  return rows.map((r) => ({ businessId: r.business_id, name: r.name ?? '', at: r.at, status: r.status }));
}

/** Step 3's summary: who would get it, who is left out and why, the 7-day warning, the cost. */
export async function resolveAudience(input: AudienceInput) {
  const { def, selected, items, recipients } = await audienceOf(input);
  const excluded = countExclusions(items);
  const first = recipients[0];
  return {
    template: def.name,
    selected,
    recipients: recipients.length,
    excluded,
    excludedTotal: Object.values(excluded).reduce((a, b) => a + b, 0),
    recentSameTemplate: await recentSameTemplate(def.name, recipients.map((r) => r.row.id)),
    firstStore: first ? { id: first.row.id, name: first.row.name ?? '' } : null,
    preview: first ? previewDto(renderTemplate(def, toStore(first.row), env.PUBLIC_WEB_URL)) : null,
    cost: estimateCost(recipients.length, def.rateInr ?? WHATSAPP_COST.defaultRateInr, WHATSAPP_COST.gstPercent),
  };
}

/** "Send test to my number": the template, filled with a store's data, to the admin's own mobile. */
export async function sendTest(adminMobile: string, input: { templateName: string; businessId?: string }) {
  assertSendingReady();
  const def = requireTemplate(input.templateName);
  const store = input.businessId ? await loadMarketingStore(input.businessId) : SAMPLE_STORE;
  const rendered = renderTemplate(def, store, env.PUBLIC_WEB_URL);
  const result = await sendWhatsAppTemplate({
    to: adminMobile,
    name: def.name,
    language: def.language,
    components: rendered.components,
  });
  if (!result.id) {
    throw new AppError(422, 'WHATSAPP_SEND_FAILED', plainErrorReason(result.errorCode, result.errorMessage));
  }
  logger.info({ template: def.name, wamid: result.id }, 'WhatsApp marketing test sent');
  const to = env.WHATSAPP_TEST_TO.replace(/\D/g, '') || adminMobile.replace(/\D/g, '');
  return { ok: true, wamid: result.id, to: displayPhone(to) };
}

// ---- Batches ------------------------------------------------------------------------------------

/** Inserts a batch and its queued messages in one transaction; returns the batch id. */
async function insertBatch(input: {
  def: WhatsAppTemplateDef;
  adminId: string | null;
  filtersUsed: Record<string, unknown>;
  recipients: Judged[];
  requestId: string | null;
  retryOf: string | null;
}): Promise<string> {
  const messages = input.recipients.map((r) => ({
    business_id: r.row.id,
    phone: r.phone,
    // Rendered now: the background sender sends exactly what Review previewed.
    components: renderTemplate(input.def, toStore(r.row), env.PUBLIC_WEB_URL).components,
  }));
  return transaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `insert into whatsapp_batch (template_name, created_by, filters_used, total, request_id, test_to, retry_of)
       values ($1, $2, $3::jsonb, $4, $5, $6, $7)
       on conflict (request_id) where request_id is not null do nothing
       returning id`,
      [
        input.def.name,
        input.adminId,
        JSON.stringify(input.filtersUsed),
        messages.length,
        input.requestId,
        env.WHATSAPP_TEST_TO.replace(/\D/g, '') || null,
        input.retryOf,
      ],
    );
    if (!inserted.rows[0]) {
      // The same Send arrived twice at once: the first one's batch is the answer.
      const existing = await client.query<{ id: string }>('select id from whatsapp_batch where request_id = $1', [input.requestId]);
      return existing.rows[0].id;
    }
    const batchId = inserted.rows[0].id;
    await client.query(
      `insert into whatsapp_message (batch_id, business_id, phone, template_name, language, components)
       select $1, x.business_id, x.phone, $2, $3, x.components
         from jsonb_to_recordset($4::jsonb) as x(business_id uuid, phone text, components jsonb)`,
      [batchId, input.def.name, input.def.language, JSON.stringify(messages)],
    );
    return batchId;
  });
}

/** Confirm on the Review step: queue a message per recipient; the background sender does the rest. */
export async function createBatch(adminId: string, input: AudienceInput & { requestId?: string }) {
  assertSendingReady();
  if (input.requestId) {
    const existing = await one<{ id: string }>('select id from whatsapp_batch where request_id = $1', [input.requestId]);
    if (existing) return getBatch(existing.id);
  }
  const { def, selected, items, recipients } = await audienceOf(input);
  if (recipients.length === 0) {
    throw Errors.conflict('EMPTY_AUDIENCE', 'None of the selected stores can be messaged.');
  }
  const batchId = await insertBatch({
    def,
    adminId,
    filtersUsed: {
      filters: input.filters,
      selection:
        input.selection.mode === 'all'
          ? { mode: 'all', unticked: input.selection.excludeIds.length }
          : { mode: 'ids', ticked: input.selection.ids.length },
      selected,
      excluded: countExclusions(items),
    },
    recipients,
    requestId: input.requestId ?? null,
    retryOf: null,
  });
  pokeMarketingWorker();
  return getBatch(batchId);
}

interface BatchRow {
  id: string;
  template_name: string;
  /** 'wacrm_campaign': one send of a WACRM campaign's batch (docs/wacrm.md "Campaigns"). */
  source: 'messaging' | 'wacrm' | 'wacrm_campaign';
  name: string | null;
  campaign_id: string | null;
  created_at: Date;
  finished_at: Date | null;
  status: 'draft' | 'scheduled' | 'sending' | 'completed' | 'cancelled';
  total: number;
  retry_of: string | null;
  test_to: string | null;
  created_by_name: string | null;
  pending: string;
  sent: string;
  delivered: string;
  read: string;
  replied: string;
  failed: string;
  skipped: string;
}

/**
 * Batches with their counts. Sent · Delivered · Read · Replied are a funnel: a read message was
 * also delivered and sent, so each count includes the ones after it.
 */
const BATCH_SELECT = `
  select b.id, b.template_name, b.source, b.name, b.campaign_id, b.created_at, b.finished_at, b.status, b.total, b.retry_of, b.test_to,
         a.name as created_by_name,
         count(m.id) filter (where m.status in ('queued', 'sending')) as pending,
         count(m.id) filter (where m.status in ('sent', 'delivered', 'read', 'replied')) as sent,
         count(m.id) filter (where m.status in ('delivered', 'read', 'replied')) as delivered,
         count(m.id) filter (where m.status in ('read', 'replied')) as read,
         count(m.id) filter (where m.status = 'replied') as replied,
         count(m.id) filter (where m.status = 'failed') as failed,
         count(m.id) filter (where m.status in ('skipped', 'cancelled')) as skipped
    from whatsapp_batch b
    left join admins a on a.id = b.created_by
    left join whatsapp_message m on m.batch_id = b.id`;

function batchDto(r: BatchRow) {
  const thisServer = env.WHATSAPP_TEST_TO.replace(/\D/g, '') || null;
  const n = (v: string) => Number(v) || 0;
  return {
    id: r.id,
    templateName: r.template_name,
    templateLabel: findWhatsAppTemplate(r.template_name)?.label ?? r.template_name,
    /** 'wacrm' for a WACRM broadcast; History shows those under their broadcast name. */
    source: r.source,
    name: r.name,
    /** A campaign send's campaign: History opens it there (docs/wacrm.md "Campaigns"). */
    campaignId: r.campaign_id,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
    status: r.status,
    total: r.total,
    retryOf: r.retry_of,
    createdBy: r.created_by_name,
    testMode: Boolean(r.test_to),
    /**
     * Why a 'sending' batch is not moving, if it isn't: sending is off on this server, or the batch
     * belongs to a server with a different WHATSAPP_TEST_TO.
     */
    waiting:
      r.status !== 'sending'
        ? null
        : !marketingSendingReady()
          ? 'sending_off'
          : (r.test_to ?? null) !== thisServer
            ? 'other_server'
            : null,
    counts: {
      pending: n(r.pending),
      sent: n(r.sent),
      delivered: n(r.delivered),
      read: n(r.read),
      replied: n(r.replied),
      failed: n(r.failed),
      skipped: n(r.skipped),
    },
  };
}

export async function getBatch(id: string) {
  const row = await one<BatchRow>(`${BATCH_SELECT} where b.id = $1 group by b.id, a.name`, [id]);
  if (!row) throw Errors.notFound('Batch not found');
  return batchDto(row);
}

export interface BatchListFilters {
  template?: string;
  from?: string;
  to?: string;
  status?: 'sending' | 'completed' | 'cancelled' | 'with_failures';
}

export async function listBatches(f: BatchListFilters) {
  // A WACRM draft or scheduled broadcast has sent nothing yet, so it is not history.
  const clauses: string[] = [`b.status not in ('draft', 'scheduled')`];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (f.template) clauses.push(`b.template_name = ${p(f.template)}`);
  if (f.from) clauses.push(`b.created_at >= (${p(f.from)}::date)::timestamp at time zone ${p(env.DEFAULT_TIMEZONE)}`);
  if (f.to) clauses.push(`b.created_at < (${p(f.to)}::date + 1)::timestamp at time zone ${p(env.DEFAULT_TIMEZONE)}`);
  if (f.status === 'with_failures') {
    clauses.push(`exists (select 1 from whatsapp_message x where x.batch_id = b.id and x.status = 'failed')`);
  } else if (f.status) {
    clauses.push(`b.status = ${p(f.status)}`);
  }
  const rows = await many<BatchRow>(
    `${BATCH_SELECT} where ${clauses.join(' and ')}
      group by b.id, a.name
      order by b.created_at desc
      limit 200`,
    params,
  );
  return { data: rows.map(batchDto) };
}

interface MessageRow {
  id: string;
  batch_id: string;
  /** null for a number typed into a WACRM broadcast (migration 0054): no store behind it. */
  business_id: string | null;
  store_name: string | null;
  phone: string;
  template_name: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  reply_text: string | null;
  sent_at: Date | null;
  delivered_at: Date | null;
  read_at: Date | null;
  failed_at: Date | null;
  replied_at: Date | null;
  resolved_at: Date | null;
  created_at: Date;
}

function messageDto(r: MessageRow) {
  return {
    id: r.id,
    batchId: r.batch_id,
    businessId: r.business_id,
    storeName: r.store_name ?? '',
    phone: r.phone,
    phoneDisplay: displayPhone(r.phone),
    templateName: r.template_name,
    status: r.status,
    errorCode: r.error_code,
    errorReason: r.error_code ? plainErrorReason(r.error_code, r.error_message) : null,
    replyText: r.reply_text,
    sentAt: r.sent_at,
    deliveredAt: r.delivered_at,
    readAt: r.read_at,
    failedAt: r.failed_at,
    repliedAt: r.replied_at,
    resolvedAt: r.resolved_at,
    createdAt: r.created_at,
    /** When the status last changed: what the per-store table shows as "time". */
    at: r.replied_at ?? r.failed_at ?? r.read_at ?? r.delivered_at ?? r.sent_at ?? r.created_at,
  };
}

const MESSAGE_SELECT = `
  select m.id, m.batch_id, m.business_id, b.name as store_name, m.phone, m.template_name, m.status,
         m.error_code, m.error_message, m.reply_text, m.sent_at, m.delivered_at, m.read_at, m.failed_at,
         m.replied_at, m.resolved_at, m.created_at
    from whatsapp_message m
    left join business b on b.id = m.business_id`;

/** A batch's per-store table. A WACRM broadcast's typed numbers are rows with no store. */
export async function batchMessages(batchId: string, status?: string) {
  await getBatch(batchId);
  const rows = await many<MessageRow>(
    `${MESSAGE_SELECT} where m.batch_id = $1 ${status ? 'and m.status = $2' : ''} order by lower(b.name), m.created_at`,
    status ? [batchId, status] : [batchId],
  );
  return { data: rows.map(messageDto) };
}

/** Stop a batch: what is still queued is cancelled; a message already on its way still goes. */
export async function cancelBatch(id: string) {
  const batch = await getBatch(id);
  // A campaign's send is stopped from the campaign (Pause or Cancel), which puts its stores back in
  // line. Cancelling it here would leave them marked sent, out of the campaign for good.
  if (batch.source === 'wacrm_campaign') {
    throw Errors.conflict('CAMPAIGN_SEND', 'This is a send of a WACRM campaign. Pause or cancel it from the campaign.');
  }
  await transaction(async (client) => {
    await client.query(
      `update whatsapp_batch set status = 'cancelled', finished_at = now() where id = $1 and status = 'sending'`,
      [id],
    );
    await client.query(`update whatsapp_message set status = 'cancelled' where batch_id = $1 and status = 'queued'`, [id]);
  });
  return getBatch(id);
}

// ---- Failed messages ----------------------------------------------------------------------------

export interface FailedFilters {
  template?: string;
  from?: string;
  to?: string;
}

/**
 * Only WhatsApp Messaging's own batches. A WACRM broadcast's failures are retried from WACRM:
 * retryFailed here can't find a WACRM template in code, and would close them unretried.
 */
const OWN_BATCH = `exists (select 1 from whatsapp_batch ob where ob.id = m.batch_id and ob.source = 'messaging')`;

/** Every failed message not dealt with yet (retried, or its number marked invalid). */
export async function listFailed(f: FailedFilters) {
  const clauses = [`m.status = 'failed'`, 'm.resolved_at is null', OWN_BATCH];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (f.template) clauses.push(`m.template_name = ${p(f.template)}`);
  if (f.from) clauses.push(`m.failed_at >= (${p(f.from)}::date)::timestamp at time zone ${p(env.DEFAULT_TIMEZONE)}`);
  if (f.to) clauses.push(`m.failed_at < (${p(f.to)}::date + 1)::timestamp at time zone ${p(env.DEFAULT_TIMEZONE)}`);
  const rows = await many<MessageRow & { phone_full: string | null; whatsapp_phone: string | null; whatsapp_invalid: boolean; whatsapp_opted_out: boolean }>(
    `select m.id, m.batch_id, m.business_id, b.name as store_name, m.phone, m.template_name, m.status,
            m.error_code, m.error_message, m.reply_text, m.sent_at, m.delivered_at, m.read_at, m.failed_at,
            m.replied_at, m.resolved_at, m.created_at,
            b.phone_full, b.whatsapp_phone, b.whatsapp_invalid, b.whatsapp_opted_out
       from whatsapp_message m
       join business b on b.id = m.business_id
      where ${clauses.join(' and ')}
      order by m.failed_at desc nulls last, m.created_at desc
      limit 1000`,
    params,
  );
  return {
    data: rows.map((r) => ({
      ...messageDto(r),
      templateLabel: findWhatsAppTemplate(r.template_name)?.label ?? r.template_name,
      store: {
        businessPhone: r.phone_full,
        whatsappPhone: r.whatsapp_phone,
        invalid: r.whatsapp_invalid,
        optedOut: r.whatsapp_opted_out,
      },
    })),
  };
}

/** The sidebar badge. */
export async function failedCount() {
  const row = await one<{ n: string }>(
    `select count(*) as n from whatsapp_message m where m.status = 'failed' and m.resolved_at is null and ${OWN_BATCH}`,
  );
  return { count: Number(row?.n ?? 0) };
}

/**
 * Retry selected failures: a new batch per template, sent to each store's CURRENT number (so an
 * edited WhatsApp number is used) after the same exclusions as any send. Every selected failure is
 * then closed, including ones now left out (opted out since), since they have been dealt with.
 */
export async function retryFailed(adminId: string, messageIds: string[]) {
  assertSendingReady();
  const failed = await many<{ id: string; batch_id: string; business_id: string; template_name: string }>(
    `select m.id, m.batch_id, m.business_id, m.template_name from whatsapp_message m
      where m.id = any($1::uuid[]) and m.status = 'failed' and m.resolved_at is null and ${OWN_BATCH}`,
    [messageIds],
  );
  if (failed.length === 0) throw Errors.notFound('None of these are open failed messages.');

  const byTemplate = new Map<string, typeof failed>();
  for (const f of failed) byTemplate.set(f.template_name, [...(byTemplate.get(f.template_name) ?? []), f]);

  const batches: Awaited<ReturnType<typeof getBatch>>[] = [];
  const left: Record<ExclusionReason | 'template_removed', number> = {
    opted_out: 0,
    invalid: 0,
    other_country: 0,
    duplicate: 0,
    demo: 0,
    template_removed: 0,
  };
  for (const [templateName, rows] of byTemplate) {
    const def = findWhatsAppTemplate(templateName);
    if (!def) {
      left.template_removed += rows.length;
      continue;
    }
    const items = judge(await storesByIds([...new Set(rows.map((r) => r.business_id))]));
    for (const it of items) if (it.exclusion) left[it.exclusion] += 1;
    const recipients = items.filter((i) => !i.exclusion);
    if (recipients.length === 0) continue;
    const originalBatches = new Set(rows.map((r) => r.batch_id));
    const batchId = await insertBatch({
      def,
      adminId,
      filtersUsed: { retry: { messages: rows.length } },
      recipients,
      requestId: null,
      retryOf: originalBatches.size === 1 ? [...originalBatches][0] : null,
    });
    batches.push(await getBatch(batchId));
  }
  await exec(`update whatsapp_message set resolved_at = now() where id = any($1::uuid[]) and resolved_at is null`, [
    failed.map((f) => f.id),
  ]);
  if (batches.length > 0) pokeMarketingWorker();
  return { batches, retried: batches.reduce((sum, b) => sum + b.total, 0), left };
}

// ---- One store ----------------------------------------------------------------------------------

/** The store's WhatsApp card on its admin Overview: its flags and last messages. */
export async function storeWhatsApp(businessId: string, limit = 5) {
  const s = await one<{
    id: string;
    name: string | null;
    phone_full: string | null;
    whatsapp_phone: string | null;
    whatsapp_opted_out: boolean;
    whatsapp_invalid: boolean;
    whatsapp_interested: boolean;
    last_whatsapp_at: Date | null;
  }>(
    `select id, name, phone_full, whatsapp_phone, whatsapp_opted_out, whatsapp_invalid, whatsapp_interested, last_whatsapp_at
       from business where id = $1`,
    [businessId],
  );
  if (!s) throw Errors.notFound('Store not found');
  const phone = recipientDigits({ phoneFull: s.phone_full, whatsappPhone: s.whatsapp_phone });
  const rows = await many<MessageRow>(
    `${MESSAGE_SELECT} where m.business_id = $1 and m.status <> 'cancelled' order by m.created_at desc limit $2`,
    [businessId, limit],
  );
  return {
    store: {
      id: s.id,
      name: s.name ?? '',
      businessPhone: s.phone_full,
      whatsappPhone: s.whatsapp_phone,
      phone: phone || null,
      phoneDisplay: displayPhone(phone),
      problem: phone ? recipientProblem(phone, whatsappCountryCodes) : 'invalid',
      optedOut: s.whatsapp_opted_out,
      invalid: s.whatsapp_invalid,
      interested: s.whatsapp_interested,
      lastWhatsappAt: s.last_whatsapp_at,
    },
    data: rows.map((r) => ({
      ...messageDto(r),
      templateLabel: findWhatsAppTemplate(r.template_name)?.label ?? r.template_name,
    })),
  };
}

/** "Mark number invalid" (and its undo). Marking closes the store's open failures. */
export async function setInvalid(businessId: string, invalid: boolean) {
  const n = await exec('update business set whatsapp_invalid = $2 where id = $1', [businessId, invalid]);
  if (!n) throw Errors.notFound('Store not found');
  if (invalid) {
    await exec(
      `update whatsapp_message set resolved_at = now()
        where business_id = $1 and status = 'failed' and resolved_at is null`,
      [businessId],
    );
  }
  return storeWhatsApp(businessId);
}

/**
 * "Edit WhatsApp number": a marketing-only number for the store, or null to go back to its own.
 * The store's own number is its web address and stays locked. A new recipient clears "invalid",
 * which was about the old one.
 */
export async function setWhatsAppPhone(businessId: string, phone: string | null) {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (digits) {
    const problem = recipientProblem(digits, whatsappCountryCodes);
    if (problem === 'invalid') {
      throw Errors.validation('That is not a valid phone number. Include the country code, e.g. 91 98765 43210.');
    }
    if (problem === 'other_country') {
      throw Errors.validation(`WhatsApp messages only go to numbers starting ${whatsappCountryCodes.map((c) => `+${c}`).join(' or ')}.`);
    }
  }
  const n = await exec('update business set whatsapp_phone = $2, whatsapp_invalid = false where id = $1', [
    businessId,
    digits || null,
  ]);
  if (!n) throw Errors.notFound('Store not found');
  return storeWhatsApp(businessId);
}
