import { env, whatsappCountryCodes } from '../../config/env';
import { many } from '../../db/pool';
import { isDemoStorePhone } from '../../domain/demo-stores';
import { recipientDigits, recipientProblem, type MarketingStore } from '../../lib/whatsapp-marketing-render';

/**
 * Who can be sent a template, decided once for every sender of templates to stores: WhatsApp
 * Messaging (marketing.service.ts) and WACRM broadcasts (modules/wacrm/broadcasts.service.ts).
 * Two copies of these rules would drift, and a store that said Stop in one place must be left out
 * in the other too.
 *
 * A demo store, an opted-out store, a number marked invalid, a number that isn't a phone number or
 * isn't in WHATSAPP_COUNTRY_CODES, and every store after the first that shares a number are left
 * out, each with one reason.
 */

/** Why a store is left out. Checked in this order, so each store has one reason. */
export type ExclusionReason = 'demo' | 'opted_out' | 'invalid' | 'other_country' | 'duplicate';
export const EXCLUSION_REASONS: readonly ExclusionReason[] = ['opted_out', 'invalid', 'other_country', 'duplicate', 'demo'];

export interface StoreRow {
  id: string;
  name: string | null;
  slug: string | null;
  category: string | null;
  area: string | null;
  city: string | null;
  phone_full: string | null;
  whatsapp_phone: string | null;
  timezone: string | null;
  is_active: boolean;
  created_at: Date;
  whatsapp_opted_out: boolean;
  whatsapp_invalid: boolean;
  whatsapp_interested: boolean;
  last_whatsapp_at: Date | null;
  last_status: string | null;
  last_message_at: Date | null;
  last_template: string | null;
}

/** Every store with its last template message (`lm`); callers write the WHERE. */
export const STORE_SELECT = `
  select b.id, b.name, b.slug, b.category, b.area, b.city, b.phone_full, b.whatsapp_phone, b.timezone, b.is_active,
         b.created_at, b.whatsapp_opted_out, b.whatsapp_invalid, b.whatsapp_interested, b.last_whatsapp_at,
         lm.status as last_status, lm.at as last_message_at, lm.template_name as last_template
    from business b
    left join lateral (
      select m.status, coalesce(m.replied_at, m.read_at, m.delivered_at, m.failed_at, m.sent_at, m.created_at) as at,
             m.template_name
        from whatsapp_message m
       where m.business_id = b.id and m.status not in ('cancelled', 'skipped')
       order by m.created_at desc
       limit 1
    ) lm on true`;

export function toStore(
  r: Pick<StoreRow, 'id' | 'name' | 'area' | 'city' | 'category' | 'phone_full' | 'whatsapp_phone' | 'timezone'>,
): MarketingStore {
  return {
    id: r.id,
    name: r.name,
    area: r.area,
    city: r.city,
    category: r.category,
    phoneFull: r.phone_full,
    whatsappPhone: r.whatsapp_phone,
    // send.date / send.time are on the store's clock, like its customers' messages.
    timezone: r.timezone || env.DEFAULT_TIMEZONE,
  };
}

/** The homepage demo stores and the /demo-store example are TejoTime's own showcase. */
export function isDemoStore(r: Pick<StoreRow, 'phone_full' | 'slug'>): boolean {
  return isDemoStorePhone(r.phone_full) || r.slug === 'demo-store';
}

/** The reason a store can't be messaged, judged on the store alone (duplicates come after). */
export function storeExclusion(r: StoreRow): ExclusionReason | null {
  if (isDemoStore(r)) return 'demo';
  if (r.whatsapp_opted_out) return 'opted_out';
  if (r.whatsapp_invalid) return 'invalid';
  return recipientProblem(recipientDigits(toStore(r)), whatsappCountryCodes);
}

export interface Judged {
  row: StoreRow;
  phone: string;
  exclusion: ExclusionReason | null;
}

/**
 * Judges every store, then keeps one store per number — the oldest — and marks the rest
 * `duplicate`, so a number shared by two stores gets one message, not two.
 */
export function judge(rows: StoreRow[]): Judged[] {
  const items: Judged[] = rows.map((row) => ({ row, phone: recipientDigits(toStore(row)), exclusion: storeExclusion(row) }));
  const keeper = new Map<string, StoreRow>();
  for (const it of items) {
    if (it.exclusion) continue;
    const kept = keeper.get(it.phone);
    const older =
      !kept ||
      it.row.created_at.getTime() < kept.created_at.getTime() ||
      (it.row.created_at.getTime() === kept.created_at.getTime() && it.row.id < kept.id);
    if (older) keeper.set(it.phone, it.row);
  }
  for (const it of items) {
    if (!it.exclusion && keeper.get(it.phone)?.id !== it.row.id) it.exclusion = 'duplicate';
  }
  return items;
}

export function countExclusions(items: Judged[]): Record<ExclusionReason, number> {
  const counts: Record<ExclusionReason, number> = { opted_out: 0, invalid: 0, other_country: 0, duplicate: 0, demo: 0 };
  for (const it of items) if (it.exclusion) counts[it.exclusion] += 1;
  return counts;
}

export async function storesByIds(ids: string[]): Promise<StoreRow[]> {
  if (ids.length === 0) return [];
  return many<StoreRow>(`${STORE_SELECT} where b.id = any($1::uuid[]) order by b.created_at desc, b.id`, [ids]);
}
