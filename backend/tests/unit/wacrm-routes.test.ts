import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * WACRM API (/admin/wacrm/*, docs/wacrm.md) through the real admin router and error handler.
 * Stubbed: the database and the admin identity lookup (so the role can be flipped), and global
 * fetch (Meta). Proves:
 *   - EVERY route is 401 without an admin token and 403 for an EMPLOYEE admin. The list is read
 *     from the router itself, so a route added later cannot slip past this test;
 *   - the session reads (/me, /members, /health, /settings) and their validation.
 * The real SQL and the end-to-end flows are covered by scripts/smoke-wacrm.mjs.
 */

const { adminState, many, one, exec, transaction } = vi.hoisted(() => ({
  adminState: { role: 'owner' as 'owner' | 'employee' },
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  exec: vi.fn(async () => 0),
  transaction: vi.fn(),
}));

vi.mock('../../src/db/pool', () => ({ exec, many, one, transaction, pool: { on: vi.fn() } }));

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
vi.mock('../../src/modules/admin/admin.service', () => ({
  getActiveAdminByMobile: vi.fn(async () => ({ id: ADMIN_ID, mobile: '919399385943', name: 'A', role: adminState.role })),
}));

const BASE = '/api/v1/admin/wacrm';
const UUID = '11111111-1111-4111-8111-111111111111';

const TEST_ENV = {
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
  PUBLIC_WEB_URL: 'https://www.tejotime.com',
  // Explicit: dotenv would otherwise fill these from backend/.env.
  WHATSAPP_ENABLED: 'false',
  WHATSAPP_ACCESS_TOKEN: 'EAAG-test',
  WHATSAPP_PHONE_NUMBER_ID: 'customer-sender',
  WHATSAPP_MARKETING_PHONE_NUMBER_ID: 'marketing-sender',
  WHATSAPP_API_BASE_URL: 'https://graph.facebook.com',
  WHATSAPP_API_VERSION: 'v23.0',
  WHATSAPP_COUNTRY_CODES: '91',
  WHATSAPP_TEST_TO: '',
  WHATSAPP_WABA_ID: '555000777',
  WHATSAPP_APP_ID: '',
};

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Every route on the WACRM router, as [method, concrete path]: params become a uuid. */
async function routeTable(): Promise<[Method, string][]> {
  // The env first: importing the router boots the zod env validator.
  process.env = { ...process.env, ...TEST_ENV };
  const { wacrmRouter } = await import('../../src/modules/wacrm');
  const out: [Method, string][] = [];
  for (const layer of (wacrmRouter as unknown as { stack: { route?: { path: string; methods: Record<string, boolean> } }[] }).stack) {
    if (!layer.route) continue;
    const path = layer.route.path.replace(/:[A-Za-z]+(\([^)]*\))?/g, UUID).replace(/\*/g, 'wacrm/inbound/x.jpg');
    for (const m of Object.keys(layer.route.methods)) out.push([m as Method, path]);
  }
  return out;
}

