import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Encryption of customer names and phone numbers at rest (docs/customer-data-encryption.md).
 *
 * Pure: no env, no database. The app's instance is bound to ENCRYPTION_DATA_KEY in
 * domain/customer-data.ts; db/encrypt-customers.ts makes its own.
 *
 * AES-256-GCM. A stored value is `enc1:` + base64url(iv ‖ tag ‖ ciphertext).
 *
 *  - `seal` (names, message texts): a random iv, so one name never looks the same twice.
 *  - `sealPhone`: the iv is an HMAC of the number, so one number ALWAYS gives the same value. That is
 *    what keeps `phone = …`, unique (business_id, phone) and "one open series per phone" working in
 *    SQL. It shows that two rows share a number, never which number. (Rails' deterministic encryption
 *    derives its iv the same way. An iv repeats only for an identical number, which GCM allows.)
 *
 * Sealing never skips a value that already looks sealed. If it did, anyone holding a stolen copy of
 * the database could type a scrambled value as their name at check-in and read it back in clear.
 */

export const SEALED_PREFIX = 'enc1:';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface CustomerCrypto {
  seal(value: string): string;
  seal(value: string | null | undefined): string | null;
  sealPhone(phone: string): string;
  sealPhone(phone: string | null | undefined): string | null;
  unseal(value: string): string;
  unseal(value: string | null | undefined): string | null;
  /** Every form a number may be stored in, for `phone = any($n::text[])`: sealed, or not yet converted. */
  phoneMatches(phone: string | null | undefined): string[];
}

export function isSealed(value: string | null | undefined): boolean {
  return !!value && value.startsWith(SEALED_PREFIX);
}

/** The 32-byte key from its base64 form, or null when it is not one. */
export function parseCustomerDataKey(base64: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(base64)) return null;
  const key = Buffer.from(base64, 'base64');
  return key.length === KEY_BYTES ? key : null;
}

/**
 * `key` null means no encryption: values pass through unchanged, and an already sealed one is an
 * error rather than scrambled text on someone's screen. Only unit tests run that way (config/env.ts).
 */
export function createCustomerCrypto(key: Buffer | null): CustomerCrypto {
  const derive = (info: string) => Buffer.from(hkdfSync('sha256', key!, Buffer.alloc(0), info, KEY_BYTES));
  const encKey = key && derive('tejotime/customer-data/encrypt/1');
  const phoneIvKey = key && derive('tejotime/customer-data/phone-iv/1');

  function encrypt(value: string, iv: Buffer): string {
    const cipher = createCipheriv('aes-256-gcm', encKey!, iv);
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return SEALED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }

  // Null and '' stay as they are: "no phone" is something SQL asks about (`customer_phone is not null`).
  function seal(value: string | null | undefined): any {
    if (!value) return value ?? null;
    return encKey ? encrypt(value, randomBytes(IV_BYTES)) : value;
  }

  function sealPhone(phone: string | null | undefined): any {
    if (!phone) return phone ?? null;
    if (!phoneIvKey) return phone;
    return encrypt(phone, createHmac('sha256', phoneIvKey).update(phone, 'utf8').digest().subarray(0, IV_BYTES));
  }

  function unseal(value: string | null | undefined): any {
    if (!value) return value ?? null;
    if (!isSealed(value)) return value; // a row from before encryption, not converted yet
    if (!encKey) throw new Error('Customer data is encrypted but ENCRYPTION_DATA_KEY is not set');
    try {
      const raw = Buffer.from(value.slice(SEALED_PREFIX.length), 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', encKey, raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('Customer data could not be decrypted: wrong ENCRYPTION_DATA_KEY, or a damaged value');
    }
  }

  function phoneMatches(phone: string | null | undefined): string[] {
    if (!phone) return [];
    if (!encKey) return [phone];
    // Typed text that looks sealed is never looked up as it is: copied from a stolen database, it
    // would find the customer it belongs to without knowing their number.
    return isSealed(phone) ? [sealPhone(phone)] : [sealPhone(phone), phone];
  }

  return { seal, sealPhone, unseal, phoneMatches };
}
