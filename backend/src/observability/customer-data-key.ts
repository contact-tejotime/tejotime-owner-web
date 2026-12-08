import { logger } from '../config/logger';
import { many } from '../db/pool';
import { unseal } from '../domain/customer-data';
import { SEALED_PREFIX } from '../lib/customer-crypto';

/**
 * Is ENCRYPTION_DATA_KEY the key of the database we are connected to? (docs/customer-data-encryption.md)
 *
 * Asked once, before the server takes any traffic. A wrong key doesn't only break reading: every
 * customer saved with it would be unreadable to the server holding the right one, and preprod's
 * database is shared with developers' machines.
 *
 * One value that opens proves the key; a few are tried, so a single damaged row can't stop the API.
 * Also true when nothing is encrypted yet, and when the database can't be reached: /healthz must come
 * up without one (CLAUDE.md §9), and nothing can be written to it meanwhile.
 */
export async function customerDataKeyFits(): Promise<boolean> {
  let rows: { phone: string }[];
  try {
    rows = await many<{ phone: string }>(
      'select phone from customer where left(phone, $1) = $2 order by created_at desc limit 5',
      [SEALED_PREFIX.length, SEALED_PREFIX],
    );
  } catch (err) {
    logger.warn({ err }, 'Could not check ENCRYPTION_DATA_KEY against the database');
    return true;
  }
  const opens = (value: string) => {
    try {
      unseal(value);
      return true;
    } catch {
      return false;
    }
  };
  return rows.length === 0 || rows.some((r) => opens(r.phone));
}
