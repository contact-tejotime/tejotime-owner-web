import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCustomerCrypto } from '../../src/lib/customer-crypto';

/**
 * Customer names and phones are encrypted in the database (docs/customer-data-encryption.md): the
 * store's owner reads and searches them as before, what is saved is scrambled, and the platform's
 * admin gets neither (docs/admin-customer-data.md).
 *
 * The real routers with the database stubbed. The whole journey against a real one is
 * backend/scripts/smoke-customer-encryption.mjs.
 */

type Row = Record<string, any>;

const h = vi.hoisted(() => ({
  customers: [] as Row[],
  inserted: [] as unknown[][],
  updated: [] as unknown[][],
  one: vi.fn(),
  many: vi.fn(),
  callRpc: vi.fn(),
  allowedBusinessIds: vi.fn(),
}));

vi.mock('../../src/db/pool', () => ({
  exec: vi.fn(async () => 0),
  one: h.one,
  many: h.many,
  transaction: vi.fn(),
  pool: { on: vi.fn() },
}));
vi.mock('../../src/db/rpc', () => ({ callRpc: h.callRpc }));
vi.mock('../../src/modules/admin/admin.service', () => ({
  getActiveAdminByMobile: vi.fn(async () => ({ id: 'admin-1', mobile: '919999999999', name: 'Admin', role: 'owner' })),
  adminCanAccessBusiness: vi.fn(async () => true),
  allowedBusinessIds: h.allowedBusinessIds,
}));

const KEY = Buffer.alloc(32, 7);
const c = createCustomerCrypto(KEY);
const STORE = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';

const customer = (n: number, name: string, phone: string): Row => ({
  id: `c${n}c${n}c${n}c${n}-1111-4222-8333-444444444444`,
  business_id: 'b-1', name, phone, is_vip: false, visits_count: 1, total_spend_paise: '50000',
  last_visit_at: null, notes: null,
});

async function db(sql: string, p: unknown[] = []): Promise<Row[]> {
  if (sql.includes('select plan from subscription')) return [{ plan: 'free' }];
  if (sql.includes('select currency from business')) return [{ currency: 'INR' }];
  if (sql.includes('select count(*)::int as count from customer')) return [{ count: h.customers.length }];
  if (sql.includes('select id from customer where business_id = $1 and phone = any($2::text[])')) {
    return h.customers.filter((r) => (p[1] as string[]).includes(r.phone));
  }
  if (sql.includes('insert into customer')) {
    h.inserted.push(p);
    return [customer(8, p[1] as string, p[2] as string)];
  }
  if (sql.includes('update customer set')) {
    h.updated.push(p);
    return [customer(1, p[1] as string, c.sealPhone('+919876543210'))];
  }
  if (sql.includes('select * from customer where id = $1')) return h.customers.filter((r) => r.id === p[0]);
  if (sql.includes('select * from customer where business_id = $1')) return h.customers;
  // ---- admin ----
  if (sql.includes('select id, name, slug, timezone, currency from business')) {
    return [{ id: STORE, name: 'Sharp Cuts', slug: 'sharp-cuts', timezone: 'Asia/Kolkata', currency: 'INR' }];
  }
  if (sql.includes('select * from visit_commission')) {
    return [{
      visit_id: 'v-1', customer_id: h.customers[0].id, service_name: 'Haircut', staff_id: 's-1', amount_paise: 35000,
      rate_bp: null, commission_paise: null, refunded_at: null, completed_at: '2026-12-01T10:00:00.000Z',
    }];
  }
  if (sql.includes('select id, name from staff')) return [{ id: 's-1', name: 'Lisa' }];
  if (sql.includes('select id, name, slug, city, category, is_active, phone_full')) {
    return [
      { id: STORE, name: 'Sharp Cuts', slug: 'sharp-cuts', city: 'Surat', category: 'Salon', is_active: true, phone_full: '919399385943' },
      { id: 'demo', name: 'Willow', slug: 'willow', city: 'Austin', category: 'Salon', is_active: true, phone_full: '15125550101' },
    ];
  }
  if (sql.includes('as month, count(*)::int as count')) return [{ month: '2026-12', count: 4 }];
  if (sql.includes('count(*)::int as count')) return [{ count: 1 }];
  if (sql.includes('as commission')) return [{ commission: '0' }];
  throw new Error(`unexpected SQL: ${sql.replace(/\s+/g, ' ').slice(0, 90)}`);
}

