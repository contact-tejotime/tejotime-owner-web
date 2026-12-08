import { exec, one } from '../../db/pool';
import { phoneMatches, seal, sealPhone } from '../../domain/customer-data';
import { normalizePhone } from '../../lib/phone';

/** Find a customer by phone within a business, or create a lightweight record. */
export async function findOrCreateCustomer(
  businessId: string,
  name: string,
  phoneRaw: string | null | undefined,
): Promise<string | null> {
  const phone = phoneRaw ? normalizePhone(phoneRaw) : null;
  if (!phone) return null;

  const existing = await findCustomerIdByPhone(businessId, phone);
  if (existing) return existing;

  // Encrypted before the try: its catch means "someone else just inserted them", nothing else.
  const row = [businessId, seal(name), sealPhone(phone)];
  try {
    const created = await one<{ id: string }>(
      'insert into customer (business_id, name, phone) values ($1, $2, $3) returning id',
      row,
    );
    return created?.id ?? null;
  } catch {
    // Unique race — re-select.
    return findCustomerIdByPhone(businessId, phone);
  }
}

/** A store's customer with this (normalised) number. Matches a row saved before encryption too. */
export async function findCustomerIdByPhone(businessId: string, phone: string): Promise<string | null> {
  const row = await one<{ id: string }>(
    'select id from customer where business_id = $1 and phone = any($2::text[])',
    [businessId, phoneMatches(phone)],
  );
  return row?.id ?? null;
}

/**
 * Stamp website SMS consent. Sets opt-in if this is the first time, and clears a
 * prior STOP so a later checked box is a real re-consent (Twilio START equivalent).
 */
export async function recordSmsOptIn(businessId: string, customerId: string): Promise<void> {
  await exec(
    `update customer
        set sms_opt_in_at = coalesce(sms_opt_in_at, now()),
            sms_opt_out_at = null,
            updated_at = now()
      where id = $1 and business_id = $2`,
    [customerId, businessId],
  );
}

/**
 * Stamp the post-visit review consent (migration 0032). Kept apart from recordSmsOptIn because the
 * review text is marketing — today one page box sets both, but the record stays separable. It
 * also clears a prior STOP, since ticking the box is a fresh consent to be texted.
 */
export async function recordReviewSmsOptIn(businessId: string, customerId: string): Promise<void> {
  await exec(
    `update customer
        set review_sms_opt_in_at = coalesce(review_sms_opt_in_at, now()),
            sms_opt_out_at = null,
            updated_at = now()
      where id = $1 and business_id = $2`,
    [customerId, businessId],
  );
}
