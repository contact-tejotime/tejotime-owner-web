/**
 * The sender number's health as WACRM's dashboard chip and Settings → Overview show it. Ported
 * as-is from the CRM's lib/whatsapp/phone-health.ts (MIT, docs/wacrm.md). Pure: no imports.
 */
export type QualityRating = 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';

export type MessagingLimit = { kind: 'tier'; perDay: number } | { kind: 'unlimited' };

export interface PhoneHealth {
  /** `disconnected`: no credentials in env. `unavailable`: Meta could not be asked. */
  state: 'connected' | 'disconnected' | 'unavailable';
  displayPhoneNumber: string | null;
  quality: QualityRating;
  limit: MessagingLimit | null;
}

export function parseQualityRating(raw: string | null | undefined): QualityRating {
  const value = (raw ?? '').toUpperCase();
  return value === 'GREEN' || value === 'YELLOW' || value === 'RED' ? value : 'UNKNOWN';
}

/** Meta's `TIER_1K` / `TIER_250` / `TIER_UNLIMITED` → a number a day, or unlimited. */
export function parseMessagingLimit(raw: string | null | undefined): MessagingLimit | null {
  if (!raw) return null;
  const value = raw.toUpperCase();
  if (value.includes('UNLIMITED')) return { kind: 'unlimited' };
  const match = /^TIER_(\d+)(K)?$/.exec(value);
  if (!match) return null;
  const perDay = Number(match[1]) * (match[2] ? 1000 : 1);
  return Number.isFinite(perDay) && perDay > 0 ? { kind: 'tier', perDay } : null;
}
