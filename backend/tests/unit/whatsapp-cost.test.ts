import { describe, expect, it } from 'vitest';
import { WHATSAPP_PRICING } from '../../src/config/whatsapp-pricing';
import { costCategory, costOfCounts, costOfPhones, marketCaseSql, marketFor } from '../../src/lib/whatsapp-cost';

// The cost on WACRM's Send step and broadcast history (docs/wacrm.md §8, "Cost"): Meta's USD rate
// per delivered message, by the number's country and the template's category, plus 18% GST.
// These pin the arithmetic against the rate card in src/config/whatsapp-pricing.ts.

describe('WhatsApp message cost (USD, with GST)', () => {
  it('a number is priced by its country: India, North America, or nowhere', () => {
    expect(marketFor('919800000001')?.id).toBe('IN');
    expect(marketFor('+1 415 555 0100')?.id).toBe('NA');
    expect(marketFor('447700900000')).toBeNull();
    expect(marketFor('')).toBeNull();
  });

  it('one India marketing message: $0.0118 + 18% GST', () => {
    const c = costOfPhones('Marketing', ['919800000001'], 'estimate');
    expect(c.lines).toEqual([{ market: 'India', messages: 1, rateUsd: 0.0118, amountUsd: 0.0118 }]);
    expect(c.subtotalUsd).toBe(0.0118);
    expect(c.gstPercent).toBe(18);
    expect(c.gstUsd).toBe(0.0021); // 0.002124
    expect(c.totalUsd).toBe(0.0139); // 0.013924
    expect(c.currency).toBe('USD');
    expect(c.rateCard).toBe(WHATSAPP_PRICING.rateCard);
  });

  it('a thousand India marketing messages: $11.80 + $2.124 GST = $13.924', () => {
    const c = costOfCounts('Marketing', { IN: 1000 }, 'delivered');
    expect(c.subtotalUsd).toBe(11.8);
    expect(c.gstUsd).toBe(2.124);
    expect(c.totalUsd).toBe(13.924);
    expect(c.messages).toBe(1000);
  });

  it('mixed countries: each priced at its own rate; an unknown country is counted, never guessed', () => {
    const c = costOfPhones('Marketing', ['919800000001', '919800000002', '14155550100', '447700900000'], 'estimate');
    expect(c.lines).toEqual([
      { market: 'India', messages: 2, rateUsd: 0.0118, amountUsd: 0.0236 },
      { market: 'North America', messages: 1, rateUsd: 0.025, amountUsd: 0.025 },
    ]);
    expect(c.messages).toBe(4);
    expect(c.unpriced).toBe(1);
    expect(c.subtotalUsd).toBe(0.0486);
    expect(c.gstUsd).toBe(0.0087); // 0.008748
    expect(c.totalUsd).toBe(0.0573); // 0.057348
  });

  it('the category sets the rate; a rate not confirmed (null) leaves those messages unpriced', () => {
    expect(costOfCounts('Utility', { IN: 10 }, 'delivered').subtotalUsd).toBe(0.014);
    const auth = costOfCounts('Authentication', { NA: 3, IN: 1 }, 'delivered');
    expect(auth.lines).toEqual([{ market: 'India', messages: 1, rateUsd: 0.0014, amountUsd: 0.0014 }]);
    expect(auth.unpriced).toBe(3);
  });

  it('nothing delivered is nothing to pay; bad counts are ignored', () => {
    const c = costOfCounts('Marketing', { IN: 0, NA: -2, '': Number.NaN }, 'delivered');
    expect(c).toMatchObject({ messages: 0, lines: [], unpriced: 0, subtotalUsd: 0, gstUsd: 0, totalUsd: 0 });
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
