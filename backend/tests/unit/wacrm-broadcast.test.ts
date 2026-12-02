import { describe, expect, it } from 'vitest';
import { broadcastStatus, recipientStatus, resolveVariables, variableKeys } from '../../src/lib/wacrm-broadcast';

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

  it('a missing custom value or an empty contact field is an empty string (the CRM’s rule)', () => {
    expect(
      resolveVariables(
        { 1: { type: 'custom_field', value: 'nope' }, 2: { type: 'field', value: 'email' } },
        { ...contact, email: null },
      ),
    ).toEqual(['', '']);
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
