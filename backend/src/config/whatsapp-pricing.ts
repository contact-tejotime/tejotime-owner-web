/**
 * What Meta charges for a WhatsApp template message, in RUPEES, for the cost shown on WACRM's
 * broadcasts: the Send step's estimate and each broadcast in the history (docs/wacrm.md §8, "Cost";
 * client, 2026-12-03; rupees instead of US dollars since 2026-12-08). Display only: nothing is
 * billed from these numbers.
 *
 * How Meta charges (developers.facebook.com/docs/whatsapp/pricing):
 * - per DELIVERED message: a failed or undelivered one costs nothing;
 * - by the recipient's country ("market") and the template's category;
 * - with no tax on its own price list, so GST is added here on top.
 *
 * THE RATES. Meta's own INR list rates effective 2026-10-01: the "INR list rates" download on that
 * page (read 2026-12-08). They are Meta's rupee prices, NOT dollars converted at an exchange rate.
 * Change them HERE: nothing else holds them.
 * - From 2027-01-01 Meta's INR card keeps India as it is and raises North America to Marketing
 *   2.3993, Utility 0.3263, Authentication 0.3263. Update this file on that date.
 * - India Marketing is the same ₹0.8631 as WhatsApp Messaging's (whatsapp-templates.ts WHATSAPP_COST).
 * - List rates: Meta's volume discounts start at 2.5 crore India utility messages a month.
 * - A `null` rate is one not confirmed. Such messages are counted as "not priced", never guessed.
 * - '1' is North America (US and Canada). Caribbean +1 numbers are other Meta markets and are
 *   priced as North America here, a small error that only matters if WHATSAPP_COUNTRY_CODES is
 *   widened.
 */

export type TemplateCategory = 'Marketing' | 'Utility' | 'Authentication';

export interface PricingMarket {
  /** Short id, also used in SQL (letters only). */
  id: string;
  name: string;
  /** The country calling code a number starts with (digits only). */
  dialCode: string;
  /** Rupees per delivered message, by category. */
  rates: Record<TemplateCategory, number | null>;
}

export const WHATSAPP_PRICING: {
  currency: 'INR';
  /** The date the rate card took effect. Shown under the cost, so an old card is visible. */
  rateCard: string;
  gstPercent: number;
  markets: PricingMarket[];
} = {
  currency: 'INR',
  rateCard: '2026-10-01',
  gstPercent: 18,
  markets: [
    { id: 'IN', name: 'India', dialCode: '91', rates: { Marketing: 0.8631, Utility: 0.115, Authentication: 0.115 } },
    { id: 'NA', name: 'North America', dialCode: '1', rates: { Marketing: 1.8313, Utility: 0.2491, Authentication: 0.2491 } },
  ],
};