describe('encrypted customers', { timeout: 30_000 }, () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
      S3_ENDPOINT: 'https://example.storageapi.dev',
      S3_ACCESS_KEY_ID: 'test-access-key-id',
      S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
      S3_BUCKET: 'test-bucket',
      JWT_ACCESS_SECRET: 'test-access-secret',
      JWT_REFRESH_SECRET: 'test-refresh-secret',
      CUSTOMER_TOKEN_SECRET: 'test-customer-secret',
      TICKET_URL_HMAC_SECRET: 'test-ticket-secret',
      ENCRYPTION_DATA_KEY: KEY.toString('base64'),
    };
    h.customers = [
      customer(1, c.seal('Riya Shah'), c.sealPhone('+919876543210')),
      customer(2, c.seal('Mohan'), c.sealPhone('+919800000001')),
      // Saved before encryption, not converted yet.
      customer(3, 'Shahid', '+917000000003'),
    ];
    h.inserted = [];
    h.updated = [];
    h.one.mockReset().mockImplementation(async (sql: string, p?: unknown[]) => (await db(sql, p))[0] ?? null);
    h.many.mockReset().mockImplementation(db);
    h.callRpc.mockReset().mockResolvedValue([]);
    h.allowedBusinessIds.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  async function app() {
    const { customersRouter } = await import('../../src/modules/customers/customers.routes');
    const { adminRouter } = await import('../../src/modules/admin/admin.routes');
    const { errorHandler, notFoundHandler } = await import('../../src/middleware/error-handler');
    const { requestId } = await import('../../src/middleware/request-id');
    const a = express();
    a.use(express.json());
    a.use(requestId);
    a.use('/customers', customersRouter);
    a.use('/admin', adminRouter);
    a.use(notFoundHandler);
    a.use(errorHandler);
    return a;
  }

  async function owner() {
    const { signAccessToken } = await import('../../src/modules/auth/token.service');
    return `Bearer ${signAccessToken({ userId: 'u-1', businessId: 'b-1', role: 'owner' as any, plan: 'free' as any, staffId: null })}`;
  }

  async function adminToken() {
    const { signAdminToken } = await import('../../src/modules/auth/token.service');
    return `Bearer ${signAdminToken('919999999999')}`;
  }

  describe('the store’s owner', () => {
    const names = async (query: string) => {
      const res = await request(await app()).get(`/customers${query}`).set('authorization', await owner());
      expect(res.status).toBe(200);
      return { names: res.body.data.map((r: Row) => r.name), res };
    };

    it('reads real names and numbers, converted or not', async () => {
      const { res } = await names('');
      expect(res.body.data.map((r: Row) => [r.name, r.phone])).toEqual([
        ['Riya Shah', '+919876543210'],
        ['Mohan', '+919800000001'],
        ['Shahid', '+917000000003'],
      ]);
    });

    it('searches part of a name in any case, or part of a number', async () => {
      expect((await names('?search=SHAH')).names).toEqual(['Riya Shah', 'Shahid']);
      expect((await names('?search=80000')).names).toEqual(['Mohan']);
      expect((await names('?search=nobody')).names).toEqual([]);
      // The scrambled text itself is never what is searched.
      expect((await names('?search=enc1')).names).toEqual([]);
    });

    it('counts every match, however few are shown', async () => {
      const { names: shown, res } = await names('?search=shah&limit=1');
      expect(shown).toEqual(['Riya Shah']);
      expect(res.body.meta).toMatchObject({ shown: 1, total: 2 });
    });

    it('saves a new customer scrambled, and is answered in clear', async () => {
      const res = await request(await app())
        .post('/customers')
        .set('authorization', await owner())
        .send({ name: 'Asha', phone: '+91 90000 00009' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ name: 'Asha', phone: '+919000000009' });
      const [, name, phone] = h.inserted[0] as string[];
      expect(name).toMatch(/^enc1:/);
      expect(c.unseal(name)).toBe('Asha');
      expect(phone).toBe(c.sealPhone('+919000000009'));
    });

    it('is told a number already exists, whether it was saved before or after encryption', async () => {
      for (const phone of ['+919876543210', '+917000000003']) {
        const res = await request(await app())
          .post('/customers')
          .set('authorization', await owner())
          .send({ name: 'Again', phone });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CUSTOMER_EXISTS');
      }
      expect(h.inserted).toEqual([]);
    });

    it('a scrambled value typed in as a name is kept as that text, never opened', async () => {
      const stolen = h.customers[1].name;
      const res = await request(await app())
        .patch(`/customers/${h.customers[0].id}`)
        .set('authorization', await owner())
        .send({ name: stolen });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe(stolen);
      expect(res.text).not.toContain('Mohan');
      expect((h.updated[0] as string[])[1]).not.toBe(stolen);
    });
  });

  describe('the platform’s admin', () => {
    it.each([
      `/admin/businesses/${STORE}/customers`,
      `/admin/businesses/${STORE}/customers/c1c1c1c1-1111-4222-8333-444444444444/visits`,
      `/admin/businesses/${STORE}/appointments`,
    ])('has no %s', async (path) => {
      const res = await request(await app()).get(path).set('authorization', await adminToken());
      expect(res.status).toBe(404);
      expect(h.many).not.toHaveBeenCalled();
    });

    it('sees a store’s visits without whose they were', async () => {
      const res = await request(await app())
        .get(`/admin/businesses/${STORE}/visits?from=2026-12-01&to=2026-12-02`)
        .set('authorization', await adminToken());
      expect(res.status).toBe(200);
      expect(Object.keys(res.body.data[0]).sort()).toEqual([
        'amount', 'commission', 'completedAt', 'id', 'rateBp', 'refunded', 'serviceName', 'staffName',
      ]);
      expect(res.text).not.toMatch(/customer|phone|enc1:/i);
    });

    it('gets new customers a month as counts, of the platform’s own stores only', async () => {
      const res = await request(await app()).get('/admin/analytics/overview').set('authorization', await adminToken());
      expect(res.status).toBe(200);
      expect(res.body.newCustomersByMonth).toEqual([{ month: '2026-12', count: 4 }]);
      expect(res.text).not.toContain('enc1:');
      const call = h.many.mock.calls.find(([sql]) => sql.includes('as month'))!;
      expect(call[1]).toEqual([[STORE], 'Asia/Kolkata']);
    });

    it('a new employee with no stores gets no customers, not everyone’s', async () => {
      h.allowedBusinessIds.mockResolvedValue([]);
      const res = await request(await app()).get('/admin/analytics/overview').set('authorization', await adminToken());
      expect(res.body.newCustomersByMonth).toEqual([]);
      expect(h.many).not.toHaveBeenCalled();
    });
  });
});