describe('WACRM routes', { timeout: 60_000 }, () => {
  const originalEnv = { ...process.env };

  async function app(env: Record<string, string> = {}) {
    process.env = { ...originalEnv, ...TEST_ENV, ...env };
    const { adminRouter } = await import('../../src/modules/admin/admin.routes');
    const { errorHandler } = await import('../../src/middleware/error-handler');
    const { requestId } = await import('../../src/middleware/request-id');
    const a = express();
    a.use(express.json());
    a.use(requestId);
    a.use('/api/v1/admin', adminRouter);
    a.use(errorHandler);
    return a;
  }

  async function call(method: Method, path: string, body?: object, env?: Record<string, string>) {
    const a = await app(env);
    const { signAdminToken } = await import('../../src/modules/auth/token.service');
    const r = request(a)[method](BASE + path).set('authorization', `Bearer ${signAdminToken('919399385943')}`);
    return body ? r.send(body) : r;
  }

  beforeEach(() => {
    vi.resetModules();
    adminState.role = 'owner';
    many.mockReset();
    many.mockResolvedValue([]);
    one.mockReset();
    one.mockResolvedValue(null);
    exec.mockClear();
    transaction.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
  });

  it('401 on every route without an admin token, and for a store owner’s token', async () => {
    const a = await app();
    const { signAccessToken } = await import('../../src/modules/auth/token.service');
    const owner = signAccessToken({ userId: UUID, businessId: UUID, role: 'owner', plan: 'free', isSuperOwner: true });
    const routes = await routeTable();
    expect(routes.length).toBeGreaterThan(0);
    for (const [method, path] of routes) {
      expect((await request(a)[method](BASE + path)).status, `${method} ${path}`).toBe(401);
      expect((await request(a)[method](BASE + path).set('authorization', `Bearer ${owner}`)).status, `${method} ${path}`).toBe(401);
    }
  });

  it('403 for an employee admin on every route, before any data is read or Meta is called', async () => {
    adminState.role = 'employee';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const routes = await routeTable();
    for (const [method, path] of routes) {
      vi.resetModules();
      const res = await call(method, path, {});
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(many).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the route table has every area mounted', async () => {
    const paths = new Set((await routeTable()).map(([m, p]) => `${m} ${p}`));
    for (const expected of [
      'get /me',
      'get /health',
      'get /members',
      'get /settings',
      'put /settings',
      'post /auto-reply/try',
      'get /tags',
      `post /contacts/${UUID}/notes`,
      'get /quick-replies',
      'post /uploads/sign',
      'get /templates',
      'post /templates/sync',
      'post /templates',
      `patch /templates/${UUID}`,
      `delete /templates/${UUID}`,
      'get /contacts',
      'get /conversations',
      'post /send',
      'post /react',
      'get /events',
      'get /pipelines',
      'post /deals',
      'get /broadcasts',
      'post /broadcasts/audience',
      'post /broadcasts',
      `post /broadcasts/${UUID}/send`,
      `post /broadcasts/${UUID}/retry-failed`,
      `delete /broadcasts/${UUID}`,
      'get /dashboard',
      'get /dashboard/activity',
    ]) {
      expect(paths.has(expected), expected).toBe(true);
    }
  });

  describe('session', () => {
    it('/me: the CRM profile and account as an owner, with the sender’s state from env', async () => {
      one.mockImplementation(async (sql: string) => {
        if (sql.includes('from admins')) {
          return { id: ADMIN_ID, name: 'Platform Owner', mobile: '919399385943', role: 'owner', created_at: new Date('2026-01-01T00:00:00Z') };
        }
        if (sql.includes('from wacrm_settings')) return { default_currency: 'INR', reply_target_minutes: 5 };
        return null;
      });
      const res = await call('get', '/me');
      expect(res.status).toBe(200);
      expect(res.body.profile).toMatchObject({ id: ADMIN_ID, full_name: 'Platform Owner', account_role: 'owner' });
      expect(res.body.account).toMatchObject({ name: 'TejoTime', default_currency: 'INR' });
      // WHATSAPP_ENABLED is off in TEST_ENV: WACRM, like WhatsApp Messaging, needs only the credentials.
      expect(res.body.sending).toMatchObject({
        ready: true,
        testMode: false,
        separateSender: true,
        templatesReady: true,
        headerUploadsReady: false,
      });
      // No AUTOFILL_API_KEY in the tests (vitest.config.mts): the AI auto-reply can't be asked.
      expect(res.body.settings).toMatchObject({ reply_target_minutes: 5, auto_reply_ai_ready: false });
    });

    it('/members: the active owner admins, read-only', async () => {
      many.mockResolvedValueOnce([
        { id: ADMIN_ID, name: 'Platform Owner', mobile: '919399385943', created_at: new Date('2026-01-01T00:00:00Z') },
      ]);
      const res = await call('get', '/members');
      expect(res.status).toBe(200);
      expect(res.body.members).toEqual([
        {
          user_id: ADMIN_ID,
          full_name: 'Platform Owner',
          email: null,
          avatar_url: null,
          role: 'owner',
          joined_at: '2026-01-01T00:00:00.000Z',
          mobile: '919399385943',
        },
      ]);
      expect(String(many.mock.calls[0][0])).toContain(`role = 'owner'`);
    });

    it('/health: "disconnected" without credentials, without asking Meta', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock as typeof fetch);
      const res = await call('get', '/health', undefined, { WHATSAPP_ACCESS_TOKEN: '' });
      expect(res.body).toEqual({ state: 'disconnected', displayPhoneNumber: null, quality: 'UNKNOWN', limit: null });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('/health: the marketing sender’s quality and tier', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string) => ({
          ok: true,
          status: 200,
          json: async () =>
            url.includes('messaging_limit')
              ? { whatsapp_business_manager_messaging_limit: 'TIER_1K' }
              : { id: 'marketing-sender', display_phone_number: '+91 99999 00000', quality_rating: 'yellow' },
        })) as typeof fetch,
      );
      const res = await call('get', '/health');
      expect(res.body).toEqual({
        state: 'connected',
        displayPhoneNumber: '+91 99999 00000',
        quality: 'YELLOW',
        limit: { kind: 'tier', perDay: 1000 },
      });
    });

    it('PUT /settings: a 3-letter currency and a 1–1440 minute reply target, nothing else', async () => {
      one.mockResolvedValue({ default_currency: 'USD', reply_target_minutes: 10, auto_reply_enabled: false, auto_reply_text: '' });
      const ok = await call('put', '/settings', { default_currency: 'usd', reply_target_minutes: 10 });
      expect(ok.status).toBe(200);
      // Fields left out are null, so the stored auto-reply is kept (coalesce).
      expect(one.mock.calls.at(-1)?.[1]).toEqual(['USD', 10, null, null, null]);
      expect((await call('put', '/settings', { default_currency: 'RUPEES' })).status).toBe(400);
      expect((await call('put', '/settings', { reply_target_minutes: 0 })).status).toBe(400);
      expect((await call('put', '/settings', { whatsapp_access_token: 'x' })).status).toBe(400);
    });

    it('PUT /settings: the auto-reply wait is its own, 0 (straight away) to 1440 minutes', async () => {
      one.mockResolvedValue({ default_currency: 'INR', reply_target_minutes: 5, auto_reply_delay_minutes: 0 });
      const ok = await call('put', '/settings', { auto_reply_delay_minutes: 0 });
      expect(ok.status).toBe(200);
      // 0 is sent as 0, not dropped as "left out"; the dashboard's reply target stays untouched (null).
      expect(one.mock.calls.at(-1)?.[1]).toEqual([null, null, null, null, 0]);
      expect((await call('put', '/settings', { auto_reply_delay_minutes: 1440 })).status).toBe(200);
      expect((await call('put', '/settings', { auto_reply_delay_minutes: -1 })).status).toBe(400);
      expect((await call('put', '/settings', { auto_reply_delay_minutes: 1441 })).status).toBe(400);
      expect((await call('put', '/settings', { auto_reply_delay_minutes: 2.5 })).status).toBe(400);
    });

    it('PUT /settings: the AI auto-reply switches on with no text when the backend has its key (0061)', async () => {
      one.mockResolvedValue({ default_currency: 'INR', reply_target_minutes: 5, auto_reply_enabled: true, auto_reply_text: '' });
      const ok = await call('put', '/settings', { auto_reply_enabled: true }, { AUTOFILL_API_KEY: 'test-groq-key' });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ auto_reply_enabled: true, auto_reply_ai_ready: true });
      expect(one.mock.calls.at(-1)?.[1]).toEqual([null, null, true, null, null]);
      // The retired text is still accepted (a panel tab opened before the deploy sends it), within 1024.
      expect((await call('put', '/settings', { auto_reply_text: '  Hello  ' })).status).toBe(200);
      expect(one.mock.calls.at(-1)?.[1]).toEqual([null, null, null, 'Hello', null]);
      expect((await call('put', '/settings', { auto_reply_enabled: 'yes' })).status).toBe(400);
      expect((await call('put', '/settings', { auto_reply_text: 'x'.repeat(1025) })).status).toBe(400);
    });

    it('PUT /settings: switching the AI auto-reply on without AUTOFILL_API_KEY is a 400 in plain words, nothing saved', async () => {
      const res = await call('put', '/settings', { auto_reply_enabled: true }, { AUTOFILL_API_KEY: '' });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/AUTOFILL_API_KEY/);
      expect(one).not.toHaveBeenCalled();
      // Switching it off, or the other settings, never need the key.
      one.mockResolvedValue({ default_currency: 'INR', reply_target_minutes: 5, auto_reply_enabled: false, auto_reply_text: '' });
      const off = await call('put', '/settings', { auto_reply_enabled: false, reply_target_minutes: 7 });
      expect(off.status).toBe(200);
      expect(off.body.auto_reply_ai_ready).toBe(false);
    });
  });

  describe('AI auto-reply: Try a message', () => {
    const groq = (content: string | null, status = 200) =>
      vi.fn(async () =>
        new Response(JSON.stringify(status === 200 ? { choices: [{ message: { content } }] } : { error: { message: 'rate limited' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );

    it('says what the AI would do with a store message, sending and storing nothing', async () => {
      const fetchMock = groq('{"action":"skip","kind":"automated","reply":""}');
      vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
      const res = await call('post', '/auto-reply/try', { text: '  Welcome to Kriva Skin & Hair Clinic  ' }, {
        AUTOFILL_API_KEY: 'test-groq-key',
        AUTOFILL_MODEL: 'openai/gpt-oss-120b',
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ action: 'skip', kind: 'automated', reply: '', reason: null });
      // Groq's chat completions, with the AUTOFILL key and model, asking for a JSON object.
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
      expect((init.headers as Record<string, string>).authorization).toBe('Bearer test-groq-key');
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ model: 'openai/gpt-oss-120b', temperature: 0, reasoning_effort: 'low', response_format: { type: 'json_object' } });
      expect(body.messages[1].content).toContain('[Business, NEW] Welcome to Kriva Skin & Hair Clinic');
      expect(many).not.toHaveBeenCalled();
      expect(one).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    });

    it('shows the reply it would send, and a refused one with its reason', async () => {
      vi.stubGlobal('fetch', groq('{"action":"reply","kind":"question","reply":"TejoTime is an online booking system. When can we call you?"}') as unknown as typeof fetch);
      const ok = await call('post', '/auto-reply/try', { text: 'how does this work?' }, { AUTOFILL_API_KEY: 'k' });
      expect(ok.body).toEqual({
        action: 'reply',
        kind: 'question',
        reply: 'TejoTime is an online booking system. When can we call you?',
        reason: null,
      });
      vi.resetModules();
      vi.stubGlobal('fetch', groq('{"action":"reply","kind":"question","reply":"Only Rs 499 a month"}') as unknown as typeof fetch);
      const priced = await call('post', '/auto-reply/try', { text: 'price?' }, { AUTOFILL_API_KEY: 'k' });
      expect(priced.body).toEqual({ action: 'rejected', kind: 'question', reply: '', reason: 'price' });
    });

    // Owner, 2026-12-15: no store-kind picker here. A try is always "any business"; a real chat gets the
    // store's own name and category.
    it('tries it as any business, never as a salon, and takes the text only', async () => {
      const fetchMock = groq('{"action":"reply","kind":"question","reply":"Your customers book online. When can we call you?"}');
      vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
      const res = await call('post', '/auto-reply/try', { text: 'How thi work' }, { AUTOFILL_API_KEY: 'k' });
      expect(res.status).toBe(200);
      const user = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).messages[1].content as string;
      expect(user).toContain('Business: (name and kind of business unknown)');
      expect((await call('post', '/auto-reply/try', { text: 'hi', category: 'Hospital' })).status).toBe(400);
    });

    it('503 without AUTOFILL_API_KEY or while the model is rate-limited, 502 when it answers nothing usable, 400 for no text', async () => {
      const fetchMock = groq(null, 429);
      vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
      const none = await call('post', '/auto-reply/try', { text: 'hi' }, { AUTOFILL_API_KEY: '' });
      expect(none.status).toBe(503);
      expect(none.body.error.code).toBe('AI_NOT_CONFIGURED');
      expect(fetchMock).not.toHaveBeenCalled();
      vi.resetModules();
      const busy = await call('post', '/auto-reply/try', { text: 'hi' }, { AUTOFILL_API_KEY: 'k' });
      expect(busy.status).toBe(503);
      expect(busy.body.error.code).toBe('AI_BUSY');
      vi.resetModules();
      vi.stubGlobal('fetch', groq('not json at all') as unknown as typeof fetch);
      const nonsense = await call('post', '/auto-reply/try', { text: 'hi' }, { AUTOFILL_API_KEY: 'k' });
      expect(nonsense.status).toBe(502);
      expect(nonsense.body.error.code).toBe('AI_UNAVAILABLE');
      expect((await call('post', '/auto-reply/try', { text: '   ' })).status).toBe(400);
      expect((await call('post', '/auto-reply/try', { text: 'x'.repeat(1001) })).status).toBe(400);
      expect((await call('post', '/auto-reply/try', { text: 'hi', send: true })).status).toBe(400);
    });
  });

  describe('catalogue', () => {
    it('a duplicate tag name is a 409, not a 500', async () => {
      one.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
      const res = await call('post', '/tags', { name: 'VIP' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TAG_EXISTS');
    });

    it('a demo store is not a contact: 404 for its tags, notes and values', async () => {
      process.env = { ...process.env, ...TEST_ENV };
      const { DEMO_STORES } = await import('../../src/domain/demo-stores');
      const demoPhone = DEMO_STORES[0].phone;
      one.mockImplementation(async (sql: string) => (sql.includes('from business') ? { phone_full: demoPhone, slug: 'x' } : null));
      for (const [method, path, body] of [
        ['get', `/contacts/${UUID}/tags`, undefined],
        ['post', `/contacts/${UUID}/notes`, { note_text: 'hello' }],
        ['get', `/contacts/${UUID}/custom-values`, undefined],
      ] as const) {
        vi.resetModules();
        const res = await call(method, path, body);
        expect(res.status, `${method} ${path}`).toBe(404);
      }
      expect(exec).not.toHaveBeenCalled();
    });

    it('a contact is named without the " Owner" that Create store adds to the owner’s login', async () => {
      const stored = (id: string, owner_name: string | null, company: string) => ({
        id, company, slug: null, city: null, area: null, category: null, logo_url: null, is_active: true,
        created_at: new Date('2026-12-01T00:00:00Z'), updated_at: new Date('2026-12-01T00:00:00Z'),
        phone_full: '919000000001', whatsapp_phone: null, whatsapp_opted_out: false, whatsapp_invalid: false,
        whatsapp_interested: false, last_whatsapp_at: null, google_review_url: null, wa_number: '919000000001',
        owner_name, owner_email: null,
      });
      one.mockResolvedValueOnce({ n: '6' });
      many.mockResolvedValueOnce([
        stored('a', 'Sharp Cut Owner', 'Sharp Cut'),
        stored('b', 'Glow Studio owner ', 'Glow Studio'),
        stored('c', 'Ravi Kumar', 'Ravi’s Salon'),
        stored('d', 'Owner', 'Bare Store'),
        stored('e', null, 'No Login Store'),
        stored('f', 'Ravi Owner Kumar', 'Middle Word'),
      ]);
      const res = await call('get', '/contacts');
      expect(res.status).toBe(200);
      expect(res.body.contacts.map((c: { name: string }) => c.name)).toEqual([
        'Sharp Cut',
        'Glow Studio',
        'Ravi Kumar', // a real person's name is kept
        'Bare Store', // nothing but "Owner": the store's name
        'No Login Store',
        'Ravi Owner Kumar', // only a trailing "Owner" goes
      ]);
      expect(res.body.contacts[0].company).toBe('Sharp Cut');
    });
  });

  describe('templates', () => {
    const payload = {
      name: 'order_update',
      category: 'Utility',
      language: 'en_US',
      body_text: 'Hi {{1}}, your order is ready.',
      sample_values: { body: ['Asha'] },
    };

    function metaResponse(body: unknown, status = 200) {
      return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: new Headers() };
    }

    function stubMeta(handler: (url: string, init?: RequestInit) => unknown) {
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => metaResponse(handler(String(url), init)));
      vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
      return fetchMock;
    }

    const storedRow = (name: string) => ({
      id: UUID,
      name,
      language: 'en',
      category: 'Utility',
      header_type: null,
      header_content: null,
      header_handle: null,
      header_media_key: null,
      body_text: 'x',
      footer_text: null,
      buttons: null,
      sample_values: null,
      status: 'APPROVED',
      meta_template_id: '9',
      rejection_reason: null,
      quality_score: null,
      submission_error: null,
      last_submitted_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    });

    it('lists the stored templates with a lock on the ones TejoTime itself sends', async () => {
      many.mockResolvedValueOnce([storedRow('booking_cofirm'), storedRow('order_update')]);
      const res = await call('get', '/templates', undefined, { WHATSAPP_TEMPLATE_BOOKING_CONFIRMED: 'booking_cofirm' });
      expect(res.status).toBe(200);
      expect(res.body.templates.map((t: { name: string; protected: boolean }) => [t.name, t.protected])).toEqual([
        ['booking_cofirm', true],
        ['order_update', false],
      ]);
    });

    it('a protected template cannot be created, edited or deleted here (409), and Meta is never called', async () => {
      const fetchMock = stubMeta(() => ({}));
      const env = { WHATSAPP_TEMPLATE_REVIEW_REQUEST: 'review_request_v2' };
      const created = await call('post', '/templates', { ...payload, name: 'review_request_v2' }, env);
      expect(created.status).toBe(409);
      expect(created.body.error.code).toBe('TEMPLATE_PROTECTED');

      one.mockImplementation(async (sql: string) => (sql.includes('from wacrm_template') ? storedRow('review_request_v2') : null));
      vi.resetModules();
      expect((await call('patch', `/templates/${UUID}`, payload, env)).body.error.code).toBe('TEMPLATE_PROTECTED');
      vi.resetModules();
      expect((await call('delete', `/templates/${UUID}`, undefined, env)).body.error.code).toBe('TEMPLATE_PROTECTED');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    });

    it('Meta’s rules come back as 400s with the CRM’s wording', async () => {
      const res = await call('post', '/templates', { ...payload, body_text: 'Hi {{1}} and {{3}}' });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/contiguous/);
      vi.resetModules();
      expect((await call('post', '/templates', { ...payload, category: 'Authentication' })).status).toBe(400);
      vi.resetModules();
      expect((await call('post', '/templates', { ...payload, name: 'Has Caps' })).body.error.message).toMatch(/lowercase/);
    });

    it('without WHATSAPP_WABA_ID the manager is read-only: 409 TEMPLATES_NOT_CONFIGURED', async () => {
      const fetchMock = stubMeta(() => ({}));
      const env = { WHATSAPP_WABA_ID: '' };
      expect((await call('post', '/templates', payload, env)).body.error.code).toBe('TEMPLATES_NOT_CONFIGURED');
      vi.resetModules();
      expect((await call('post', '/templates/sync', undefined, env)).body.error.code).toBe('TEMPLATES_NOT_CONFIGURED');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('submit: Meta’s payload, then the row with Meta’s id and status', async () => {
      const fetchMock = stubMeta(() => ({ id: '1234567890', status: 'PENDING', category: 'UTILITY' }));
      one.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('insert into wacrm_template')) {
          return { ...storedRow(String(params![0])), language: params![1], status: params![11], meta_template_id: params![12] };
        }
        return null;
      });
      const res = await call('post', '/templates', payload);
      expect(res.status).toBe(201);
      expect(res.body.template).toMatchObject({ name: 'order_update', status: 'PENDING', meta_template_id: '1234567890' });
      const [url, init] = fetchMock.mock.calls[0];
      expect(String(url)).toContain('/555000777/message_templates');
      expect(JSON.parse(String(init?.body))).toEqual({
        name: 'order_update',
        category: 'UTILITY',
        language: 'en_US',
        components: [{ type: 'BODY', text: 'Hi {{1}}, your order is ready.', example: { body_text: [['Asha']] } }],
      });
      // jsonb columns go as JSON text, never as a Postgres array.
      const insert = one.mock.calls.find(([sql]) => String(sql).includes('insert into wacrm_template'))!;
      expect(insert[1]![10]).toBe(JSON.stringify({ body: ['Asha'] }));
    });

    it('submit refused by Meta: kept as a DRAFT with the reason, and the reason is the answer', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => metaResponse({ error: { code: 100, message: 'Invalid parameter' } }, 400)) as unknown as typeof fetch,
      );
      const saved: unknown[][] = [];
      one.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('insert into wacrm_template')) saved.push(params!);
        return null;
      });
      const res = await call('post', '/templates', payload);
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('META_REFUSED');
      expect(saved).toHaveLength(1);
      expect(saved[0][11]).toBe('DRAFT');
      expect(saved[0][13]).toBe(res.body.error.message);
    });

    it('a media header needs WHATSAPP_APP_ID (409) before anything reaches Meta', async () => {
      const fetchMock = stubMeta(() => ({}));
      const res = await call('post', '/templates', {
        ...payload,
        header_type: 'image',
        header_media_url: '/api/wacrm/media/wacrm/outbound/2026/12/a.jpg',
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TEMPLATE_HEADER_UPLOADS_OFF');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sync: every Meta template upserted by name + language; counts inserted and updated', async () => {
      stubMeta(() => ({
        data: [
          {
            id: '11',
            name: 'promo',
            language: 'en',
            status: 'APPROVED',
            category: 'MARKETING',
            quality_score: { score: 'GREEN' },
            components: [
              { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['https://scontent/x.jpg'] } },
              { type: 'BODY', text: 'Hi {{1}}', example: { body_text: [['Asha']] } },
              { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Stop' }] },
            ],
          },
          { id: '12', name: 'old', language: 'hi', status: 'REJECTED', category: 'UTILITY', rejected_reason: 'INVALID_FORMAT', components: [] },
        ],
      }));
      one.mockResolvedValueOnce({ inserted: true }).mockResolvedValueOnce({ inserted: false });
      const res = await call('post', '/templates/sync');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, total: 2, inserted: 1, updated: 1, errors: [], truncated: false });
      const first = one.mock.calls[0][1]!;
      expect(first.slice(0, 7)).toEqual(['promo', 'en', 'Marketing', 'image', null, 'https://scontent/x.jpg', 'Hi {{1}}']);
      expect(first[8]).toBe(JSON.stringify([{ type: 'QUICK_REPLY', text: 'Stop' }]));
      expect(first.slice(10)).toEqual(['APPROVED', '11', 'GREEN', null, true]);
      const second = one.mock.calls[1][1]!;
      expect(second.slice(10)).toEqual(['REJECTED', '12', null, 'INVALID_FORMAT', false]);
    });
  });

  describe('broadcasts', () => {
    const TEMPLATE_ID = '22222222-2222-4222-8222-222222222222';
    const template = (status = 'APPROVED') => ({
      id: TEMPLATE_ID,
      name: 'spring_offer',
      language: 'en',
      category: 'Marketing',
      header_type: null,
      header_content: null,
      header_handle: null,
      header_media_key: null,
      body_text: 'Hi {{1}}, 10% off this week at {{2}}',
      footer_text: null,
      buttons: null,
      sample_values: null,
      status,
      meta_template_id: '9',
    });
    const body = (over: Record<string, unknown> = {}) => ({
      mode: 'send',
      name: 'Spring',
      template_id: TEMPLATE_ID,
      audience: { type: 'all' },
      variables: { 1: { type: 'field', value: 'name' }, 2: { type: 'field', value: 'company' } },
      ...over,
    });

    it('the CSV audience is gone: contacts are stores; numbers come as typedNumbers instead (400)', async () => {
      const res = await call('post', '/broadcasts', body({ audience: { type: 'csv', csvContacts: [{ phone: '+15550000000' }] } }));
      expect(res.status).toBe(400);
      expect(transaction).not.toHaveBeenCalled();
    });

    it('a template Meta has not approved is refused before any store is read or anything queued (409)', async () => {
      one.mockResolvedValueOnce(template('PENDING'));
      const res = await call('post', '/broadcasts', body());
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TEMPLATE_NOT_APPROVED');
      expect(many).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });

    it('every placeholder needs a value or a source, as the CRM wizard required (400 names it)', async () => {
      one.mockResolvedValueOnce(template());
      const res = await call('post', '/broadcasts', body({ variables: { 1: { type: 'field', value: 'name' } } }));
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('{{2}}');
      expect(transaction).not.toHaveBeenCalled();
    });

    it('a Store Details source must be one the store has (400); city is one since 2026-12-03', async () => {
      one.mockResolvedValueOnce(template());
      const res = await call('post', '/broadcasts', body({ variables: { 1: { type: 'field', value: 'name' }, 2: { type: 'field', value: 'pincode' } } }));
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('not a store detail');
      expect(res.body.error.message).toContain('city');

      vi.resetModules();
      one.mockResolvedValueOnce(template());
      const ok = await call('post', '/broadcasts', body({ variables: { 1: { type: 'field', value: 'page_url' }, 2: { type: 'field', value: 'city' } } }));
      // Past the source check: whatever stops it now, it is not the 400 for an unknown source.
      expect(ok.body.error?.message ?? '').not.toContain('not a store detail');
    });

    it('with no WhatsApp credentials a send is a 409 and nothing is queued; a draft still saves', async () => {
      const env = { WHATSAPP_ACCESS_TOKEN: '' };
      one.mockResolvedValueOnce(template());
      const res = await call('post', '/broadcasts', body(), env);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('WHATSAPP_NOT_CONFIGURED');
      expect(transaction).not.toHaveBeenCalled();

      vi.resetModules();
      one.mockReset();
      one.mockResolvedValueOnce(template()).mockResolvedValueOnce({ id: UUID }).mockResolvedValueOnce(null);
      const draft = await call('post', '/broadcasts', body({ mode: 'draft' }), env);
      // The insert ran with status 'draft' and no recipients; the read-back (stubbed) finds nothing.
      const insert = one.mock.calls[1];
      expect(insert[0]).toMatch(/insert into whatsapp_batch/);
      expect(insert[0]).toMatch(/'wacrm', 'draft'/);
      expect(insert[1]?.[4]).toBe(JSON.stringify(body().variables));
      expect(draft.status).toBe(404);
      expect(transaction).not.toHaveBeenCalled();
    });

    // The tick list under "All Contacts" (2026-12-03): contactIds narrows the audience to the stores
    // ticked; withStores lists every store of the audience, ticked or not, with why it can't be messaged.
    const storeRow = (id: string, name: string, phone: string, over: Record<string, unknown> = {}) => ({
      id,
      name,
      slug: name.toLowerCase().replace(/\W+/g, '-'),
      category: 'Salon',
      area: null,
      city: 'Surat',
      phone_full: phone,
      whatsapp_phone: null,
      timezone: 'Asia/Kolkata',
      is_active: true,
      created_at: new Date('2026-01-01T00:00:00Z'),
      whatsapp_opted_out: false,
      whatsapp_invalid: false,
      whatsapp_interested: false,
      last_whatsapp_at: null,
      last_status: null,
      last_message_at: null,
      last_template: null,
      ...over,
    });
    const ASHA = '22222222-2222-4222-8222-222222222222';
    const BAY = '33333333-3333-4333-8333-333333333333';
    const ZED = '44444444-4444-4444-8444-444444444444';
    const audienceSql = () =>
      many.mock.calls.filter((c) => /from business b/.test(String(c[0]))) as [string, unknown[]][];

    it('the store list: only ticked stores are counted; every store is listed, by name, with why it can’t be messaged', async () => {
      const asha = storeRow(ASHA, 'Asha Salon', '919800000001');
      many.mockResolvedValueOnce([asha]); // the audience with the pick
      many.mockResolvedValueOnce([
        storeRow(ZED, 'Zed Salon', '919800000003'),
        asha,
        storeRow(BAY, 'Bay Cuts', '14155550100'),
      ]); // the same audience without it, for the list
      const res = await call('post', '/broadcasts/audience', { audience: { type: 'all', contactIds: [ASHA] }, withStores: true });
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(1);
      expect(res.body.matched).toBe(1);
      expect(res.body.stores.map((s: { name: string }) => s.name)).toEqual(['Asha Salon', 'Bay Cuts', 'Zed Salon']);
      expect(res.body.stores[0]).toEqual({ id: ASHA, name: 'Asha Salon', phone: '+919800000001', city: 'Surat', area: null, exclusion: null });
      expect(res.body.stores[1].exclusion).toBe('other_country');
      const [picked, listed] = audienceSql();
      expect(picked[0]).toMatch(/b\.id = any\(\$\d+::uuid\[\]\)/);
      expect(picked[1]).toContainEqual([ASHA]);
      expect(listed[0]).not.toMatch(/b\.id = any/);
    });

    it('no list unless asked; an empty pick is nobody, never everyone; a non-uuid is a 400', async () => {
      const plain = await call('post', '/broadcasts/audience', { audience: { type: 'all' } });
      expect(plain.status).toBe(200);
      expect(plain.body.stores).toBeUndefined();
      expect(audienceSql()[0][0]).not.toMatch(/b\.id = any|and false/);

      many.mockClear();
      const none = await call('post', '/broadcasts/audience', { audience: { type: 'all', contactIds: [] } });
      expect(none.status).toBe(200);
      expect(none.body.count).toBe(0);
      expect(audienceSql()[0][0]).toMatch(/ and false /);

      many.mockClear();
      const bad = await call('post', '/broadcasts/audience', { audience: { type: 'all', contactIds: ['store-1'] } });
      expect(bad.status).toBe(400);
      expect(many).not.toHaveBeenCalled();
    });

    it('a send goes only to the ticked stores: the pick is in the audience query', async () => {
      one.mockResolvedValueOnce(template('APPROVED'));
      const res = await call('post', '/broadcasts', body({ audience: { type: 'all', contactIds: [ASHA, BAY] } }));
      // The stubbed database has no stores, so nobody can be messaged; what matters is the query.
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EMPTY_AUDIENCE');
      const [sql, params] = audienceSql()[0];
      expect(sql).toMatch(/b\.id = any\(\$\d+::uuid\[\]\)/);
      expect(params).toContainEqual([ASHA, BAY]);
      expect(transaction).not.toHaveBeenCalled();
    });

    // Typed numbers (2026-12-10): first-contact ads to numbers that are not stores.
    it('typed numbers: each is normalised and judged; a store’s number is that store; a prospect that said Stop is left out', async () => {
      many.mockResolvedValueOnce([]); // the audience's stores: none ticked
      many.mockResolvedValueOnce([storeRow(ASHA, 'Asha Salon', '919800000001')]); // typed numbers that are stores
      many.mockResolvedValueOnce([{ phone: '919812345678', opted_out: true, invalid: false }]); // known prospects
      const typedNumbers = ['98765 43210', '+91 98765-43210', '12345', '+1 415 555 0100', '09812345678', '919800000001'];
      const res = await call('post', '/broadcasts/audience', { audience: { type: 'all', contactIds: [], typedNumbers } });
      expect(res.status).toBe(200);
      expect(res.body.typed.map((v: { phone: string | null; status: string }) => [v.phone, v.status])).toEqual([
        ['919876543210', 'ok'],
        ['919876543210', 'duplicate'],
        ['12345', 'invalid'],
        ['14155550100', 'other_country'],
        ['919812345678', 'opted_out'],
        ['919800000001', 'store'],
      ]);
      expect(res.body.typed[5]).toMatchObject({ storeId: ASHA, storeName: 'Asha Salon' });
      // The new number and the store: two messages. Each typed reason is counted once.
      expect(res.body.count).toBe(2);
      expect(res.body.excluded).toMatchObject({ duplicate: 1, invalid: 1, other_country: 1, opted_out: 1 });
      const [, stores, prospects] = many.mock.calls as [string, unknown[]][];
      expect(stores[0]).toMatch(/coalesce\(nullif\(b\.whatsapp_phone, ''\), b\.phone_full\) = any\(\$2::text\[\]\)/);
      expect(stores[1]?.[1]).toEqual(['919876543210', '919812345678', '919800000001']);
      expect(prospects[1]).toEqual([['919876543210', '919812345678']]);

      // No typed numbers: no `typed` key, as before.
      many.mockClear();
      const plain = await call('post', '/broadcasts/audience', { audience: { type: 'all' } });
      expect(plain.body).not.toHaveProperty('typed');
      expect((await call('post', '/broadcasts/audience', { audience: { type: 'all', typedNumbers: Array(1001).fill('9876543210') } })).status).toBe(400);
    });

    it('typed numbers need a value of their own for a store detail they lack (400 names it); with one they are queued as prospects', async () => {
      const typedAudience = { type: 'all', contactIds: [], typedNumbers: ['98765 43210'] };
      one.mockResolvedValueOnce(template());
      const bare = await call(
        'post',
        '/broadcasts',
        body({ audience: typedAudience, variables: { 1: { type: 'field', value: 'company' }, 2: { type: 'static', value: 'TejoTime' } } }),
      );
      expect(bare.status).toBe(400);
      expect(bare.body.error.message).toContain('{{1}}');
      expect(bare.body.error.message).toContain('typed numbers');
      expect(transaction).not.toHaveBeenCalled();

      vi.resetModules();
      one.mockReset();
      one.mockResolvedValueOnce(template()); // then the read-back finds nothing (stubbed): a 404
      const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ id: UUID }] }));
      transaction.mockImplementation(async (fn: (c: { query: typeof query }) => unknown) => fn({ query }));
      await call(
        'post',
        '/broadcasts',
        body({
          audience: typedAudience,
          variables: { 1: { type: 'field', value: 'company', fallback: 'there' }, 2: { type: 'static', value: 'TejoTime' } },
        }),
      );
      const [batch, prospect, messages] = query.mock.calls;
      expect(batch[0]).toMatch(/insert into whatsapp_batch/);
      expect(prospect[0]).toMatch(/insert into wacrm_prospect/);
      expect(prospect[1]).toEqual([['919876543210'], ADMIN_ID]);
      expect(messages[0]).toMatch(/left join wacrm_prospect p on x\.business_id is null and p\.phone = x\.phone/);
      const rendered = JSON.parse(String(messages[1]?.[3]));
      expect(rendered).toHaveLength(1);
      expect(rendered[0]).toMatchObject({ business_id: null, phone: '919876543210' });
      expect(JSON.stringify(rendered[0].components)).toContain('"text":"there"');
    });

    // Every slot, not the body alone (client, 2026-12-24): a template with {{1}} in its text header
    // and in its URL button needs those mapped too, and the send fills them per store.
    const pageTemplate = () => ({
      ...template(),
      header_type: 'text',
      header_content: 'TejoTime for {{1}}',
      body_text: 'Hi {{1}}, see {{2}}',
      buttons: [{ type: 'URL', text: 'Open page', url: 'https://www.tejotime.com/{{1}}', example: 'https://www.tejotime.com/919998962525' }],
    });
    const pageVariables = {
      header: { type: 'field', value: 'company' },
      1: { type: 'field', value: 'company' },
      2: { type: 'field', value: 'page_url' },
      button_0: { type: 'field', value: 'store_number' },
    };

    it('the header’s and a URL button’s variables must be mapped too; the 400 says where each is', async () => {
      one.mockResolvedValueOnce(pageTemplate());
      const res = await call('post', '/broadcasts', body({ variables: { 1: { type: 'field', value: 'company' }, 2: { type: 'static', value: 'x' } } }));
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('{{1}} in the header');
      expect(res.body.error.message).toContain('{{1}} in the "Open page" button');
      expect(res.body.error.message).not.toMatch(/, \{\{1\}\},/);
      expect(transaction).not.toHaveBeenCalled();

      vi.resetModules();
      one.mockResolvedValueOnce(pageTemplate());
      const bad = await call('post', '/broadcasts', body({ variables: { ...pageVariables, button_0: { type: 'field', value: 'page_url_x' } } }));
      expect(bad.status).toBe(400);
      expect(bad.body.error.message).toContain('{{1}} in the "Open page" button uses "page_url_x"');
      expect(bad.body.error.message).toContain('store_number');
    });

    it('the send fills the header, the body and the button for each store: the button gets the number alone', async () => {
      one.mockResolvedValueOnce(pageTemplate());
      // The audience query finds Asha; the contact-card read (the one joining app_user) finds no
      // card, so the store's own row stands in, as for a store with no owner login.
      many.mockImplementation(async (sql: string) =>
        /from business b/.test(sql) && !/left join app_user u/.test(sql) ? [storeRow(ASHA, 'Asha Salon', '919800000001')] : [],
      );
      const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ id: UUID }] }));
      transaction.mockImplementation(async (fn: (c: { query: typeof query }) => unknown) => fn({ query }));
      const res = await call('post', '/broadcasts', body({ audience: { type: 'all', contactIds: [ASHA] }, variables: pageVariables }));
      // Queued, then the read-back (stubbed) finds nothing: a 404, never a 4xx about the values.
      expect([res.status, res.body.error?.code]).toEqual([404, 'NOT_FOUND']);
      const messages = query.mock.calls.find((c) => /insert into whatsapp_message/.test(String(c[0])));
      expect(messages).toBeDefined();
      const rendered = JSON.parse(String(messages?.[1]?.[3]));
      expect(rendered).toHaveLength(1);
      expect(rendered[0]).toMatchObject({ business_id: ASHA, phone: '919800000001' });
      expect(rendered[0].components).toEqual([
        { type: 'header', parameters: [{ type: 'text', text: 'Asha Salon' }] },
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Asha Salon' },
            { type: 'text', text: 'https://www.tejotime.com/919800000001?src=wa_spring_offer' },
          ],
        },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '919800000001' }] },
      ]);
    });

    // The cost (client, 2026-12-03, docs/wacrm.md §8): Meta's INR rate per delivered message, by the
    // number's country and the template's category, plus 18% GST.
    it('the Send step’s estimate: the stores that will get it, at the template’s rate, plus GST', async () => {
      const PIA = '55555555-5555-4555-8555-555555555555';
      many.mockResolvedValueOnce([
        storeRow(ASHA, 'Asha Salon', '919800000001'),
        storeRow(PIA, 'Pia Salon', '919800000002'),
        storeRow(BAY, 'Bay Cuts', '14155550100'), // another country: left out, so not paid for
        storeRow(ZED, 'Zed Salon', '919800000003', { whatsapp_opted_out: true }),
      ]);
      one.mockResolvedValueOnce({ category: 'Marketing' });
      const res = await call('post', '/broadcasts/audience', { audience: { type: 'all' }, template_id: TEMPLATE_ID });
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(2);
      expect(res.body.cost).toMatchObject({
        currency: 'INR',
        category: 'Marketing',
        basis: 'estimate',
        messages: 2,
        lines: [{ market: 'India', messages: 2, rateInr: 0.8631, amountInr: 1.73 }],
        unpriced: 0,
        subtotalInr: 1.73,
        gstPercent: 18,
        gstInr: 0.31,
        totalInr: 2.04,
      });
      expect(one.mock.calls[0][0]).toMatch(/select category from wacrm_template where id = \$1/);
      expect(one.mock.calls[0][1]).toEqual([TEMPLATE_ID]);

      // No template asked about: no cost key, as before. A template gone: no cost, not an error.
      many.mockResolvedValueOnce([storeRow(ASHA, 'Asha Salon', '919800000001')]);
      const plain = await call('post', '/broadcasts/audience', { audience: { type: 'all' } });
      expect(plain.body).not.toHaveProperty('cost');
      many.mockResolvedValueOnce([storeRow(ASHA, 'Asha Salon', '919800000001')]);
      one.mockResolvedValueOnce(null);
      const gone = await call('post', '/broadcasts/audience', { audience: { type: 'all' }, template_id: TEMPLATE_ID });
      expect(gone.status).toBe(200);
      expect(gone.body.cost).toBeNull();
      const bad = await call('post', '/broadcasts/audience', { audience: { type: 'all' }, template_id: 'spring' });
      expect(bad.status).toBe(400);
    });

    it('in test mode the estimate prices the test number, where every message really goes', async () => {
      many.mockResolvedValueOnce([storeRow(ASHA, 'Asha Salon', '919800000001'), storeRow(ZED, 'Zed Salon', '919800000003')]);
      one.mockResolvedValueOnce({ category: 'Utility' });
      const res = await call('post', '/broadcasts/audience', { audience: { type: 'all' }, template_id: TEMPLATE_ID }, { WHATSAPP_TEST_TO: '+1 415 555 0199' });
      expect(res.body.cost.lines).toEqual([{ market: 'North America', messages: 2, rateInr: 0.2491, amountInr: 0.5 }]);
    });

    const broadcastRowFixture = (over: Record<string, unknown> = {}) => ({
      id: UUID,
      created_by: UUID,
      created_by_name: 'Platform Owner',
      name: 'Spring',
      template_id: TEMPLATE_ID,
      template_name: 'spring_offer',
      template_language: 'en',
      template_variables: {},
      filters_used: { audience: { type: 'all' } },
      header_media_key: null,
      scheduled_at: null,
      status: 'completed',
      total: 4,
      test_to: null,
      created_at: new Date('2026-12-03T10:00:00Z'),
      finished_at: null,
      pending: '0',
      sent: '4',
      delivered: '4',
      read: '1',
      replied: '0',
      failed: '0',
      skipped: '0',
      template_category: 'Marketing',
      delivered_by_market: { IN: 3, '': 1 },
      ...over,
    });

    it('history: only DELIVERED messages are charged, at the category the broadcast was sent as', async () => {
      one.mockResolvedValueOnce(broadcastRowFixture({ filters_used: { audience: { type: 'all' }, category: 'Utility' } }));
      const res = await call('get', `/broadcasts/${UUID}`);
      expect(res.status).toBe(200);
      expect(res.body.broadcast.cost).toMatchObject({
        category: 'Utility', // kept at send time; the template has since become Marketing
        basis: 'delivered',
        messages: 4,
        lines: [{ market: 'India', messages: 3, rateInr: 0.115, amountInr: 0.35 }],
        unpriced: 1, // a country with no rate
        subtotalInr: 0.35,
        gstInr: 0.06,
        totalInr: 0.41,
      });
      const sql = String(one.mock.calls[0][0]);
      expect(sql).toMatch(/jsonb_object_agg/);
      expect(sql).toMatch(/d\.status in \('delivered', 'read', 'replied'\)/);
      expect(sql).toContain(`when d.phone like '91%' then 'IN'`);
      expect(sql).toMatch(/left join wacrm_template t on t\.id = b\.template_id/);
      expect(sql).toMatch(/group by b\.id, a\.name, t\.category/);
    });

    it('history: a broadcast sent before the category was kept uses the template’s; a draft has no cost; test mode is the test number', async () => {
      one.mockResolvedValueOnce(broadcastRowFixture({ delivered_by_market: { IN: 2 } }));
      const old = await call('get', `/broadcasts/${UUID}`);
      expect(old.body.broadcast.cost).toMatchObject({ category: 'Marketing', subtotalInr: 1.73, totalInr: 2.04 });

      one.mockResolvedValueOnce(broadcastRowFixture({ status: 'draft', delivered_by_market: {} }));
      const draft = await call('get', `/broadcasts/${UUID}`);
      expect(draft.body.broadcast.cost).toBeNull();

      one.mockResolvedValueOnce(broadcastRowFixture({ test_to: '14155550199', delivered_by_market: { IN: 2 } }));
      const test = await call('get', `/broadcasts/${UUID}`);
      expect(test.body.broadcast.cost.lines).toEqual([{ market: 'North America', messages: 2, rateInr: 1.8313, amountInr: 3.66 }]);
    });

    it('a sent broadcast is never deleted: its messages are the stores’ history (409)', async () => {
      one.mockResolvedValueOnce({ id: UUID, name: 'Spring', template_name: 'spring_offer', status: 'completed' });
      exec.mockResolvedValueOnce(0);
      const res = await call('delete', `/broadcasts/${UUID}`);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('BROADCAST_SENT');
      expect(String((exec.mock.calls[0] as unknown[] | undefined)?.[0])).toMatch(/status in \('draft', 'scheduled'\)/);
    });
  });

  // Each pipeline has its own currency (0050, client 2026-12-03); its deals are always in it.
  describe('pipeline currency', () => {
    const NOW = new Date('2026-12-03T10:00:00Z');
    const pipelineRow = (currency: string) => ({ id: UUID, name: 'Sales', currency, created_at: NOW, updated_at: NOW });
    /** A transaction whose client answers each query with the next of `answers`. */
    function txClient(answers: { rows: unknown[] }[]) {
      const query = vi.fn(async (_sql: string, _params?: unknown[]) => answers.shift() ?? { rows: [] });
      transaction.mockImplementation(async (fn: (c: { query: typeof query }) => unknown) => fn({ query }));
      return query;
    }

    it('made in the currency chosen (any case), else the default currency; never a code that is no currency', async () => {
      const query = txClient([{ rows: [pipelineRow('JPY')] }]);
      const res = await call('post', '/pipelines', { name: 'Sales', currency: 'jpy' });
      expect(res.status).toBe(201);
      expect(res.body.pipeline.currency).toBe('JPY');
      expect(query.mock.calls[0][1]).toEqual(['Sales', 'JPY']);

      const plain = txClient([{ rows: [pipelineRow('INR')] }]);
      expect((await call('post', '/pipelines', { name: 'Sales' })).status).toBe(201);
      expect(plain.mock.calls[0][0]).toMatch(/coalesce\(\$2, coalesce\(\(select default_currency from wacrm_settings/);
      expect(plain.mock.calls[0][1]).toEqual(['Sales', null]);

      transaction.mockReset();
      for (const currency of ['XYZ', 'RUPEES', 'IN']) {
        expect((await call('post', '/pipelines', { name: 'Sales', currency })).status).toBe(400);
      }
      expect(transaction).not.toHaveBeenCalled();
    });

    it('a change carries the deals along with their written amount, re-scaled only where the decimals differ', async () => {
      // INR → USD: both have 2 decimals, so no re-scaling; the foreign key's cascade relabels.
      let query = txClient([{ rows: [pipelineRow('INR')] }, { rows: [pipelineRow('USD')] }, { rows: [{ n: 3 }] }]);
      let res = await call('patch', `/pipelines/${UUID}`, { currency: 'usd' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ pipeline: { currency: 'USD' }, deals_relabelled: 3 });
      expect(query.mock.calls.map((c) => c[0]).join('\n')).not.toMatch(/update wacrm_deal/);

      // INR → JPY: ₹50.00 (5000) must become ¥50 (50), before the cascade relabels it.
      query = txClient([{ rows: [pipelineRow('INR')] }, { rows: [] }, { rows: [pipelineRow('JPY')] }, { rows: [{ n: 1 }] }]);
      res = await call('patch', `/pipelines/${UUID}`, { currency: 'JPY' });
      expect(res.status).toBe(200);
      expect(query.mock.calls[1][0]).toMatch(/update wacrm_deal set value_minor = round\(value_minor \* power\(10::numeric, \$2\)\)/);
      expect(query.mock.calls[1][1]).toEqual([UUID, -2]);

      // A rename alone touches no deal.
      query = txClient([{ rows: [pipelineRow('INR')] }, { rows: [pipelineRow('INR')] }]);
      res = await call('patch', `/pipelines/${UUID}`, { name: 'Renamed' });
      expect(res.body.deals_relabelled).toBe(0);
      expect(query).toHaveBeenCalledTimes(2);

      expect((await call('patch', `/pipelines/${UUID}`, {})).status).toBe(400);
      expect((await call('patch', `/pipelines/${UUID}`, { currency: 'XYZ' })).status).toBe(400);
    });

    it('the minor-unit shift between two currencies', async () => {
      process.env = { ...process.env, ...TEST_ENV };
      const { minorShift } = await import('../../src/modules/wacrm/pipelines.service');
      expect(minorShift('INR', 'USD')).toBe(0);
      expect(minorShift('INR', 'JPY')).toBe(-2);
      expect(minorShift('JPY', 'INR')).toBe(2);
      expect(minorShift('USD', 'KWD')).toBe(1);
    });
  });

  describe('dashboard', () => {
    it('only the CRM’s ranges: 1, 7, 30 or 90 days (400 otherwise)', async () => {
      expect((await call('get', '/dashboard?days=5')).status).toBe(400);
      expect((await call('get', '/dashboard?days=7&extra=1')).status).toBe(400);
    });
  });
});
