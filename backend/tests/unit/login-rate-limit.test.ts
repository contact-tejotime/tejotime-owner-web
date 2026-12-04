import express from 'express';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The login limiters count WRONG PASSWORDS ONLY (client, 2026-12-04): 10 refused attempts per
 * 5 minutes per (IP, number), behind 60 refused per 5 minutes per IP. A sign-in that works never
 * uses one up.
 *
 * Two bugs this pins, both seen as "Too many requests" on the admin panel's sign-in:
 * - every attempt counted, successful ones included;
 * - admin login posts `mobile`, the limiter read only `phone`, so every admin shared the key
 *   "<ip>:nophone" — and the admin panel calls the API from its own server, so that was one
 *   bucket of 10 for every admin on the platform.
 *
 * The real routers, limiters, login services and error handler; only the data layer is stubbed
 * (no DB, no server). The running-API counterpart is backend/scripts/smoke-login-limit.mjs.
 */

const { one, many, exec, transaction, callRpc, state } = vi.hoisted(() => ({
  one: vi.fn(),
  many: vi.fn(),
  exec: vi.fn(async () => 0),
  transaction: vi.fn(),
  callRpc: vi.fn(),
  state: { dbDown: false },
}));

// Only the data layer is stubbed. A partial mock of a service via importOriginal loads a second
// copy of domain/errors after resetModules, and the error handler's `instanceof AppError` would
// then turn every 401 into a 500 (see demo-stores-admin.test.ts).
vi.mock('../../src/db/pool', () => ({ exec, many, one, transaction, pool: { on: vi.fn() } }));
vi.mock('../../src/db/rpc', () => ({ callRpc }));

const PEPPER = 'test-pepper';
const RIGHT = 'right-password';
const WRONG = 'wrong-password';
const HASH = bcrypt.hashSync(RIGHT + PEPPER, 4); // cost 4: the test runs ~300 compares

const OWNER_PHONE = '919000000001';
const OTHER_OWNER_PHONE = '919000000002';
const ADMIN_A = '917405399873';
const ADMIN_B = '917405399874';

function stubDb() {
  many.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (state.dbDown) throw new Error('connection terminated');
    if (sql.includes('from app_user u') && [OWNER_PHONE, OTHER_OWNER_PHONE].includes(String(params[0]))) {
      return [
        {
          id: `u-${params[0]}`,
          business_id: 'b1',
          phone: params[0],
          password_hash: HASH,
          role: 'owner',
          name: 'Owner',
          dark_mode: false,
          is_active: true,
          staff_id: null,
          is_super_owner: true,
        },
      ];
    }
    return [];
  });
  one.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('from admins')) {
      return [ADMIN_A, ADMIN_B].includes(String(params[0])) ? { mobile: params[0], password_hash: HASH } : null;
    }
    if (sql.includes('from business')) {
      return { id: 'b1', name: 'Shop', slug: 'shop', category: 'Salon', currency: 'INR', theme: null, themeColor: null, timezone: 'Asia/Kolkata' };
    }
    return null; // subscription → free plan
  });
}

