import { z } from 'zod';
import { isoDateSchema } from '../../lib/report-window';

/**
 * The Send tab's store filters (docs/whatsapp-marketing.md), turned into SQL. All of them combine
 * (AND). The same string-valued shape arrives as the GET /stores query string AND as the `filters`
 * object of POST /audience and POST /batches, which is what makes "Select all" mean every store
 * matching the filters, re-run on the server, rather than the rows the browser happened to hold.
 *
 * "Messaged" counts any message we tried to send (failed included), but not one that was cancelled
 * or skipped before it went out.
 */

export const MESSAGE_STATUSES = ['queued', 'sending', 'sent', 'delivered', 'read', 'replied', 'failed', 'skipped', 'cancelled'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Statuses a "last message status" filter can ask for. */
export const LAST_STATUS_FILTERS = ['sent', 'delivered', 'read', 'replied', 'failed'] as const;

/** A blank form field ('') is no filter. */
const blank = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const opt = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(blank, schema.optional());

export const storeFiltersSchema = z.object({
  /** Name or phone, partial. */
  q: opt(z.string().trim().max(80)),
  /**
   * The store's own country, as its calling code ("91", "+1"), which is how business.country_code
   * stores it. A store messaged on a WhatsApp number from elsewhere still counts as its own country.
   */
  country: opt(
    z
      .string()
      .trim()
      .regex(/^\+?\d{1,4}$/, 'A country calling code, e.g. 91')
      .transform((v) => v.replace(/^\+/, '')),
  ),
  city: opt(z.string().trim().max(80)),
  area: opt(z.string().trim().max(120)),
  category: opt(z.string().trim().max(80)),
  active: opt(z.enum(['true', 'false'])),
  createdFrom: opt(isoDateSchema),
  createdTo: opt(isoDateSchema),
  /** 'never' = no message ever; 'notInDays' = none in the last `days` days. */
  messaged: opt(z.enum(['never', 'notInDays'])),
  days: opt(z.coerce.number().int().min(1).max(3650)),
  /** The template "already received this template" is about (the one chosen in step 1). */
  template: opt(z.string().trim().max(512)),
  receivedTemplate: opt(z.enum(['include', 'exclude'])),
  /** Comma-separated in a query string, an array in a body. */
  lastStatus: z.preprocess(
    (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : blank(v)),
    z.array(z.enum(LAST_STATUS_FILTERS)).max(LAST_STATUS_FILTERS.length).optional(),
  ),
});

export type StoreFilters = z.infer<typeof storeFiltersSchema>;

/** A message that counts as "sent to the store" for the filters below. */
const COUNTED = `m.status not in ('cancelled', 'skipped')`;
/** A message the store actually got. */
const RECEIVED = `m.status in ('sent', 'delivered', 'read', 'replied')`;

/**
 * The WHERE clause for these filters, over `business b` and the lateral last message `lm`
 * (marketing.service.ts STORE_SELECT). Parameterised from `$${startIndex}`.
 *
 * Date filters are calendar days in `timezone` (the platform's DEFAULT_TIMEZONE): "created on
 * 1 Dec" means the store's created_at fell on 1 Dec in India, not in UTC.
 */
export function buildStoreFilterSql(
  f: StoreFilters,
  timezone: string,
  startIndex = 1,
): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const p = (value: unknown) => {
    params.push(value);
    return `$${startIndex + params.length - 1}`;
  };

  if (f.q) {
    const like = p(`%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const digits = f.q.replace(/\D/g, '');
    if (digits.length >= 3) {
      const phone = p(`%${digits}%`);
      clauses.push(`(b.name ilike ${like} or b.phone_full like ${phone} or b.whatsapp_phone like ${phone})`);
    } else {
      clauses.push(`b.name ilike ${like}`);
    }
  }
  if (f.country) clauses.push(`b.country_code = ${p(f.country)}`);
  if (f.city) clauses.push(`b.city = ${p(f.city)}`);
  if (f.area) clauses.push(`b.area = ${p(f.area)}`);
  if (f.category) clauses.push(`b.category = ${p(f.category)}`);
  if (f.active) clauses.push(`b.is_active = ${p(f.active === 'true')}`);
  if (f.createdFrom) {
    clauses.push(`b.created_at >= (${p(f.createdFrom)}::date)::timestamp at time zone ${p(timezone)}`);
  }
  if (f.createdTo) {
    clauses.push(`b.created_at < (${p(f.createdTo)}::date + 1)::timestamp at time zone ${p(timezone)}`);
  }
  if (f.messaged === 'never') {
    clauses.push(`not exists (select 1 from whatsapp_message m where m.business_id = b.id and ${COUNTED})`);
  } else if (f.messaged === 'notInDays' && f.days) {
    clauses.push(
      `not exists (select 1 from whatsapp_message m where m.business_id = b.id and ${COUNTED}
         and coalesce(m.sent_at, m.created_at) >= now() - make_interval(days => ${p(f.days)}))`,
    );
  }
  if (f.receivedTemplate && f.template) {
    const received = `exists (select 1 from whatsapp_message m where m.business_id = b.id and ${RECEIVED} and m.template_name = ${p(f.template)})`;
    clauses.push(f.receivedTemplate === 'include' ? received : `not ${received}`);
  }
  if (f.lastStatus && f.lastStatus.length > 0) {
    clauses.push(`lm.status = any(${p(f.lastStatus)}::text[])`);
  }

  return { where: clauses.length ? clauses.join(' and ') : 'true', params };
}
