/**
 * Pure pieces of WACRM broadcasts (docs/wacrm.md "Broadcasts"), kept free of the database so they
 * are unit-testable: the CRM's audience and variable shapes, its per-contact variable resolution,
 * and how a WhatsApp Messaging batch and message status read in the CRM's words.
 */
import { param } from './whatsapp-copy';

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

/**
 * The CRM's AudienceConfig, without the CSV type: contacts are stores. Numbers that are not stores
 * come in `typedNumbers` instead (2026-12-10), and are never imported as contacts.
 */
export interface AudienceConfig {
  type: 'all' | 'tags' | 'custom_field';
  tagIds?: string[];
  customField?: { fieldId: string; operator: CustomFieldOperator; value: string };
  excludeTagIds?: string[];
  /**
   * Only these stores (2026-12-03): the wizard's store list under "All Contacts", where the admin
   * ticks or unticks stores. Absent means every store the rest of the audience matches; an empty
   * list means none. A saved draft keeps the list, so it later goes to those stores only (a store
   * added since is not in it), still minus WhatsApp Messaging's exclusions.
   */
  contactIds?: string[];
  /**
   * Numbers typed into the wizard (2026-12-10), as typed: the server normalises them
   * (normalizeTypedNumber). One that is a store's WhatsApp number is sent as that store; the rest
   * go to `wacrm_prospect`s. Kept as typed in a saved draft.
   */
  typedNumbers?: string[];
}

export interface VariableMapping {
  type: 'static' | 'field' | 'custom_field';
  value: string;
  /**
   * What a typed number (no store behind it) gets for a `field` or `custom_field` placeholder,
   * e.g. "there" for "Hi {{1}}". See needsTypedFallback.
   */
  fallback?: string;
}

export interface VariableContact {
  name: string;
  phone: string;
  email: string | null;
  company: string | null;
  /** The store's own details, read from `business` when the broadcast is sent. */
  city?: string | null;
  area?: string | null;
  category?: string | null;
  /** The store's public page with ?src=wa_<template> (lib/whatsapp-marketing-render.ts storePageUrl). */
  pageUrl?: string | null;
  /**
   * The store's Google review link: its own `google_review_url`, else the review short link
   * `<PUBLIC_WEB_URL>/<phone>/r` (the caller decides; broadcasts.service.ts renderMessages).
   */
  reviewUrl?: string | null;
  /**
   * The store's own number, digits (`business.phone_full`, never the WhatsApp override): the part
   * after the slash in its page link. It is what a URL button's {{1}} takes when the template's link
   * is `https://www.tejotime.com/{{1}}` (client, 2026-12-24): Meta appends the value to the fixed
   * part, so the whole page link would double the address.
   */
  storeNumber?: string | null;
  /** A typed number, not a store: its placeholders come from each mapping's `fallback`. */
  typed?: boolean;
}

/**
 * The store details a typed number can still fill without a fallback: its own number, and the
 * stand-ins Meta-safe values city, area and category already have ("your city", ...).
 */
const TYPED_SAFE_FIELDS: ReadonlySet<string> = new Set(['phone', 'city', 'area', 'category']);

/**
 * Does this placeholder need a value for typed numbers? A static value is the same for everyone;
 * a store detail other than the number (the name, page link, review link...) or a custom field has
 * nothing behind a typed number. The admin panel's step3-personalize.tsx mirrors this rule.
 */
export function needsTypedFallback(v: VariableMapping): boolean {
  if (v.type === 'static') return false;
  if (v.type === 'field') return !TYPED_SAFE_FIELDS.has(v.value);
  return true;
}

/**
 * A typed number as the digits WhatsApp is sent to, before it is judged (recipientProblem):
 * separators and a "+" are dropped, an international "00" prefix and a trunk "0" before a
 * 10-digit number are removed, and a bare 10-digit number is given `defaultCountryCode` (India's 91
 * by default: WHATSAPP_COUNTRY_CODES). "98765 43210", "+91 98765-43210" and "09876543210" are all
 * 919876543210. A number with no digits at all is ''.
 */
export function normalizeTypedNumber(raw: string, defaultCountryCode = '91'): string {
  let d = raw.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = `${defaultCountryCode}${d}`;
  return d;
}

