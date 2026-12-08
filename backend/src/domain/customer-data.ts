import { env } from '../config/env';
import { createCustomerCrypto, parseCustomerDataKey } from '../lib/customer-crypto';

/**
 * Customer names and phones are encrypted in the database (docs/customer-data-encryption.md):
 *
 *   customer.name / .phone · appointment, queue_entry, appointment_series .customer_name /
 *   .customer_phone · notification.body / .to_address
 *
 * The rule: `seal` / `sealPhone` what a person typed, where it is written; `unseal` where a row becomes
 * a response, an event or a message. Code that copies one row's columns into another (a series into its
 * visits, a booking into the queue) carries the stored value as it is. SQL can therefore compare phones
 * for equality, and nothing else: no search, sort, or digits inside a query.
 *
 * Decrypt a value ONCE. A name someone typed as "enc1:…" is sealed like any other and opens to exactly
 * that text; opening it a second time would hand them whatever they pasted.
 */
export const { seal, sealPhone, unseal, phoneMatches } = createCustomerCrypto(
  parseCustomerDataKey(env.ENCRYPTION_DATA_KEY ?? ''),
);
