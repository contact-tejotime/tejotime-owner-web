import { describe, expect, it } from 'vitest';
import {
  LEGACY_DETAIL_FIELDS,
  STORE_DETAIL_FIELDS,
  broadcastStatus,
  needsTypedFallback,
  normalizeTypedNumber,
  recipientStatus,
  resolveVariables,
  variableKeys,
} from '../../src/lib/wacrm-broadcast';
import { recipientProblem } from '../../src/lib/whatsapp-marketing-render';

/** WACRM broadcasts' pure pieces (src/lib/wacrm-broadcast.ts, docs/wacrm.md "Broadcasts"). */

const contact = { name: 'Asha Owner', phone: '+919800000001', email: 'asha@example.com', company: 'Asha Salon' };

describe('resolveVariables', () => {
  it('static values as typed, contact fields from the store’s card, custom fields from its values', () => {
    const custom = new Map([['field-plan', 'Gold']]);
    expect(
      resolveVariables(
        {
          1: { type: 'field', value: 'name' },
          2: { type: 'static', value: 'this week' },
          3: { type: 'custom_field', value: 'field-plan' },
          4: { type: 'field', value: 'company' },
        },
        contact,
        custom,
      ),
    ).toEqual(['Asha Owner', 'this week', 'Gold', 'Asha Salon']);
  });

  it('a missing custom value is an empty string (the CRM’s rule)', () => {
    expect(resolveVariables({ 1: { type: 'custom_field', value: 'nope' } }, contact)).toEqual(['']);
  });

  it('the removed choices still resolve for an old draft, and a missing owner email is the store’s name, never blank', () => {
    expect(STORE_DETAIL_FIELDS).toEqual(['company', 'phone', 'city', 'area', 'page_url', 'review_url', 'store_number']);
    expect(LEGACY_DETAIL_FIELDS).toEqual(['name', 'email', 'category']);
    expect(
      resolveVariables(
        { 1: { type: 'field', value: 'email' }, 2: { type: 'field', value: 'name' }, 3: { type: 'field', value: 'category' } },
        { ...contact, email: null, category: 'Salon & Barber' },
      ),
    ).toEqual(['Asha Salon', 'Asha Owner', 'Salon & Barber']);
    expect(resolveVariables({ 1: { type: 'field', value: 'email' } }, contact)).toEqual(['asha@example.com']);
  });

  it('Store Details: city, area, category (old drafts) and the page link come from the store, never blank', () => {
    const variables = {
      1: { type: 'field' as const, value: 'city' },
      2: { type: 'field' as const, value: 'area' },
      3: { type: 'field' as const, value: 'category' },
      4: { type: 'field' as const, value: 'page_url' },
    };
    const store = {
      ...contact,
      city: 'Surat',
      area: '  Adajan\n',
      category: 'Salon & Barber',
      pageUrl: 'https://www.tejotime.com/919824470182?src=wa_store_intro',
    };
    expect(resolveVariables(variables, store)).toEqual([
      'Surat',
      'Adajan',
      'Salon & Barber',
      'https://www.tejotime.com/919824470182?src=wa_store_intro',
    ]);
    // Meta refuses an empty value: a store with no area reads its city, then the stand-ins.
    expect(resolveVariables(variables, { ...contact, city: 'Surat', area: null, category: '' })).toEqual([
      'Surat',
      'Surat',
      'business',
      '',
    ]);
    expect(resolveVariables(variables, contact).slice(0, 2)).toEqual(['your city', 'your area']);
  });

  it('Google Review Link: the link the caller resolved (the store’s own, or the short link)', () => {
    const v = { 1: { type: 'field' as const, value: 'review_url' } };
    expect(resolveVariables(v, { ...contact, reviewUrl: 'https://g.page/r/asha/review' })).toEqual(['https://g.page/r/asha/review']);
    expect(resolveVariables(v, { ...contact, reviewUrl: 'https://www.tejotime.com/919800000001/r' })).toEqual([
      'https://www.tejotime.com/919800000001/r',
    ]);
  });

  it('numbered keys sort numerically, so {{10}} comes after {{2}}', () => {
    expect(variableKeys({ 10: { type: 'static', value: '' }, 2: { type: 'static', value: '' }, 1: { type: 'static', value: '' } })).toEqual([
      '1',
      '2',
      '10',
    ]);
  });

  it('named placeholders follow the template body’s order when it is given — not alphabetical', () => {
    const variables = { shop: { type: 'field' as const, value: 'company' }, name: { type: 'field' as const, value: 'name' } };
    // The body reads "Hi {{shop}} team, {{name}}…": the CRM's sort would send the name first.
    expect(resolveVariables(variables, contact)).toEqual(['Asha Owner', 'Asha Salon']);
    expect(resolveVariables(variables, contact, undefined, ['shop', 'name'])).toEqual(['Asha Salon', 'Asha Owner']);
  });
});

