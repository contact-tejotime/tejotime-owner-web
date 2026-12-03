import { wacrmFetchOrThrow } from '@wacrm/data/client';
import type { MessageTemplate } from '@wacrm/types';

/**
 * The account's templates, whole (the CRM paged through Supabase; WACRM's API returns the full
 * list). The `accountId` argument is kept so callers need no change: there is one account. The
 * tags loader went with the screens that used it (client, 2026-12-03: no tags).
 */

export async function fetchAccountTemplates(_accountId?: string): Promise<MessageTemplate[]> {
  return (await wacrmFetchOrThrow<{ templates: MessageTemplate[] }>('/templates')).templates;
}
