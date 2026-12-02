import { describe, expect, it, vi } from 'vitest';

// store-filters reads isoDateSchema from lib/report-window, which loads config/env: give the env
// validator what it requires before any import runs, so this needs no backend/.env (CI has none).
vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    DATABASE_URL: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/postgres',
    S3_ENDPOINT: process.env.S3_ENDPOINT || 'https://example.storageapi.dev',
    S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID || 'test-access-key-id',
    S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY || 'test-secret-access-key',
    S3_BUCKET: process.env.S3_BUCKET || 'test-bucket',
    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET || 'test-access-secret',
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'test-refresh-secret',
    CUSTOMER_TOKEN_SECRET: process.env.CUSTOMER_TOKEN_SECRET || 'test-customer-secret',
    TICKET_URL_HMAC_SECRET: process.env.TICKET_URL_HMAC_SECRET || 'test-ticket-secret',
  });
});

import { MARKETING_STOPPED_CODES, RATE_LIMIT_CODES, plainErrorReason } from '../../src/lib/whatsapp-errors';
import { buildStoreFilterSql, storeFiltersSchema } from '../../src/modules/whatsapp-marketing/store-filters';

/**
 * The Send tab's store filters (modules/whatsapp-marketing/store-filters.ts) and the Failed tab's
 * plain-English reasons (lib/whatsapp-errors.ts). The filter SQL is pinned as text here; the smoke
 * test (scripts/smoke-whatsapp-marketing.mjs) runs it against Postgres.
 */

const TZ = 'Asia/Kolkata';
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('storeFiltersSchema', () => {
  it('takes the query-string shape: blanks are no filter, lastStatus is comma-separated, days a number', () => {
    const f = storeFiltersSchema.parse({
      q: '  Sharp ',
      city: '',
      active: 'true',
      messaged: 'notInDays',
      days: '30',
      lastStatus: 'delivered,read',
      createdFrom: '2026-11-01',
    });
    expect(f).toMatchObject({ q: 'Sharp', active: 'true', messaged: 'notInDays', days: 30, lastStatus: ['delivered', 'read'] });
    expect(f.city).toBeUndefined();
  });

  it('takes the body shape too (an array for lastStatus)', () => {
    expect(storeFiltersSchema.parse({ lastStatus: ['failed'] }).lastStatus).toEqual(['failed']);
  });

  it('refuses nonsense', () => {
    expect(() => storeFiltersSchema.parse({ lastStatus: 'queued' })).toThrow();
    expect(() => storeFiltersSchema.parse({ createdFrom: '2026-02-30' })).toThrow();
    expect(() => storeFiltersSchema.parse({ days: '0' })).toThrow();
    expect(() => storeFiltersSchema.parse({ active: 'yes' })).toThrow();
  });
});

