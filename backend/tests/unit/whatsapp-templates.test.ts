import { describe, expect, it } from 'vitest';
import {
  WHATSAPP_TEMPLATES,
  findWhatsAppTemplate,
  templateProblems,
  type WhatsAppTemplateDef,
} from '../../src/config/whatsapp-templates';
import {
  SAMPLE_STORE,
  displayPhone,
  estimateCost,
  recipientDigits,
  recipientProblem,
  renderTemplate,
  storePageUrl,
  type MarketingStore,
} from '../../src/lib/whatsapp-marketing-render';

/**
 * WhatsApp Messaging templates (config/whatsapp-templates.ts, docs/whatsapp-marketing.md) and what
 * one store turns them into. Pure: no env, no database, no network.
 *
 * The first test is the guard developers meet when they add a template: an entry whose body,
 * variables or buttons don't agree fails here instead of failing at Meta.
 */

const WEB = 'https://www.tejotime.com';

const store: MarketingStore = {
  id: 'b1',
  name: 'Sharp  Cuts\nSalon',
  area: 'Navrangpura',
  city: 'Ahmedabad',
  category: 'Salon & Barber',
  phoneFull: '919876543210',
  whatsappPhone: null,
};

const def: WhatsAppTemplateDef = {
  name: 'store_intro_gu',
  label: 'Intro',
  language: 'gu',
  category: 'marketing',
  bodyPreview: 'નમસ્તે {{1}}! તમારું પેજ: {{2}} ({{3}})',
  variables: ['store.name', 'store.pageUrl', 'store.area'],
  headerMedia: { type: 'image', url: 'https://cdn.example/intro.jpg' },
  footer: 'Reply Stop to stop',
  buttons: [
    { type: 'url', text: 'Open', url: 'https://www.tejotime.com/{{1}}' },
    { type: 'quick_reply', text: 'રસ છે', payload: 'WA_INTERESTED' },
    { type: 'quick_reply', text: 'બંધ કરો', payload: 'WA_STOP' },
  ],
};

describe('the template list', () => {
  it('has no problems (add a template → this keeps it honest)', () => {
    expect(templateProblems()).toEqual([]);
    expect(WHATSAPP_TEMPLATES.length).toBeGreaterThan(0);
  });

  it('finds a template by its exact Meta name only', () => {
    const first = WHATSAPP_TEMPLATES[0];
    expect(findWhatsAppTemplate(first.name)).toBe(first);
    expect(findWhatsAppTemplate(first.name.toUpperCase())).toBeNull();
    expect(findWhatsAppTemplate('nope')).toBeNull();
  });

  it('names each kind of mistake', () => {
    expect(templateProblems([def])).toEqual([]);
    const problems = templateProblems([
      { ...def, name: 'Bad Name' },
      { ...def, variables: ['store.name'] },
      { ...def, bodyPreview: 'Hi {{1}} {{3}}', variables: ['store.name', 'store.city', 'store.area'] },
      { ...def, variables: ['store.name', 'store.pageUrl', 'store.owner' as never] },
      { ...def, buttons: [{ type: 'url', text: 'x', url: 'https://x.test/{{1}}/more' }] },
      { ...def, buttons: [{ type: 'quick_reply', text: 'x', payload: 'MAYBE' as never }] },
      { ...def, footer: 'Hi {{1}}' },
      { ...def, language: 'fr' as never },
      def,
      def,
    ]);
    expect(problems.some((p) => p.includes('"Bad Name"') && p.includes('lowercase'))).toBe(true);
    expect(problems.some((p) => p.includes('{{1}}..{{3}} but 1 variables'))).toBe(true);
    expect(problems.some((p) => p.includes('skips {{2}}'))).toBe(true);
    expect(problems.some((p) => p.includes('unknown variable source "store.owner"'))).toBe(true);
    expect(problems.some((p) => p.includes('may only end in {{1}}'))).toBe(true);
    expect(problems.some((p) => p.includes('unknown payload'))).toBe(true);
    expect(problems.some((p) => p.includes('footer cannot have variables'))).toBe(true);
    expect(problems.some((p) => p.includes('language must be'))).toBe(true);
    expect(problems.some((p) => p.includes('listed twice'))).toBe(true);
  });
});

