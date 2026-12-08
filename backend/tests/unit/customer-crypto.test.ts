import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createCustomerCrypto, isSealed, parseCustomerDataKey } from '../../src/lib/customer-crypto';

/** Customer names and phones at rest (docs/customer-data-encryption.md). Pure, no env or database. */

const KEY = randomBytes(32);
const PHONE = '+919876543210';

describe('customer data encryption', () => {
  const c = createCustomerCrypto(KEY);

  it('gives back exactly what was put in, in any script', () => {
    for (const name of ['Riya Shah', 'रिया शाह', 'José 👩‍🦱', ' leading and trailing ', 'a']) {
      expect(c.unseal(c.seal(name))).toBe(name);
    }
    expect(c.unseal(c.sealPhone(PHONE))).toBe(PHONE);
  });

  it('leaves nothing readable in the stored value', () => {
    const stored = [c.seal('Riya Shah'), c.sealPhone(PHONE)];
    for (const value of stored) expect(value).toMatch(/^enc1:[A-Za-z0-9_-]+$/);
    const raw = stored.map((v) => Buffer.from(v.slice(5), 'base64url').toString('latin1')).join();
    expect(raw).not.toContain('Riya');
    expect(raw).not.toContain('9876543210');
  });

  it('a phone always encrypts to the same value, so SQL can find it; a name never does', () => {
    expect(c.sealPhone(PHONE)).toBe(c.sealPhone(PHONE));
    expect(createCustomerCrypto(KEY).sealPhone(PHONE)).toBe(c.sealPhone(PHONE));
    expect(c.sealPhone('+919876543211')).not.toBe(c.sealPhone(PHONE));
    expect(c.seal('Riya')).not.toBe(c.seal('Riya'));
  });

  it('empty stays empty: "no phone" is something the database is asked about', () => {
    expect(c.seal(null)).toBeNull();
    expect(c.sealPhone(undefined)).toBeNull();
    expect(c.sealPhone('')).toBe('');
    expect(c.unseal(null)).toBeNull();
    expect(c.unseal('')).toBe('');
  });

  it('a row saved before encryption reads as it is', () => {
    expect(c.unseal('Riya Shah')).toBe('Riya Shah');
    expect(c.unseal(PHONE)).toBe(PHONE);
  });

  it('refuses another key and a changed value, rather than showing something wrong', () => {
    const sealed = c.seal('Riya');
    expect(() => createCustomerCrypto(randomBytes(32)).unseal(sealed)).toThrow(/wrong ENCRYPTION_DATA_KEY/);
    const last = sealed.at(-2) === 'A' ? 'B' : 'A';
    expect(() => c.unseal(sealed.slice(0, -2) + last + sealed.slice(-1))).toThrow(/wrong ENCRYPTION_DATA_KEY/);
    expect(() => c.unseal('enc1:short')).toThrow(/wrong ENCRYPTION_DATA_KEY/);
  });

  // Someone with a stolen copy of the database must not be able to check in as "enc1:…" and have the
  // store's own screens read it out to them.
  it('never opens an encrypted value that a person typed in', () => {
    const stolen = c.seal('Someone else');
    const typed = c.seal(stolen);
    expect(typed).not.toBe(stolen);
    expect(c.unseal(typed)).toBe(stolen);

    const stolenPhone = c.sealPhone(PHONE);
    expect(c.phoneMatches(stolenPhone)).not.toContain(stolenPhone);
  });

  it('looks a phone up both encrypted and as it was saved before', () => {
    expect(c.phoneMatches(PHONE)).toEqual([c.sealPhone(PHONE), PHONE]);
    expect(c.phoneMatches(null)).toEqual([]);
    expect(c.phoneMatches('')).toEqual([]);
  });

  it('without a key (unit tests only) values pass through, and an encrypted one is an error', () => {
    const none = createCustomerCrypto(null);
    expect(none.seal('Riya')).toBe('Riya');
    expect(none.sealPhone(PHONE)).toBe(PHONE);
    expect(none.phoneMatches(PHONE)).toEqual([PHONE]);
    expect(() => none.unseal(c.seal('Riya'))).toThrow(/ENCRYPTION_DATA_KEY is not set/);
  });

  it('a key is 32 bytes in base64, nothing else', () => {
    expect(parseCustomerDataKey(KEY.toString('base64'))).toEqual(KEY);
    expect(parseCustomerDataKey(KEY.toString('base64url'))).toEqual(KEY);
    for (const bad of ['', 'change-me', randomBytes(16).toString('base64'), KEY.toString('hex'), 'not base64 !!']) {
      expect(parseCustomerDataKey(bad)).toBeNull();
    }
  });

  it('knows an encrypted value when it sees one', () => {
    expect(isSealed(c.seal('Riya'))).toBe(true);
    expect(isSealed('Riya')).toBe(false);
    expect(isSealed(null)).toBe(false);
  });
});