// Typed numbers (2026-12-10): numbers that are not stores, typed into the wizard's audience step.
describe('typed numbers', () => {
  it('normalised to the digits WhatsApp is sent to; a bare 10-digit number is Indian', () => {
    for (const raw of ['98765 43210', '+91 98765-43210', '(+91) 98765 43210', '09876543210', '0091 9876543210', '919876543210']) {
      expect(normalizeTypedNumber(raw), raw).toBe('919876543210');
    }
    expect(normalizeTypedNumber('9876543210', '971')).toBe('9719876543210');
    expect(normalizeTypedNumber('+1 415 555 0100')).toBe('14155550100');
    expect(normalizeTypedNumber('call me')).toBe('');
  });

  it('then judged like a store’s number: too short is invalid, another country is other_country', () => {
    const judgeTyped = (raw: string) => recipientProblem(normalizeTypedNumber(raw), ['91']);
    expect(judgeTyped('98765 43210')).toBeNull();
    expect(judgeTyped('12345')).toBe('invalid');
    expect(judgeTyped('')).toBe('invalid');
    expect(judgeTyped('91 98765 4321')).toBe('invalid'); // +91 with 9 digits
    expect(judgeTyped('+1 415 555 0100')).toBe('other_country');
  });

  it('a placeholder needs a value of its own for typed numbers unless it is static, the number, or has a stand-in', () => {
    expect(needsTypedFallback({ type: 'static', value: 'there' })).toBe(false);
    for (const value of ['phone', 'city', 'area', 'category']) expect(needsTypedFallback({ type: 'field', value })).toBe(false);
    for (const value of ['company', 'name', 'email', 'page_url', 'review_url']) expect(needsTypedFallback({ type: 'field', value })).toBe(true);
    expect(needsTypedFallback({ type: 'custom_field', value: 'field-plan' })).toBe(true);
  });

  it('a typed number’s values: its own number, the fallbacks, and the usual stand-ins; never a store’s details', () => {
    const typed = { typed: true, name: '', phone: '+919876543210', email: null, company: null };
    expect(
      resolveVariables(
        {
          1: { type: 'field', value: 'company', fallback: '  there ' },
          2: { type: 'static', value: 'TejoTime' },
          3: { type: 'field', value: 'phone' },
          4: { type: 'field', value: 'city' },
          5: { type: 'field', value: 'area', fallback: 'Surat' },
          6: { type: 'custom_field', value: 'field-plan', fallback: 'Gold' },
          7: { type: 'field', value: 'page_url', fallback: 'https://www.tejotime.com' },
        },
        typed,
        new Map([['field-plan', 'a store value']]),
      ),
    ).toEqual(['there', 'TejoTime', '+919876543210', 'your city', 'Surat', 'Gold', 'https://www.tejotime.com']);
  });
});

describe('statuses in the CRM’s words', () => {
  it('a finished broadcast is sent, or failed when every message failed; cancelled stays cancelled', () => {
    expect(broadcastStatus('completed', { total: 3, failed: 1 })).toBe('sent');
    expect(broadcastStatus('completed', { total: 3, failed: 3 })).toBe('failed');
    expect(broadcastStatus('completed', { total: 0, failed: 0 })).toBe('sent');
    expect(broadcastStatus('sending', { total: 3, failed: 3 })).toBe('sending');
    expect(broadcastStatus('draft', { total: 0, failed: 0 })).toBe('draft');
    expect(broadcastStatus('cancelled', { total: 3, failed: 0 })).toBe('cancelled');
  });

  it('a queued or sending message is a pending recipient; the rest keep their status', () => {
    expect(recipientStatus('queued')).toBe('pending');
    expect(recipientStatus('sending')).toBe('pending');
    for (const s of ['sent', 'delivered', 'read', 'replied', 'failed', 'skipped', 'cancelled']) expect(recipientStatus(s)).toBe(s);
  });
});

// A URL button's {{1}} (client, 2026-12-24): Meta appends the value to the link's fixed part, so the
// detail for `https://www.tejotime.com/{{1}}` is the number alone, never the whole page link.
describe('Store number, for a URL button', () => {
  it('is the store’s own number (phone_full), never the WhatsApp override, and is offered as a store detail', () => {
    expect(STORE_DETAIL_FIELDS).toContain('store_number');
    expect(
      resolveVariables(
        { button_0: { type: 'field', value: 'store_number' }, 1: { type: 'field', value: 'page_url' } },
        { ...contact, phone: '+919876500000', storeNumber: '919800000001', pageUrl: 'https://www.tejotime.com/919800000001?src=wa_page_ready' },
        undefined,
        ['button_0', '1'],
      ),
    ).toEqual(['919800000001', 'https://www.tejotime.com/919800000001?src=wa_page_ready']);
    expect(resolveVariables({ button_0: { type: 'field', value: 'store_number' } }, contact)).toEqual(['']);
  });

  it('a typed number has no store page: it takes the fallback, so one is required', () => {
    const m = { type: 'field' as const, value: 'store_number', fallback: 'about' };
    expect(needsTypedFallback({ type: 'field', value: 'store_number' })).toBe(true);
    expect(resolveVariables({ button_0: m }, { typed: true, name: '', phone: '+919876543210', email: null, company: null })).toEqual(['about']);
  });
});
