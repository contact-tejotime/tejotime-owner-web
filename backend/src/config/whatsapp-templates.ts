/**
 * WhatsApp Messaging templates — the platform owner's messages TO STORES, sent from the admin panel
 * (docs/whatsapp-marketing.md). Customers' booking messages are NOT here: those are the three
 * env-named templates in integrations/whatsapp.ts (docs/whatsapp-india.md).
 *
 * HOW TO ADD A TEMPLATE
 *   1. Get it approved in Meta WhatsApp Manager first.
 *   2. Add one entry to WHATSAPP_TEMPLATES below. `name` and `language` must be EXACTLY the approved
 *      ones, `bodyPreview` the approved body with its {{1}}..{{n}}, and `variables[n-1]` says which
 *      store field fills {{n}}. Buttons must be listed in the order they were approved.
 *   3. That is all. The admin panel's Templates and Send tabs read this list from the API; nothing
 *      else needs changing. `npm test` (whatsapp-templates.test.ts) checks every entry is consistent.
 *
 * Getting it wrong is not silent: Meta refuses a message whose name, language, variable count or
 * buttons don't match the approved template (error 132000 / 132001), and it shows on the Failed tab.
 *
 * Keep this file import-free: the unit test and the admin API both read it.
 */

export type WhatsAppTemplateLanguage = 'gu' | 'en' | 'hi';
export type WhatsAppTemplateCategory = 'marketing' | 'utility';

/**
 * What can fill a body variable. Every value is per store and is never blank (Meta rejects an empty
 * variable): a missing area falls back to the city, then "your area", and so on
 * (lib/whatsapp-marketing-render.ts).
 *
 *   store.name      the store's name
 *   store.area      its neighbourhood (falls back to the city)
 *   store.city      its city
 *   store.category  its category, e.g. "Salon & Barber"
 *   store.pageUrl   its public page, https://www.tejotime.com/<store phone>?src=wa_<template name>
 *   store.phone     the number the message goes to, e.g. +91 98765 43210
 *   send.date       the day the message is prepared, on the store's clock, e.g. "Dec 1"
 *   send.time       the time it is prepared, on the store's clock, e.g. "1:15 PM"
 *
 * send.date / send.time are the moment "Send" (or "Send test") is pressed, the same for every store
 * in a batch. They exist for templates written around a date and time (the booking confirmation
 * below), in the same "Dec 1" / "1:15 PM" style as the customer messages.
 */
export type StoreField =
  | 'store.name'
  | 'store.area'
  | 'store.city'
  | 'store.category'
  | 'store.pageUrl'
  | 'store.phone'
  | 'send.date'
  | 'send.time';

export const STORE_FIELDS: readonly StoreField[] = [
  'store.name',
  'store.area',
  'store.city',
  'store.category',
  'store.pageUrl',
  'store.phone',
  'send.date',
  'send.time',
];

/**
 * Quick-reply payloads the webhook understands (modules/whatsapp-marketing/marketing-webhook.ts).
 * WA_STOP opts the store out of every future marketing message; WA_INTERESTED flags it as interested.
 */
export type QuickReplyPayload = 'WA_INTERESTED' | 'WA_STOP';

export type WhatsAppTemplateButton =
  /**
   * A website button. `url` is the approved URL. When it ends in {{1}} (a "dynamic" URL button) the
   * store's own page path is sent for it — `<store phone>?src=wa_<template name>` — so the URL
   * approved in Meta should be `https://www.tejotime.com/{{1}}`.
   */
  | { type: 'url'; text: string; url: string }
  /** A quick reply. The payload comes back on the webhook when the store taps it. */
  | { type: 'quick_reply'; text: string; payload: QuickReplyPayload };

export interface WhatsAppTemplateDef {
  /** The exact name approved in WhatsApp Manager. */
  name: string;
  /** What the admin panel calls it. */
  label: string;
  /** The exact language the template was approved in. */
  language: WhatsAppTemplateLanguage;
  category: WhatsAppTemplateCategory;
  /** The approved body text, with {{1}}..{{n}} where the variables go. Shown in the previews. */
  bodyPreview: string;
  /** variables[0] fills {{1}}, variables[1] fills {{2}}, … */
  variables: StoreField[];
  /** Optional image or video header; the URL must be public (Meta downloads it on every send). */
  headerMedia?: { type: 'image' | 'video'; url: string };
  /** Optional fixed footer, as approved (no variables). */
  footer?: string;
  buttons?: WhatsAppTemplateButton[];
  /** Price per message in rupees before GST, when it differs from WHATSAPP_COST.defaultRateInr. */
  rateInr?: number;
}

/**
 * The cost estimate on the Review step: recipients × rate, plus GST. The default is Meta's India
 * marketing rate the client quoted (₹0.8631 per delivered message). Check Meta's current rate card
 * when it changes; a template can override the rate with `rateInr`.
 */
export const WHATSAPP_COST = { defaultRateInr: 0.8631, gstPercent: 18 } as const;