describe('renderTemplate', () => {
  it('fills the body and builds exactly the components Meta expects', () => {
    const r = renderTemplate(def, store, WEB);
    const path = '919876543210?src=wa_store_intro_gu';

    // Whitespace collapsed: Meta refuses a variable with a newline or a run of spaces.
    expect(r.params).toEqual(['Sharp Cuts Salon', `${WEB}/${path}`, 'Navrangpura']);
    expect(r.body).toBe(`નમસ્તે Sharp Cuts Salon! તમારું પેજ: ${WEB}/${path} (Navrangpura)`);
    expect(r.header).toEqual({ type: 'image', url: 'https://cdn.example/intro.jpg' });
    expect(r.footer).toBe('Reply Stop to stop');
    expect(r.buttons).toEqual([
      { type: 'url', text: 'Open', url: `https://www.tejotime.com/${path}` },
      { type: 'quick_reply', text: 'રસ છે' },
      { type: 'quick_reply', text: 'બંધ કરો' },
    ]);
    expect(r.components).toEqual([
      { type: 'header', parameters: [{ type: 'image', image: { link: 'https://cdn.example/intro.jpg' } }] },
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Sharp Cuts Salon' },
          { type: 'text', text: `${WEB}/${path}` },
          { type: 'text', text: 'Navrangpura' },
        ],
      },
      // The dynamic URL suffix is the store's own page plus the click-tracking tag.
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: path }] },
      // Quick replies carry the payload the webhook reads, whatever language the label is in.
      { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: 'WA_INTERESTED' }] },
      { type: 'button', sub_type: 'quick_reply', index: '2', parameters: [{ type: 'payload', payload: 'WA_STOP' }] },
    ]);
  });

  it('never sends a blank variable: area falls back to the city, then "your area"', () => {
    expect(renderTemplate(def, { ...store, area: '  ' }, WEB).params[2]).toBe('Ahmedabad');
    expect(renderTemplate(def, { ...store, area: null, city: null }, WEB).params[2]).toBe('your area');
    expect(renderTemplate(def, { ...store, name: '' }, WEB).params[0]).toBe('there');
  });

  it('a static URL button sends no parameter (Meta refuses one it did not approve)', () => {
    const r = renderTemplate({ ...def, buttons: [{ type: 'url', text: 'Site', url: 'https://www.tejotime.com/' }] }, store, WEB);
    expect(r.buttons[0].url).toBe('https://www.tejotime.com/');
    expect(r.components.some((c) => c.type === 'button')).toBe(false);
  });

  it('a body with no variables sends no body component, and no header without headerMedia', () => {
    const r = renderTemplate({ ...def, bodyPreview: 'Hello!', variables: [], headerMedia: undefined, buttons: [] }, store, WEB);
    expect(r.components).toEqual([]);
    expect(r.body).toBe('Hello!');
  });

  it("send.date / send.time are the moment it is prepared, on the store's own clock", () => {
    const dated: WhatsAppTemplateDef = { ...def, bodyPreview: 'On {{1}} at {{2}}', variables: ['send.date', 'send.time'] };
    const now = new Date('2026-12-01T07:45:00Z');
    expect(renderTemplate(dated, { ...store, timezone: 'Asia/Kolkata' }, WEB, now).params).toEqual(['Dec 1', '1:15 PM']);
    expect(renderTemplate(dated, { ...store, timezone: 'America/New_York' }, WEB, now).params).toEqual(['Dec 1', '2:45 AM']);
    // 19:00 UTC is already the next day in India.
    expect(renderTemplate(dated, { ...store, timezone: 'Asia/Kolkata' }, WEB, new Date('2026-12-01T19:00:00Z')).params).toEqual([
      'Dec 2',
      '12:30 AM',
    ]);
  });

  // The approved customer booking confirmation, configured for testing until the marketing
  // templates are approved. Skipped automatically once it is taken out of the config.
  const booking = findWhatsAppTemplate('booking_cofirm');
  it.runIf(booking)('the approved booking confirmation sends exactly the 5 values Meta accepts for it', () => {
    const r = renderTemplate(booking!, { ...store, name: 'Sharp Cuts Salon', timezone: 'Asia/Kolkata' }, WEB, new Date('2026-12-01T07:45:00Z'));
    const link = `${WEB}/919876543210?src=wa_booking_cofirm`;
    // The same shape the customer path sends (integrations/whatsapp.ts): language en, one body
    // component with 5 text values, no header, no buttons.
    expect(booking!.language).toBe('en');
    expect(r.components).toEqual([
      {
        type: 'body',
        parameters: ['Sharp Cuts Salon', 'Sharp Cuts Salon', 'Dec 1', '1:15 PM', link].map((text) => ({ type: 'text', text })),
      },
    ]);
    expect(r.body).toBe(
      `TejoTime: Hi Sharp Cuts Salon, your appointment at Sharp Cuts Salon is confirmed for Dec 1 at 1:15 PM. Manage your booking: ${link} Reply STOP to opt out.`,
    );
  });

  it('every configured template renders on the sample store with nothing left unfilled', () => {
    for (const t of WHATSAPP_TEMPLATES) {
      const r = renderTemplate(t, SAMPLE_STORE, WEB);
      expect(r.body).not.toMatch(/\{\{\d+\}\}/);
      for (const p of r.params) {
        expect(p.trim()).not.toBe('');
        expect(p).not.toMatch(/\s{2,}|\n|\t/);
      }
    }
  });
});

