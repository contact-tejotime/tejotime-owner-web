import { wacrmFetchOrThrow } from '@wacrm/data/client';

/**
 * A broadcast's audience (docs/wacrm.md "Broadcasts"). The CRM resolved it in the browser from
 * Supabase; WACRM's backend does it (`POST /broadcasts/audience` to count, `POST /broadcasts` to
 * send), over the stores, applying WhatsApp Messaging's own exclusions: opted out, invalid number,
 * a number outside WhatsApp's countries, a duplicate number. The CSV audience is gone: contacts are
 * stores, so there is no list to upload.
 */

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export type AudienceType = 'all' | 'tags' | 'custom_field';

export interface AudienceConfig {
  type: AudienceType;
  tagIds?: string[];
  customField?: CustomFieldFilter;
  excludeTagIds?: string[];
}

/** Why matched stores will not be messaged, by reason (`opted_out`, `invalid`, …). */
export type AudienceExclusions = Record<string, number>;

export interface AudiencePreview {
  /** Stores that will be messaged. */
  count: number;
  /** Stores the filters matched, before the exclusions. */
  matched: number;
  excluded: AudienceExclusions;
  /** More than a broadcast may reach (5,000 stores): it cannot be sent as it is. */
  truncated: boolean;
}

export function previewAudience(config: AudienceConfig): Promise<AudiencePreview> {
  return wacrmFetchOrThrow<AudiencePreview>('/broadcasts/audience', { method: 'POST', body: { audience: config } });
}

/** How many stores the broadcast will reach (the CRM's countAudience, now asked of the server). */
export async function countAudience(config: AudienceConfig): Promise<number> {
  return (await previewAudience(config)).count;
}