export const WHATSAPP_TEMPLATES: WhatsAppTemplateDef[] = [
  // FOR TESTING ONLY, until the marketing templates are approved (client, 2026-12-01).
  //
  // This is the CUSTOMER booking confirmation (docs/whatsapp-india.md), the first template Meta
  // approved. It is listed here only so WhatsApp Messaging can be tried end to end with a template
  // Meta accepts. The name is the approved one, typo included (env WHATSAPP_TEMPLATE_BOOKING_CONFIRMED,
  // commit affcb9f); preprod's log shows Meta accepting it with language `en` and these 5 body
  // values from 2026-11-19. The body is the SMS sample it was approved from (lib/sms-copy.ts); check
  // the exact wording in WhatsApp Manager if the preview must match to the letter.
  //
  // It reads as an appointment confirmation, so to a store it says "your appointment at <store> is
  // confirmed for <today> at <now>". Never send it to real stores: remove it once a marketing
  // template is approved.
  {
    name: 'booking_cofirm',
    label: 'Booking confirmation (approved; testing only)',
    language: 'en',
    // As Meta categorises a booking confirmation. Only the label and the cost estimate use it.
    category: 'utility',
    bodyPreview:
      'TejoTime: Hi {{1}}, your appointment at {{2}} is confirmed for {{3}} at {{4}}. Manage your booking: {{5}} Reply STOP to opt out.',
    // {{1}} is the customer's first name and {{2}} the store in the customer message; here the store
    // fills both. {{5}}, the manage link, becomes the store's own page.
    variables: ['store.name', 'store.name', 'send.date', 'send.time', 'store.pageUrl'],
  },
];

/*
 * The shape a real marketing template takes, with a website button and the two quick replies the
 * webhook understands. Copy it into WHATSAPP_TEMPLATES once a template like it is approved, with
 * the approved name, language and wording (Meta refuses anything else with 132001 / 132000):
 *
 *   {
 *     name: 'tejotime_store_intro',
 *     label: 'Store page intro',
 *     language: 'en',
 *     category: 'marketing',
 *     bodyPreview:
 *       'Hi {{1}} 👋\n\nYour TejoTime booking page is live: {{2}}\n\nCustomers in {{3}} can now book a time or join your waitlist from their phone. Tap below to see it.',
 *     variables: ['store.name', 'store.pageUrl', 'store.area'],
 *     footer: 'Reply Stop to stop these messages',
 *     buttons: [
 *       { type: 'url', text: 'Open my page', url: 'https://www.tejotime.com/{{1}}' },
 *       { type: 'quick_reply', text: 'Interested', payload: 'WA_INTERESTED' },
 *       { type: 'quick_reply', text: 'Stop', payload: 'WA_STOP' },
 *     ],
 *   },
 */

export function findWhatsAppTemplate(name: string): WhatsAppTemplateDef | null {
  return WHATSAPP_TEMPLATES.find((t) => t.name === name) ?? null;
}

/** The highest {{n}} in a text, 0 when there are none. */
function highestPlaceholder(text: string): number {
  let max = 0;
  for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) max = Math.max(max, Number(m[1]));
  return max;
}

/**
 * Everything wrong with the template list, as plain sentences. Empty when it is all consistent.
 * whatsapp-templates.test.ts asserts it is empty, so a broken entry fails `npm test` before it can
 * reach Meta.
 */
export function templateProblems(defs: readonly WhatsAppTemplateDef[] = WHATSAPP_TEMPLATES): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const d of defs) {
    const at = `template "${d.name}"`;
    if (!/^[a-z0-9_]{1,512}$/.test(d.name)) problems.push(`${at}: name must be lowercase letters, digits and _ (as Meta stores it)`);
    if (seen.has(d.name)) problems.push(`${at}: listed twice`);
    seen.add(d.name);
    if (!d.label.trim()) problems.push(`${at}: label is empty`);
    if (!['gu', 'en', 'hi'].includes(d.language)) problems.push(`${at}: language must be gu, en or hi`);
    if (!['marketing', 'utility'].includes(d.category)) problems.push(`${at}: category must be marketing or utility`);
    if (!d.bodyPreview.trim()) problems.push(`${at}: bodyPreview is empty`);

    const highest = highestPlaceholder(d.bodyPreview);
    if (highest !== d.variables.length) {
      problems.push(`${at}: bodyPreview uses {{1}}..{{${highest}}} but ${d.variables.length} variables are listed`);
    }
    for (let n = 1; n <= highest; n++) {
      if (!d.bodyPreview.includes(`{{${n}}}`)) problems.push(`${at}: bodyPreview skips {{${n}}}`);
    }
    for (const v of d.variables) {
      if (!STORE_FIELDS.includes(v)) problems.push(`${at}: unknown variable source "${v}"`);
    }
    if (d.footer !== undefined && /\{\{\d+\}\}/.test(d.footer)) problems.push(`${at}: a footer cannot have variables`);
    if (d.headerMedia && !/^https:\/\//.test(d.headerMedia.url)) problems.push(`${at}: headerMedia.url must be https`);

    const buttons = d.buttons ?? [];
    if (buttons.length > 10) problems.push(`${at}: Meta allows at most 10 buttons`);
    if (buttons.filter((b) => b.type === 'url').length > 2) problems.push(`${at}: Meta allows at most 2 URL buttons`);
    for (const b of buttons) {
      if (!b.text.trim()) problems.push(`${at}: a button has no text`);
      if (b.type === 'url') {
        if (!/^https:\/\//.test(b.url)) problems.push(`${at}: URL button "${b.text}" must be https`);
        const vars = highestPlaceholder(b.url);
        if (vars > 1 || (vars === 1 && !b.url.endsWith('{{1}}'))) {
          problems.push(`${at}: URL button "${b.text}" may only end in {{1}}`);
        }
      } else if (!['WA_INTERESTED', 'WA_STOP'].includes(b.payload)) {
        problems.push(`${at}: quick reply "${b.text}" has an unknown payload`);
      }
    }
    if (d.rateInr !== undefined && !(d.rateInr >= 0)) problems.push(`${at}: rateInr must be zero or more`);
  }
  return problems;
}
