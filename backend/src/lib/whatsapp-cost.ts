import { WHATSAPP_PRICING, type PricingMarket, type TemplateCategory } from '../config/whatsapp-pricing';

/**
 * Meta's charge for a set of WhatsApp template messages, in US dollars, plus GST: the cost on
 * WACRM's Send step and broadcast history (docs/wacrm.md §8, "Cost"). Pure, so it is unit-tested
 * on its own (tests/unit/whatsapp-cost.test.ts). Display only.
 */

type Pricing = typeof WHATSAPP_PRICING;

export interface CostLine {
  /** The Meta market, e.g. "India". */
  market: string;
  messages: number;
  rateUsd: number;
  amountUsd: number;
}

export interface MessageCost {
  currency: 'USD';
  category: TemplateCategory;
  /** 'estimate': every message that will be sent. 'delivered': only those delivered so far. */
  basis: 'estimate' | 'delivered';
  /** All the messages counted, priced or not. */
  messages: number;
  lines: CostLine[];
  /** Messages to a country with no rate here, or a category whose rate is not confirmed. */
  unpriced: number;
  subtotalUsd: number;
  gstPercent: number;
  gstUsd: number;
  totalUsd: number;
  /** When the rate card took effect, e.g. "2026-10-01". */
  rateCard: string;
}

/** Rounded to a hundredth of a cent: one India utility message is $0.0014. */
const round = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * A template's category: WACRM stores TitleCase, Meta sends UPPERCASE. Anything else (unknown, or
 * a template since deleted) is priced as Marketing, the dearest, so the cost is never understated.
 */
export function costCategory(value: string | null | undefined): TemplateCategory {
  const v = (value ?? '').toLowerCase();
  return v === 'utility' ? 'Utility' : v === 'authentication' ? 'Authentication' : 'Marketing';
}

/** The Meta market a number is in. Longest calling code first, so '1' never shadows a longer one. */
export function marketFor(phoneDigits: string, pricing: Pricing = WHATSAPP_PRICING): PricingMarket | null {
  const digits = phoneDigits.replace(/\D/g, '');
  const byLength = [...pricing.markets].sort((a, b) => b.dialCode.length - a.dialCode.length);
  return byLength.find((m) => digits.startsWith(m.dialCode)) ?? null;
}

/**
 * The cost of messages counted by market id. Counts under a key with no market (an unknown
 * country, '' from the SQL) are unpriced, as are those whose category rate is null.
 */
export function costOfCounts(
  category: TemplateCategory,
  countsByMarket: Record<string, number>,
  basis: MessageCost['basis'],
  pricing: Pricing = WHATSAPP_PRICING,
): MessageCost {
  const lines: CostLine[] = [];
  let unpriced = 0;
  let messages = 0;
  let subtotal = 0;
  for (const [id, raw] of Object.entries(countsByMarket)) {
    const count = Math.max(0, Math.floor(Number(raw) || 0));
    if (!count) continue;
    messages += count;
    const market = pricing.markets.find((m) => m.id === id);
    const rate = market?.rates[category] ?? null;
    if (!market || rate === null) {
      unpriced += count;
      continue;
    }
    subtotal += count * rate;
    lines.push({ market: market.name, messages: count, rateUsd: rate, amountUsd: round(count * rate) });
  }
  // In the rate card's order, so India comes first however the counts arrived.
  lines.sort(
    (a, b) =>
      pricing.markets.findIndex((m) => m.name === a.market) - pricing.markets.findIndex((m) => m.name === b.market),
  );
  const gst = (subtotal * pricing.gstPercent) / 100;
  return {
    currency: 'USD',
    category,
    basis,
    messages,
    lines,
    unpriced,
    subtotalUsd: round(subtotal),
    gstPercent: pricing.gstPercent,
    gstUsd: round(gst),
    totalUsd: round(subtotal + gst),
    rateCard: pricing.rateCard,
  };
}

/** The cost of one message to each of these numbers. */
export function costOfPhones(
  category: TemplateCategory,
  phones: readonly string[],
  basis: MessageCost['basis'],
  pricing: Pricing = WHATSAPP_PRICING,
): MessageCost {
  const counts: Record<string, number> = {};
  for (const phone of phones) {
    const id = marketFor(phone, pricing)?.id ?? '';
    counts[id] = (counts[id] ?? 0) + 1;
  }
  return costOfCounts(category, counts, basis, pricing);
}

/**
 * SQL that names a `whatsapp_message` row's market by its `phone` (alias `alias`), '' for none.
 * The ids and calling codes come from the config file, checked here to be letters and digits only,
 * so they are safe to write into the query.
 */
export function marketCaseSql(alias: string, pricing: Pricing = WHATSAPP_PRICING): string {
  if (!/^[a-z_]+$/.test(alias)) throw new Error(`marketCaseSql: bad alias ${alias}`);
  const byLength = [...pricing.markets].sort((a, b) => b.dialCode.length - a.dialCode.length);
  const whens = byLength.map((m) => {
    if (!/^[A-Z]+$/.test(m.id) || !/^\d{1,4}$/.test(m.dialCode)) {
      throw new Error(`whatsapp-pricing: market ${m.id} needs a letters-only id and a 1-4 digit calling code`);
    }
    return `when ${alias}.phone like '${m.dialCode}%' then '${m.id}'`;
  });
  return `case ${whens.join(' ')} else '' end`;
}
