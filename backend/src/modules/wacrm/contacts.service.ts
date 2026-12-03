import { many, one } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { DEMO_STORES } from '../../domain/demo-stores';
import { tagDto } from './catalog.service';
import { WACRM_ACCOUNT_ID } from './session.service';

/**
 * WACRM contacts ARE TejoTime's stores (docs/wacrm.md, client 2026-12-02). Nothing here writes: a
 * contact is built when read from the store and its main owner's login.
 *
 *   name      the super owner's app_user.name without its " Owner" ending (see storeContactName),
 *             the store's name when that leaves nothing
 *   company   business.name
 *   phone     the store's WhatsApp number: whatsapp_phone, else phone_full
 *   email     the super owner's app_user.email
 *
 * Demo stores are never contacts (stores.ts assertContact answers 404 for one).
 */

const DEMO_PHONES = DEMO_STORES.map((s) => s.phone);

/** The contact query, before WHERE: every non-demo store with its main owner. */
const CONTACT_FROM = `
  from business b
  left join app_user u on u.business_id = b.id and u.is_super_owner
 where not (coalesce(b.phone_full, '') = any($1::text[]))
   and coalesce(b.slug, '') <> 'demo-store'`;

const CONTACT_COLUMNS = `
  b.id, b.name as company, b.slug, b.city, b.area, b.category, b.logo_url, b.is_active, b.created_at, b.updated_at,
  b.phone_full, b.whatsapp_phone, b.whatsapp_opted_out, b.whatsapp_invalid, b.whatsapp_interested, b.last_whatsapp_at,
  b.google_review_url,
  coalesce(nullif(b.whatsapp_phone, ''), b.phone_full) as wa_number,
  u.name as owner_name, u.email as owner_email`;

export interface ContactRow {
  id: string;
  company: string | null;
  slug: string | null;
  city: string | null;
  area: string | null;
  category: string | null;
  logo_url: string | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  phone_full: string | null;
  whatsapp_phone: string | null;
  whatsapp_opted_out: boolean;
  whatsapp_invalid: boolean;
  whatsapp_interested: boolean;
  last_whatsapp_at: Date | null;
  google_review_url: string | null;
  wa_number: string | null;
  owner_name: string | null;
  owner_email: string | null;
}

/**
 * The name a store goes by everywhere in WACRM (inbox, chat header, broadcasts, dashboard,
 * notifications). Create store saves the main owner's login as "<store> Owner" and nothing edits it,
 * so the raw name read "Sharp Cut Owner" on every screen (client 2026-12-03: drop the "Owner").
 * Only a trailing " Owner" word goes: "Owner Studio" and "Ravi Owner Kumar" stay as they are, and a
 * name that is nothing but "Owner" falls back to the store's name. dashboard.service.ts CONTACT_NAME
 * is the same rule in SQL; change the two together.
 */
export function storeContactName(ownerName: string | null | undefined, storeName: string | null | undefined): string {
  const name = (ownerName ?? '').replace(/\s*\bowner\s*$/i, '').trim();
  return name || storeName?.trim() || '';
}

/** The CRM's Contact, plus `store` (what WACRM shows about the store, read-only). */
export function contactDto(r: ContactRow, tags?: ReturnType<typeof tagDto>[]) {
  const digits = (r.wa_number ?? '').replace(/\D/g, '');
  return {
    id: r.id,
    user_id: '',
    account_id: WACRM_ACCOUNT_ID,
    phone: digits ? `+${digits}` : '',
    phone_normalized: digits,
    wa_user_id: null,
    wa_parent_user_id: null,
    wa_username: null,
    name: storeContactName(r.owner_name, r.company),
    email: r.owner_email ?? undefined,
    company: r.company ?? undefined,
    avatar_url: r.logo_url ?? undefined,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    ...(tags ? { tags } : {}),
    store: {
      slug: r.slug,
      city: r.city,
      area: r.area,
      category: r.category,
      active: r.is_active,
      phone: r.phone_full,
      whatsapp_phone: r.whatsapp_phone || null,
      opted_out: r.whatsapp_opted_out,
      invalid: r.whatsapp_invalid,
      interested: r.whatsapp_interested,
      last_whatsapp_at: r.last_whatsapp_at ? r.last_whatsapp_at.toISOString() : null,
      /** The store's Google "write a review" link, when the owner or admin set one. */
      google_review_url: r.google_review_url || null,
    },
  };
}

export type ContactDto = ReturnType<typeof contactDto>;

