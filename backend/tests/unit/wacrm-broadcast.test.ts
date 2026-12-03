import { describe, expect, it } from 'vitest';
import {
  LEGACY_DETAIL_FIELDS,
  STORE_DETAIL_FIELDS,
  broadcastStatus,
  recipientStatus,
  resolveVariables,
  variableKeys,
} from '../../src/lib/wacrm-broadcast';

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
    expect(STORE_DETAIL_FIELDS).toEqual(['company', 'phone', 'city', 'area', 'page_url', 'review_url']);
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