/**
 * The "Store Details" the wizard offers for a placeholder (its second source type, `field`), read
 * from the store when the broadcast is sent: company = the store's name, phone = its WhatsApp number,
 * then its city, area, page link and Google review link. Added 2026-12-03 so a broadcast uses the
 * store's own data without retyping it into custom fields, which are typed by hand per store. The
 * admin panel's step3-personalize.tsx `storeDetailFields` must list the same keys.
 * `store_number` (2026-12-24) is the number alone, for a URL button whose link ends in {{1}}.
 */
export const STORE_DETAIL_FIELDS = ['company', 'phone', 'city', 'area', 'page_url', 'review_url', 'store_number'] as const;

/**
 * Keys no longer offered but still accepted, so a draft saved with one still sends (client,
 * 2026-12-03):
 *   name      the CRM's contact name: the owner login's name, which Create store fills with the
 *             placeholder "<store> Owner" and nothing ever edits. Since that " Owner" is dropped
 *             (contacts.service storeContactName) it is usually just the store's name
 *   email     the owner's email, which Create store never asks for
 *   category  removed from the list at the client's request
 */
export const LEGACY_DETAIL_FIELDS = ['name', 'email', 'category'] as const;

/** Keys are typically "1","2",…: a numeric-aware sort keeps {{1}} before {{10}} (the CRM's rule). */
export function variableKeys(variables: Record<string, VariableMapping>): string[] {
  return Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });
}

/**
 * One contact's body values — the CRM's `resolveVariables`: a static value as typed, a contact
 * field from the store's contact card, a custom field from the values stored about that store
 * (missing → ''). A typed number (`contact.typed`) has no store: its number fills `phone`, and
 * every other field or custom field takes the mapping's `fallback` (city, area and category fall
 * back further to their usual stand-ins).
 *
 * `order` is the template body's own placeholder order (extractTemplateVariables), which is what
 * the send builder pairs values with. The CRM sorted the mapping's keys instead, which is the same
 * for {{1}}, {{2}}… but not for named placeholders ({{name}} before {{city}} in the body would be
 * sent the other way round). Without `order`, the CRM's sort is kept.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: VariableContact,
  customValues?: Map<string, string>,
  order?: string[],
): string[] {
  return (order ?? variableKeys(variables)).map((key) => {
    const v = variables[key];
    if (!v) return '';
    if (v.type === 'static') return v.value;
    if (contact.typed) {
      const fallback = (v.fallback ?? '').replace(/\s+/g, ' ').trim();
      if (v.type === 'field' && v.value === 'phone') return contact.phone;
      if (v.type === 'field' && v.value === 'city') return param(fallback, 'your city');
      if (v.type === 'field' && v.value === 'area') return param(fallback, 'your area');
      if (v.type === 'field' && v.value === 'category') return param(fallback, 'business');
      return fallback;
    }
    if (v.type === 'field') {
      const fields: Record<string, string | null | undefined> = {
        name: contact.name,
        phone: contact.phone,
        // Only reachable from an old draft (LEGACY_DETAIL_FIELDS). Stores have no owner email, and
        // Meta refuses an empty value, so the store's name stands in rather than failing the message.
        email: contact.email?.trim() || contact.company,
        company: contact.company,
        // Never blank, like WhatsApp Messaging's store fields: Meta refuses a template value that
        // is empty, and a store with no area still has a city.
        city: param(contact.city, 'your city'),
        area: param(contact.area, param(contact.city, 'your area')),
        category: param(contact.category, 'business'),
        page_url: contact.pageUrl ?? '',
        review_url: contact.reviewUrl ?? '',
        store_number: contact.storeNumber ?? '',
      };
      return fields[v.value] ?? '';
    }
    return customValues?.get(v.value) ?? '';
  });
}

export type BatchStatus = 'draft' | 'scheduled' | 'sending' | 'completed' | 'cancelled';
export type BroadcastStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'failed' | 'cancelled';

/**
 * A batch's status in the CRM's words. A finished batch is 'sent', or 'failed' when every message
 * failed (the CRM's rule); 'cancelled' is new — the CRM could not stop a broadcast.
 */
export function broadcastStatus(status: BatchStatus, counts: { total: number; failed: number }): BroadcastStatus {
  if (status === 'completed') return counts.total > 0 && counts.failed >= counts.total ? 'failed' : 'sent';
  return status;
}

export type RecipientStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'replied' | 'failed' | 'skipped' | 'cancelled';

/** A `whatsapp_message` status as a broadcast recipient's: queued and sending are both 'pending'. */
export function recipientStatus(status: string): RecipientStatus {
  if (status === 'queued' || status === 'sending') return 'pending';
  return status as RecipientStatus;
}
