import { one } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { isDemoStore } from '../whatsapp-marketing/audience';

/**
 * WACRM's contacts ARE TejoTime's stores (docs/wacrm.md, client 2026-12-02): a contact's id is the
 * store's `business.id`, and nobody adds, imports, edits or deletes contacts here. Demo stores are
 * never contacts, so every route that takes a contact id answers 404 for one.
 */
export async function assertContact(businessId: string): Promise<void> {
  const row = await one<{ phone_full: string | null; slug: string | null }>('select phone_full, slug from business where id = $1', [
    businessId,
  ]);
  if (!row || isDemoStore(row)) throw Errors.notFound('Contact not found');
}

/** A unique-violation from Postgres (a duplicate name), for a 409 instead of a 500. */
export function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === '23505';
}

/** A foreign-key violation (a tag or field id that does not exist), for a 404 instead of a 500. */
export function isForeignKeyViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === '23503';
}
