import type { StoreField, WhatsAppTemplateDef } from '../config/whatsapp-templates';
import { smsDateTime } from './sms-copy';
import { isSmsCountryAllowed } from './sms-country';
import { param } from './whatsapp-copy';

/**
 * Turns a WhatsApp Messaging template (config/whatsapp-templates.ts) plus one store into exactly
 * what Meta is sent, and into the preview the admin panel shows (docs/whatsapp-marketing.md).
 * Pure: no env, no database. The caller passes PUBLIC_WEB_URL and the allowed country codes.
 */

/** The store fields a template can use, as read from `business`. */
export interface MarketingStore {
  id: string;
  name: string | null;
  area: string | null;
  city: string | null;
  category: string | null;
  /** business.phone_full: the store's web address, digits. */
  phoneFull: string | null;
  /** business.whatsapp_phone: the marketing-only override, digits. */
  whatsappPhone: string | null;
  /** business.timezone (the caller fills the platform default): the clock send.date / send.time read. */
  timezone?: string | null;
}

/** Sent as ?src= on every store link, so a visit can be traced back to the template that sent it. */
export function sourceTag(templateName: string): string {
  return `wa_${templateName}`;
}

/** `<phone>?src=wa_<template>`: the store page's path. The store page lives at /<phone_full>. */
export function storePagePath(store: Pick<MarketingStore, 'phoneFull'>, templateName: string): string {
  const query = `?src=${encodeURIComponent(sourceTag(templateName))}`;
  return store.phoneFull ? `${store.phoneFull}${query}` : query;
}

/** The store's public page, e.g. https://www.tejotime.com/919876543210?src=wa_store_intro. */
export function storePageUrl(store: Pick<MarketingStore, 'phoneFull'>, templateName: string, publicWebUrl: string): string {
  return `${publicWebUrl.replace(/\/+$/, '')}/${storePagePath(store, templateName)}`;
}

/** "+91 98765 43210" for an Indian number, "+<digits>" otherwise. */
export function displayPhone(digits: string | null | undefined): string {
  const d = (digits ?? '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('91') && d.length === 12) return `+91 ${d.slice(2, 7)} ${d.slice(7)}`;
  return `+${d}`;
}

/** The number a store's marketing goes to: the override when set, else its own number. Digits. */
export function recipientDigits(store: Pick<MarketingStore, 'phoneFull' | 'whatsappPhone'>): string {
  return (store.whatsappPhone || store.phoneFull || '').replace(/\D/g, '');
}

export type RecipientProblem = 'invalid' | 'other_country';

/**
 * Can this store's number be messaged at all, judged from the number alone?
 *   invalid        — no number, a length no phone number has, or a +91 number that isn't 10 digits
 *   other_country  — not in WHATSAPP_COUNTRY_CODES (e.g. a US store; demo stores land here too)
 * Whether the number is actually ON WhatsApp only Meta knows; that comes back as error 131026.
 */
export function recipientProblem(digits: string, countryCodes: readonly string[]): RecipientProblem | null {
  if (!/^\d{8,15}$/.test(digits)) return 'invalid';
  if (!isSmsCountryAllowed(`+${digits}`, countryCodes)) return 'other_country';
  if (digits.startsWith('91') && digits.length !== 12) return 'invalid';
  return null;
}

/**
 * One body variable's value for a store. Never blank and never multi-line (Meta refuses both).
 * `now` is when the message is prepared: what send.date / send.time show, on the store's clock.
 */
export function fieldValue(
  field: StoreField,
  store: MarketingStore,
  templateName: string,
  publicWebUrl: string,
  now: Date = new Date(),
): string {
  switch (field) {
    case 'send.date':
      return param(smsDateTime(now, store.timezone || 'UTC').date, '-');
    case 'send.time':
      return param(smsDateTime(now, store.timezone || 'UTC').time, '-');
    case 'store.name':
      return param(store.name, 'there');
    case 'store.area':
      return param(store.area, param(store.city, 'your area'));
    case 'store.city':
      return param(store.city, 'your city');
    case 'store.category':
      return param(store.category, 'business');
    case 'store.pageUrl':
      return param(storePageUrl(store, templateName, publicWebUrl), '-');
    case 'store.phone':
      return param(displayPhone(recipientDigits(store)), '-');
  }
}

/** A Graph API template component, as sent in `template.components`. */
export type TemplateComponent = Record<string, unknown>;

export interface RenderedButton {
  type: 'url' | 'quick_reply';
  text: string;
  /** For a URL button: the address the store lands on. */
  url?: string;
}

export interface RenderedTemplate {
  /** Body variables in {{1}}..{{n}} order. */
  params: string[];
  /** The body with its variables filled — what the store reads. */
  body: string;
  header: { type: 'image' | 'video'; url: string } | null;
  footer: string | null;
  buttons: RenderedButton[];
  /** Exactly what goes to Meta as `template.components`. */
  components: TemplateComponent[];
}

export function renderTemplate(
  def: WhatsAppTemplateDef,
  store: MarketingStore,
  publicWebUrl: string,
  now: Date = new Date(),
): RenderedTemplate {
  const params = def.variables.map((field) => fieldValue(field, store, def.name, publicWebUrl, now));
  const body = def.bodyPreview.replace(/\{\{(\d+)\}\}/g, (whole, n: string) => params[Number(n) - 1] ?? whole);
  const pagePath = storePagePath(store, def.name);

  const components: TemplateComponent[] = [];
  if (def.headerMedia) {
    const { type, url } = def.headerMedia;
    components.push({ type: 'header', parameters: [{ type, [type]: { link: url } }] });
  }
  if (params.length > 0) {
    components.push({ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) });
  }

  const buttons: RenderedButton[] = [];
  (def.buttons ?? []).forEach((b, index) => {
    if (b.type === 'url') {
      const dynamic = b.url.endsWith('{{1}}');
      buttons.push({ type: 'url', text: b.text, url: dynamic ? b.url.replace('{{1}}', pagePath) : b.url });
      // A static URL button takes no parameter; sending one for it makes Meta refuse the message.
      if (dynamic) {
        components.push({ type: 'button', sub_type: 'url', index: String(index), parameters: [{ type: 'text', text: pagePath }] });
      }
    } else {
      buttons.push({ type: 'quick_reply', text: b.text });
      // The payload is what the webhook reads, whatever language the button's label is in.
      components.push({
        type: 'button',
        sub_type: 'quick_reply',
        index: String(index),
        parameters: [{ type: 'payload', payload: b.payload }],
      });
    }
  });

  return { params, body, header: def.headerMedia ?? null, footer: def.footer ?? null, buttons, components };
}

/** The made-up store the Templates tab fills its previews with. */
export const SAMPLE_STORE: MarketingStore = {
  id: 'sample',
  name: 'Sharp Cuts Salon',
  area: 'Navrangpura',
  city: 'Ahmedabad',
  category: 'Salon & Barber',
  phoneFull: '919876543210',
  whatsappPhone: null,
  timezone: 'Asia/Kolkata',
};

/** recipients × rate, plus GST, in rupees rounded to the paisa. Display only. */
export function estimateCost(recipients: number, rateInr: number, gstPercent: number) {
  const subtotal = recipients * rateInr;
  const gst = (subtotal * gstPercent) / 100;
  const round = (n: number) => Math.round(n * 100) / 100;
  return { recipients, rateInr, gstPercent, subtotalInr: round(subtotal), gstInr: round(gst), totalInr: round(subtotal + gst) };
}