describe('login rate limit: only wrong passwords count', { timeout: 60_000 }, () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // A fresh limiter module, and so a fresh in-memory store, for every case.
    vi.resetModules();
    state.dbDown = false;
    stubDb();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      LOG_LEVEL: 'fatal', // the deliberate 500s would otherwise print an error each
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
      S3_ENDPOINT: 'https://example.storageapi.dev',
      S3_ACCESS_KEY_ID: 'test-access-key-id',
      S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
      S3_BUCKET: 'test-bucket',
      JWT_ACCESS_SECRET: 'test-access-secret',
      JWT_REFRESH_SECRET: 'test-refresh-secret',
      CUSTOMER_TOKEN_SECRET: 'test-customer-secret',
      TICKET_URL_HMAC_SECRET: 'test-ticket-secret',
      PASSWORD_PEPPER: PEPPER,
      OTP_ENABLED: 'false',
    };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  async function app() {
    const { authRouter } = await import('../../src/modules/auth/auth.routes');
    const { adminRouter } = await import('../../src/modules/admin/admin.routes');
    const { errorHandler } = await import('../../src/middleware/error-handler');
    const { requestId } = await import('../../src/middleware/request-id');
    const a = express();
    a.use(express.json());
    a.use(requestId);
    a.use('/api/v1/auth', authRouter);
    a.use('/api/v1/admin', adminRouter);
    a.use(errorHandler);
    return a;
  }

  type App = Awaited<ReturnType<typeof app>>;
  const ownerLogin = (a: App, phone: string, password: string, extra: Record<string, unknown> = {}) =>
    request(a).post('/api/v1/auth/login').send({ phone, password, ...extra });
  const adminLogin = (a: App, mobile: string, password: string) =>
    request(a).post('/api/v1/admin/auth/login').send({ mobile, password });

  /** Sends `n` attempts one after another and returns their statuses. */
  async function statuses(n: number, attempt: (i: number) => Promise<{ status: number }>) {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push((await attempt(i)).status);
    return out;
  }
  const times = (n: number, status: number) => Array.from({ length: n }, () => status);

  describe('owner login (POST /auth/login)', () => {
    it('a sign-in that works never uses up an attempt', async () => {
      const a = await app();
      expect(await statuses(15, () => ownerLogin(a, OWNER_PHONE, RIGHT))).toEqual(times(15, 200));
      // All 10 refusals are still there after 15 successful sign-ins.
      expect(await statuses(10, () => ownerLogin(a, OWNER_PHONE, WRONG))).toEqual(times(10, 401));
      const blocked = await ownerLogin(a, OWNER_PHONE, WRONG);
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
    });

    it('10 wrong passwords block that number for the window, right password included; another number is untouched', async () => {
      const a = await app();
      expect(await statuses(10, () => ownerLogin(a, OWNER_PHONE, WRONG))).toEqual(times(10, 401));
      expect((await ownerLogin(a, OWNER_PHONE, RIGHT)).status).toBe(429);
      // The blocked 429s are not refusals either: they do not push the count further.
      expect((await ownerLogin(a, OTHER_OWNER_PHONE, WRONG)).status).toBe(401);
      expect((await ownerLogin(a, OTHER_OWNER_PHONE, RIGHT)).status).toBe(200);
    });

    it('a malformed body (400), the wrong Owner/Staff tab (403) and a server error (500) do not count', async () => {
      const a = await app();
      expect(await statuses(12, () => request(a).post('/api/v1/auth/login').send({ phone: OWNER_PHONE }))).toEqual(
        times(12, 400),
      );
      expect(await statuses(12, () => ownerLogin(a, OWNER_PHONE, RIGHT, { accountType: 'staff' }))).toEqual(
        times(12, 403),
      );
      state.dbDown = true;
      expect(await statuses(12, () => ownerLogin(a, OWNER_PHONE, RIGHT))).toEqual(times(12, 500));
      state.dbDown = false;
      expect(await statuses(10, () => ownerLogin(a, OWNER_PHONE, WRONG))).toEqual(times(10, 401));
      expect((await ownerLogin(a, OWNER_PHONE, WRONG)).status).toBe(429);
    });

    it('an unknown number counts like a wrong password', async () => {
      const a = await app();
      expect(await statuses(10, () => ownerLogin(a, '919000000099', RIGHT))).toEqual(times(10, 401));
      expect((await ownerLogin(a, '919000000099', RIGHT)).status).toBe(429);
    });

    it('the per-network ceiling (60 per 5 min) also counts only refusals', async () => {
      const a = await app();
      // More successful sign-ins than the ceiling, from one IP.
      expect(await statuses(65, () => ownerLogin(a, OWNER_PHONE, RIGHT))).toEqual(times(65, 200));
      // 60 refusals spread over 60 numbers: no number reaches its own 10, the network reaches 60.
      expect(await statuses(60, (i) => ownerLogin(a, `91800000${String(i).padStart(4, '0')}`, WRONG))).toEqual(
        times(60, 401),
      );
      expect((await ownerLogin(a, '918000009999', WRONG)).status).toBe(429);
    });
  });

  describe('admin login (POST /admin/auth/login)', () => {
    it('a sign-in that works never uses up an attempt', async () => {
      const a = await app();
      expect(await statuses(15, () => adminLogin(a, ADMIN_A, RIGHT))).toEqual(times(15, 200));
      expect(await statuses(10, () => adminLogin(a, ADMIN_A, WRONG))).toEqual(times(10, 401));
      expect((await adminLogin(a, ADMIN_A, WRONG)).status).toBe(429);
    });

    it('each mobile number has its own 10: one admin locked out does not lock out another', async () => {
      const a = await app();
      expect(await statuses(10, () => adminLogin(a, ADMIN_A, WRONG))).toEqual(times(10, 401));
      expect((await adminLogin(a, ADMIN_A, WRONG)).status).toBe(429);
      expect((await adminLogin(a, ADMIN_A, RIGHT)).status).toBe(429);
      // Same IP (the admin panel's server), a different admin.
      expect((await adminLogin(a, ADMIN_B, WRONG)).status).toBe(401);
      const ok = await adminLogin(a, ADMIN_B, RIGHT);
      expect(ok.status).toBe(200);
      expect(ok.body.token).toEqual(expect.any(String));
    });

    it('an unknown number counts like a wrong password', async () => {
      const a = await app();
      expect(await statuses(10, () => adminLogin(a, '910000000000', RIGHT))).toEqual(times(10, 401));
      expect((await adminLogin(a, '910000000000', RIGHT)).status).toBe(429);
    });

    it('OTP sign-in switched off (403) does not count against the number', async () => {
      const a = await app();
      const otp = await statuses(12, () =>
        request(a).post('/api/v1/admin/auth/verify-otp').send({ mobile: ADMIN_A, otp: '1234' }),
      );
      expect(otp).toEqual(times(12, 403));
      expect((await adminLogin(a, ADMIN_A, RIGHT)).status).toBe(200);
    });
  });
});