describe('ENCRYPTION_DATA_KEY', { timeout: 30_000 }, () => {
  const originalEnv = { ...process.env };
  const base = {
    LOG_LEVEL: 'error',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
    S3_ENDPOINT: 'https://example.storageapi.dev',
    S3_ACCESS_KEY_ID: 'x',
    S3_SECRET_ACCESS_KEY: 'x',
    S3_BUCKET: 'x',
    JWT_ACCESS_SECRET: 'test-access-secret',
    JWT_REFRESH_SECRET: 'test-refresh-secret',
    CUSTOMER_TOKEN_SECRET: 'test-customer-secret',
    TICKET_URL_HMAC_SECRET: 'test-ticket-secret',
  };

  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it.each([
    ['blank in production', { NODE_ENV: 'production', ENCRYPTION_DATA_KEY: '' }],
    ['blank on a developer’s machine', { NODE_ENV: 'development', ENCRYPTION_DATA_KEY: '' }],
    ['too short', { NODE_ENV: 'production', ENCRYPTION_DATA_KEY: 'c2hvcnQ=' }],
    ['too short even in tests', { NODE_ENV: 'test', ENCRYPTION_DATA_KEY: 'c2hvcnQ=' }],
  ])('%s: the API does not start', async (_name, vars) => {
    process.env = { ...originalEnv, ...base, ...vars };
    await expect(import('../../src/config/env')).rejects.toThrow('exit');
  });

  it('a real one starts it', async () => {
    process.env = { ...originalEnv, ...base, NODE_ENV: 'production', ENCRYPTION_DATA_KEY: KEY.toString('base64') };
    const { env } = await import('../../src/config/env');
    expect(env.ENCRYPTION_DATA_KEY).toBe(KEY.toString('base64'));
  });

  describe('is checked against the database before the API takes traffic', () => {
    async function fits(query: () => Promise<Row[]>) {
      process.env = { ...originalEnv, ...base, NODE_ENV: 'test', ENCRYPTION_DATA_KEY: KEY.toString('base64') };
      h.many.mockReset().mockImplementation(query);
      const { customerDataKeyFits } = await import('../../src/observability/customer-data-key');
      return customerDataKeyFits();
    }
    const other = createCustomerCrypto(Buffer.alloc(32, 9));

    it('yes when it opens what is there', async () => {
      expect(await fits(async () => [{ phone: c.sealPhone('+919876543210') }])).toBe(true);
    });

    it('no when the customers were encrypted with another key', async () => {
      expect(await fits(async () => [{ phone: other.sealPhone('+919876543210') }])).toBe(false);
    });

    it('one damaged row does not stop the API', async () => {
      expect(await fits(async () => [{ phone: 'enc1:damaged' }, { phone: c.sealPhone('+919876543210') }])).toBe(true);
    });

    it('yes when nothing is encrypted yet, or the database is down: /healthz must still come up', async () => {
      expect(await fits(async () => [])).toBe(true);
      expect(await fits(async () => Promise.reject(new Error('ECONNREFUSED')))).toBe(true);
    });
  });
});