describe('store links and numbers', () => {
  it('links to the phone-based store page with ?src=wa_<template>', () => {
    expect(storePageUrl(store, 'intro', 'https://www.tejotime.com/')).toBe('https://www.tejotime.com/919876543210?src=wa_intro');
    expect(storePageUrl({ phoneFull: null }, 'intro', WEB)).toBe('https://www.tejotime.com/?src=wa_intro');
  });

  it('messages the WhatsApp override when set, else the store number', () => {
    expect(recipientDigits(store)).toBe('919876543210');
    expect(recipientDigits({ ...store, whatsappPhone: '919000000001' })).toBe('919000000001');
    expect(recipientDigits({ ...store, phoneFull: null })).toBe('');
  });

  it('judges a number: invalid, another country, or fine', () => {
    const india = ['91'];
    expect(recipientProblem('919876543210', india)).toBeNull();
    // A landline is still a number; whether it is on WhatsApp is Meta's answer (131026).
    expect(recipientProblem('917926401234', india)).toBeNull();
    expect(recipientProblem('', india)).toBe('invalid');
    expect(recipientProblem('9198765', india)).toBe('invalid');
    expect(recipientProblem('9198765432101', india)).toBe('invalid');
    expect(recipientProblem('15125550101', india)).toBe('other_country');
    expect(recipientProblem('15125550101', ['91', '1'])).toBeNull();
  });

  it('shows Indian numbers grouped', () => {
    expect(displayPhone('919876543210')).toBe('+91 98765 43210');
    expect(displayPhone('15125550101')).toBe('+15125550101');
    expect(displayPhone(null)).toBe('');
  });
});

describe('estimateCost', () => {
  it('is recipients × rate plus GST, to the paisa', () => {
    expect(estimateCost(1000, 0.8631, 18)).toEqual({
      recipients: 1000,
      rateInr: 0.8631,
      gstPercent: 18,
      subtotalInr: 863.1,
      gstInr: 155.36,
      totalInr: 1018.46,
    });
    expect(estimateCost(0, 0.8631, 18).totalInr).toBe(0);
  });
});
