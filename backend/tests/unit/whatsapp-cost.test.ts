import { describe, expect, it } from 'vitest';
import { WHATSAPP_PRICING } from '../../src/config/whatsapp-pricing';
import { costCategory, costOfCounts, costOfPhones, marketCaseSql, marketFor } from '../../src/lib/whatsapp-cost';

// The cost on WACRM's Send step and broadcast history (docs/wacrm.md §8, "Cost"): Meta's INR rate
// per delivered message, by the number's country and the template's category, plus 18% GST.
// These pin the arithmetic against the rate card in src/config/whatsapp-pricing.ts.

describe('WhatsApp message cost (INR, with GST)', () => {
  it('a number is priced by its country: India, North America, or nowhere', () => {
    expect(marketFor('919800000001')?.id).toBe('IN');
    expect(marketFor('+1 415 555 0100')?.id).toBe('NA');
    expect(marketFor('447700900000')).toBeNull();
    expect(marketFor('')).toBeNull();
  });

  it('the rates are Meta’s own INR list rates of 1 Oct 2026, rupees and not converted dollars', () => {
    expect(WHATSAPP_PRICING).toMatchObject({ currency: 'INR', rateCard: '2026-10-01', gstPercent: 18 });
    expect(WHATSAPP_PRICING.markets.map((m) => [m.id, m.rates])).toEqual([
      ['IN', { Marketing: 0.8631, Utility: 0.115, Authentication: 0.115 }],
      ['NA', { Marketing: 1.8313, Utility: 0.2491, Authentication: 0.2491 }],
    ]);
  });

  it('the client’s broadcast: 8 India utility messages are ₹0.92 + ₹0.17 GST = ₹1.09', () => {
    const c = costOfCounts('Utility', { IN: 8 }, 'estimate');
    expect(c.currency).toBe('INR');
    expect(c.lines).toEqual([{ market: 'India', messages: 8, rateInr: 0.115, amountInr: 0.92 }]);
    expect(c).toMatchObject({ subtotalInr: 0.92, gstInr: 0.17, totalInr: 1.09 });
  });

  it('what is shown always adds up, to the paisa', () => {
    for (let n = 1; n <= 500; n++) {
      for (const category of ['Marketing', 'Utility'] as const) {
        const c = costOfCounts(category, { IN: n, NA: n % 7 }, 'estimate');
        const paise = (x: number) => Math.round(x * 100);
        expect(c.lines.reduce((sum, l) => sum + paise(l.amountInr), 0)).toBe(paise(c.subtotalInr));
        expect(paise(c.subtotalInr) + paise(c.gstInr)).toBe(paise(c.totalInr));
      }
    }
    // Half a paisa rounds up, though 5 × 0.115 × 100 is 57.49999… in floating point.
    expect(costOfCounts('Utility', { IN: 5 }, 'estimate').subtotalInr).toBe(0.58);
  });

  it('one India marketing message: ₹0.8631 + 18% GST', () => {
    const c = costOfPhones('Marketing', ['919800000001'], 'estimate');
    expect(c.lines).toEqual([{ market: 'India', messages: 1, rateInr: 0.8631, amountInr: 0.86 }]);
    expect(c.subtotalInr).toBe(0.86);
    expect(c.gstPercent).toBe(18);
    expect(c.gstInr).toBe(0.16); // 0.155358
    expect(c.totalInr).toBe(1.02);
    expect(c.currency).toBe('INR');
    expect(c.rateCard).toBe(WHATSAPP_PRICING.rateCard);
  });

  it('a thousand India marketing messages: ₹863.10 + ₹155.36 GST = ₹1,018.46', () => {
    const c = costOfCounts('Marketing', { IN: 1000 }, 'delivered');
    expect(c.subtotalInr).toBe(863.1);
    expect(c.gstInr).toBe(155.36);
    expect(c.totalInr).toBe(1018.46);
    expect(c.messages).toBe(1000);
  });

  it('mixed countries: each priced at its own rate; an unknown country is counted, never guessed', () => {
    const c = costOfPhones('Marketing', ['919800000001', '919800000002', '14155550100', '447700900000'], 'estimate');
    expect(c.lines).toEqual([
      { market: 'India', messages: 2, rateInr: 0.8631, amountInr: 1.73 },
      { market: 'North America', messages: 1, rateInr: 1.8313, amountInr: 1.83 },
    ]);
    expect(c.messages).toBe(4);
    expect(c.unpriced).toBe(1);
    expect(c.subtotalInr).toBe(3.56);
    expect(c.gstInr).toBe(0.64); // 0.64035
    expect(c.totalInr).toBe(4.2);
  });

  it('the category sets the rate; a rate not confirmed (null) leaves those messages unpriced', () => {
    expect(costOfCounts('Utility', { IN: 10 }, 'delivered').subtotalInr).toBe(1.15);
    const unconfirmed: typeof WHATSAPP_PRICING = {
      ...WHATSAPP_PRICING,
      markets: WHATSAPP_PRICING.markets.map((m) => (m.id === 'NA' ? { ...m, rates: { ...m.rates, Authentication: null } } : m)),
    };
    const auth = costOfCounts('Authentication', { NA: 3, IN: 1 }, 'delivered', unconfirmed);
    expect(auth.lines).toEqual([{ market: 'India', messages: 1, rateInr: 0.115, amountInr: 0.12 }]);
    expect(auth.unpriced).toBe(3);
  });

  it('nothing delivered is nothing to pay; bad counts are ignored', () => {
    const c = costOfCounts('Marketing', { IN: 0, NA: -2, '': Number.NaN }, 'delivered');
    expect(c).toMatchObject({ messages: 0, lines: [], unpriced: 0, subtotalInr: 0, gstInr: 0, totalInr: 0 });
  });

  it('lines follow the rate card, whatever order the counts arrive in', () => {
    const c = costOfCounts('Marketing', { NA: 1, IN: 1 }, 'delivered');
    expect(c.lines.map((l) => l.market)).toEqual(['India', 'North America']);
  });

  it('category: TitleCase or Meta’s UPPERCASE; unknown or missing is Marketing, the dearest', () => {
    expect(costCategory('Utility')).toBe('Utility');
    expect(costCategory('UTILITY')).toBe('Utility');
    expect(costCategory('AUTHENTICATION')).toBe('Authentication');
    expect(costCategory('Marketing')).toBe('Marketing');
    expect(costCategory(null)).toBe('Marketing');
    expect(costCategory('something')).toBe('Marketing');
  });

  it('the SQL market case is built from the rate card, longest calling code first, and refuses anything unsafe', () => {
    const sql = marketCaseSql('d');
    expect(sql).toContain(`when d.phone like '91%' then 'IN'`);
    expect(sql).toContain(`when d.phone like '1%' then 'NA'`);
    expect(sql.indexOf("'91%'")).toBeLessThan(sql.indexOf("'1%'"));
    expect(sql).toMatch(/else '' end$/);

    const bad = { ...WHATSAPP_PRICING, markets: [{ ...WHATSAPP_PRICING.markets[0], dialCode: "91' or '1'='1" }] };
    expect(() => marketCaseSql('d', bad)).toThrow(/calling code/);
    expect(() => marketCaseSql('d; drop')).toThrow(/bad alias/);
  });
});
