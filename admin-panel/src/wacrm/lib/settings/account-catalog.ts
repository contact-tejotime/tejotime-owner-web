import { wacrmFetchOrThrow } from '@wacrm/data/client';
import type { MessageTemplate, Tag } from '@wacrm/types';

/**
 * The account's templates and tags, whole (the CRM paged through Supabase; WACRM's API returns the
 * full lists). The `accountId` argument is kept so callers need no change: there is one account.
 */

export async function fetchAccountTemplates(_accountId?: string): Promise<MessageTemplate[]> {
  return (await wacrmFetchOrThrow<{ templates: MessageTemplate[] }>('/templates')).templates;
}

export async function fetchAccountTags(_accountId?: string): Promise<Tag[]> {
  return wacrmFetchOrThrow<Tag[]>('/tags');
}