/** `%`, `_` and `\` typed into the search are letters, not LIKE wildcards. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The tags of each listed store, keyed by business id. */
async function tagsFor(ids: string[]): Promise<Map<string, ReturnType<typeof tagDto>[]>> {
  const out = new Map<string, ReturnType<typeof tagDto>[]>();
  if (ids.length === 0) return out;
  const rows = await many<{ business_id: string; id: string; name: string; color: string; created_by: string | null; created_at: Date }>(
    `select bt.business_id, t.id, t.name, t.color, t.created_by, t.created_at
       from wacrm_business_tag bt join wacrm_tag t on t.id = bt.tag_id
      where bt.business_id = any($1::uuid[])
      order by lower(t.name)`,
    [ids],
  );
  for (const r of rows) {
    const list = out.get(r.business_id) ?? [];
    list.push(tagDto(r));
    out.set(r.business_id, list);
  }
  return out;
}

export interface ContactQuery {
  search?: string;
  /** Stores with ANY of these tags (the CRM's filter_contacts_by_tags). */
  tagIds?: string[];
  /** Exactly these stores (the inbox, notifications and deal pickers look contacts up by id). */
  ids?: string[];
  page?: number;
  pageSize?: number;
}

/**
 * One page of contacts, newest store first, with each one's tags and the total. Search matches the
 * owner's name, the store's name, the email, and (for a search that is a number) the number's digits.
 */
export async function listContacts(q: ContactQuery) {
  const pageSize = Math.min(Math.max(q.pageSize ?? 25, 1), 200);
  const page = Math.max(q.page ?? 1, 1);
  const params: unknown[] = [DEMO_PHONES];
  const where: string[] = [];

  const search = q.search?.trim();
  if (search) {
    params.push(likePattern(search));
    const text = `$${params.length}`;
    const conditions = [`u.name ilike ${text}`, `b.name ilike ${text}`, `u.email ilike ${text}`];
    // Only a search that IS a number ("+91 98765", "98765-43210") is matched against the digits:
    // taking the digits out of any text would make "Salon 24" match every number containing 24.
    const digits = /^[\d\s()+.-]+$/.test(search) ? search.replace(/\D/g, '') : '';
    if (digits.length >= 3) {
      params.push(`%${digits}%`);
      conditions.push(`coalesce(nullif(b.whatsapp_phone, ''), b.phone_full) like $${params.length}`);
    }
    where.push(`(${conditions.join(' or ')})`);
  }
  if (q.tagIds?.length) {
    params.push(q.tagIds);
    where.push(`exists (select 1 from wacrm_business_tag bt where bt.business_id = b.id and bt.tag_id = any($${params.length}::uuid[]))`);
  }
  if (q.ids) {
    params.push(q.ids);
    where.push(`b.id = any($${params.length}::uuid[])`);
  }
  const filter = where.length ? ` and ${where.join(' and ')}` : '';

  const total = Number((await one<{ n: string }>(`select count(*)::text as n ${CONTACT_FROM}${filter}`, params))?.n ?? 0);
  const rows = await many<ContactRow>(
    `select ${CONTACT_COLUMNS} ${CONTACT_FROM}${filter}
      order by b.created_at desc, b.id
      limit ${pageSize} offset ${(page - 1) * pageSize}`,
    params,
  );
  const tags = await tagsFor(rows.map((r) => r.id));
  return { contacts: rows.map((r) => contactDto(r, tags.get(r.id) ?? [])), total, page, pageSize };
}

/** One contact with its tags; 404 for a demo store or an unknown id. */
export async function getContact(id: string) {
  const row = await one<ContactRow>(`select ${CONTACT_COLUMNS} ${CONTACT_FROM} and b.id = $2`, [DEMO_PHONES, id]);
  if (!row) throw Errors.notFound('Contact not found');
  const tags = await tagsFor([id]);
  return { contact: contactDto(row, tags.get(id) ?? []) };
}

/** Contacts by id, for the conversation list and other screens that already hold the ids. */
export async function contactsByIds(ids: string[]): Promise<Map<string, ContactDto>> {
  const out = new Map<string, ContactDto>();
  if (ids.length === 0) return out;
  const rows = await many<ContactRow>(`select ${CONTACT_COLUMNS} ${CONTACT_FROM} and b.id = any($2::uuid[])`, [DEMO_PHONES, ids]);
  const tags = await tagsFor(rows.map((r) => r.id));
  for (const r of rows) out.set(r.id, contactDto(r, tags.get(r.id) ?? []));
  return out;
}

export { CONTACT_COLUMNS, CONTACT_FROM, DEMO_PHONES };
