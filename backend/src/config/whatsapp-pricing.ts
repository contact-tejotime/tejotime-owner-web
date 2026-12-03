/**
 * What Meta charges for a WhatsApp template message, in US DOLLARS, for the cost shown on WACRM's
 * broadcasts: the Send step's estimate and each broadcast in the history (docs/wacrm.md §8, "Cost";
 * client, 2026-12-03). Display only: nothing is billed from these numbers.
 *
 * How Meta charges (developers.facebook.com/docs/whatsapp/pricing):
 * - per DELIVERED message: a failed or undelivered one costs nothing;
 * - by the recipient's country ("market") and the template's category;
 * - with no tax on its own price list, so GST is added here on top.
 *
 * THE RATES. Meta's USD rate card effective 2026-10-01, as several WhatsApp partners quote it
 * (looked up 2026-12-03). Meta's own card is a download that could not be read from here. Check
 * the numbers in WhatsApp Manager or on that page, and change them HERE: nothing else holds them.
 * - Meta has announced LOWER India USD rates from 2027-01-01. Update this file on that date.
 * - From 2027-01-01 Meta also bills Indian businesses in rupees only (its "currency migration"),
 *   so the dollar figure is then a conversion. WhatsApp Messaging's rupee estimate
 *   (whatsapp-templates.ts WHATSAPP_COST, ₹0.8631) is the one the client quoted.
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
  /** US dollars per delivered message, by category. */
  rates: Record<TemplateCategory, number | null>;
}

export const WHATSAPP_PRICING: {
  currency: 'USD';
  /** The date the rate card took effect. Shown under the cost, so an old card is visible. */
  rateCard: string;
  gstPercent: number;
  markets: PricingMarket[];
} = {
  currency: 'USD',
  rateCard: '2026-10-01',
  gstPercent: 18,
  markets: [
    { id: 'IN', name: 'India', dialCode: '91', rates: { Marketing: 0.0118, Utility: 0.0014, Authentication: 0.0014 } },
    { id: 'NA', name: 'North America', dialCode: '1', rates: { Marketing: 0.025, Utility: 0.0034, Authentication: null } },
  ],
};
