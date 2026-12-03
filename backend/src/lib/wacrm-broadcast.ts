/**
 * Pure pieces of WACRM broadcasts (docs/wacrm.md "Broadcasts"), kept free of the database so they
 * are unit-testable: the CRM's audience and variable shapes, its per-contact variable resolution,
 * and how a WhatsApp Messaging batch and message status read in the CRM's words.
 */
import { param } from './whatsapp-copy';

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

/** The CRM's AudienceConfig, without the CSV type: contacts are stores, never typed-in numbers. */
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
}

export interface VariableMapping {
  type: 'static' | 'field' | 'custom_field';
  value: string;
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
}

/**
 * The "Store Details" the wizard offers for a placeholder (its second source type, `field`), read
 * from the store when the broadcast is sent: company = the store's name, phone = its WhatsApp number,
 * then its city, area, page link and Google review link. Added 2026-12-03 so a broadcast uses the
 * store's own data without retyping it into custom fields, which are typed by hand per store. The
 * admin panel's step3-personalize.tsx `storeDetailFields` must list the same keys.
 */
export const STORE_DETAIL_FIELDS = ['company', 'phone', 'city', 'area', 'page_url', 'review_url'] as const;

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
 * (missing → '').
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