describe('buildStoreFilterSql', () => {
  it('no filters is every store', () => {
    expect(buildStoreFilterSql({}, TZ)).toEqual({ where: 'true', params: [] });
  });

  it('combines every filter with AND, all parameterised', () => {
    const { where, params } = buildStoreFilterSql(
      {
        q: 'cuts',
        city: 'Ahmedabad',
        area: 'Navrangpura',
        category: 'Salon & Barber',
        active: 'false',
        createdFrom: '2026-11-01',
        createdTo: '2026-11-30',
      },
      TZ,
    );
    expect(norm(where)).toBe(
      norm(`b.name ilike $1 and b.city = $2 and b.area = $3 and b.category = $4 and b.is_active = $5
        and b.created_at >= ($6::date)::timestamp at time zone $7
        and b.created_at < ($8::date + 1)::timestamp at time zone $9`),
    );
    expect(params).toEqual(['%cuts%', 'Ahmedabad', 'Navrangpura', 'Salon & Barber', false, '2026-11-01', TZ, '2026-11-30', TZ]);
  });

  it("filters on the store's own country by its calling code, with or without the +", () => {
    expect(storeFiltersSchema.parse({ country: '+91' }).country).toBe('91');
    expect(storeFiltersSchema.parse({ country: '1' }).country).toBe('1');
    expect(storeFiltersSchema.parse({ country: '' }).country).toBeUndefined();
    expect(() => storeFiltersSchema.parse({ country: 'IN' })).toThrow();
    const { where, params } = buildStoreFilterSql({ country: '91', city: 'Surat' }, TZ);
    expect(where).toBe('b.country_code = $1 and b.city = $2');
    expect(params).toEqual(['91', 'Surat']);
  });

  it('searches the phone numbers too once the search has 3+ digits, and escapes LIKE wildcards', () => {
    const phone = buildStoreFilterSql({ q: '98765' }, TZ);
    expect(norm(phone.where)).toBe('(b.name ilike $1 or b.phone_full like $2 or b.whatsapp_phone like $2)');
    expect(phone.params).toEqual(['%98765%', '%98765%']);
    expect(buildStoreFilterSql({ q: '50%_off' }, TZ).params[0]).toBe('%50\\%\\_off%');
  });

  it('"never messaged" and "not messaged in X days" ignore cancelled and skipped messages', () => {
    const never = norm(buildStoreFilterSql({ messaged: 'never' }, TZ).where);
    expect(never).toContain('not exists (select 1 from whatsapp_message m where m.business_id = b.id');
    expect(never).toContain("m.status not in ('cancelled', 'skipped')");

    const recent = buildStoreFilterSql({ messaged: 'notInDays', days: 14 }, TZ);
    expect(norm(recent.where)).toContain('coalesce(m.sent_at, m.created_at) >= now() - make_interval(days => $1)');
    expect(recent.params).toEqual([14]);
    // Without a number of days there is nothing to filter on.
    expect(buildStoreFilterSql({ messaged: 'notInDays' }, TZ).where).toBe('true');
  });

  it('"already received this template" includes or excludes, and needs the template', () => {
    const inc = buildStoreFilterSql({ receivedTemplate: 'include', template: 'intro' }, TZ);
    expect(norm(inc.where)).toMatch(/^exists \(select 1 from whatsapp_message m where m\.business_id = b\.id and m\.status in \('sent', 'delivered', 'read', 'replied'\) and m\.template_name = \$1\)$/);
    expect(inc.params).toEqual(['intro']);
    expect(norm(buildStoreFilterSql({ receivedTemplate: 'exclude', template: 'intro' }, TZ).where)).toMatch(/^not exists/);
    expect(buildStoreFilterSql({ receivedTemplate: 'include' }, TZ).where).toBe('true');
  });

  it('filters on the last message status, numbering after an offset', () => {
    const { where, params } = buildStoreFilterSql({ lastStatus: ['delivered', 'replied'] }, TZ, 3);
    expect(where).toBe('lm.status = any($3::text[])');
    expect(params).toEqual([['delivered', 'replied']]);
  });
});

describe('plainErrorReason', () => {
  it('maps the common Meta codes to something the owner can act on', () => {
    expect(plainErrorReason('131026')).toMatch(/Not on WhatsApp/);
    expect(plainErrorReason('132001')).toMatch(/Template not found/);
    expect(plainErrorReason('132015')).toMatch(/paused/);
    expect(plainErrorReason('130429')).toMatch(/Rate limit/);
    expect(plainErrorReason('131042')).toMatch(/Payment/);
    expect(plainErrorReason('interrupted')).toMatch(/not resent/);
  });

  it("falls back to Meta's own words, then to the code", () => {
    expect(plainErrorReason('999999', 'Something new')).toBe('Something new');
    expect(plainErrorReason('999999')).toBe('WhatsApp error 999999');
    expect(plainErrorReason(null)).toMatch(/without a reason/);
  });

  it('knows which codes are retried and which mean the store stopped our marketing', () => {
    expect(RATE_LIMIT_CODES.has('130429')).toBe(true);
    expect(RATE_LIMIT_CODES.has('131026')).toBe(false);
    expect(MARKETING_STOPPED_CODES.has('131050')).toBe(true);
  });
});
