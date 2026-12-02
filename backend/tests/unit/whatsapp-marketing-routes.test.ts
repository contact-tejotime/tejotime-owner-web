import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * WhatsApp Messaging API (/admin/whatsapp/*, docs/whatsapp-marketing.md) through the real admin
 * router and error handler. Stubbed: the database and the admin identity lookup (so the role can be
 * flipped), and global fetch (Meta) for the test send. Proves:
 *   - every route is 401 without an admin token and 403 for an EMPLOYEE admin (owner-only);
 *   - it sends with WHATSAPP_ENABLED=false (that is the customer messages' switch), needs only the Meta
 *     credentials (409 without them), and an empty audience is refused;
 *   - who a send reaches: opted-out, invalid, other-country, demo and duplicate stores are left out
 *     and counted, and the oldest store keeps a shared number;
 *   - "Send test" goes to the admin's own mobile, from the marketing sender number.
 * The background sender and the real SQL are covered by scripts/smoke-whatsapp-marketing.mjs.
 */

const { adminState, many, one, exec } = vi.hoisted(() => ({
  adminState: { role: 'owner' as 'owner' | 'employee' },
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  exec: vi.fn(async () => 0),
}));

vi.mock('../../src/db/pool', () => ({
  exec,
  many,
  one,
  transaction: vi.fn(),
  pool: { on: vi.fn() },
}));

// A fixed template list, so this test does not change when the shipped config does (it holds
// whatever Meta has approved at the time). This one exercises every component: body variables, a
// dynamic URL button and both quick replies.
vi.mock('../../src/config/whatsapp-templates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/whatsapp-templates')>();
  const templates: import('../../src/config/whatsapp-templates').WhatsAppTemplateDef[] = [
    {
      name: 'tejotime_store_intro',
      label: 'Store page intro',
      language: 'en',
      category: 'marketing',
      bodyPreview: 'Hi {{1}}! Your TejoTime booking page is live: {{2}} Customers in {{3}} can book from their phone.',
      variables: ['store.name', 'store.pageUrl', 'store.area'],
      footer: 'Reply Stop to stop these messages',
      buttons: [
        { type: 'url', text: 'Open my page', url: 'https://www.tejotime.com/{{1}}' },
        { type: 'quick_reply', text: 'Interested', payload: 'WA_INTERESTED' },
        { type: 'quick_reply', text: 'Stop', payload: 'WA_STOP' },
      ],
    },
  ];
  return {
    ...actual,
    WHATSAPP_TEMPLATES: templates,
    findWhatsAppTemplate: (name: string) => templates.find((t) => t.name === name) ?? null,
  };
});

vi.mock('../../src/modules/admin/admin.service', () => ({
  getActiveAdminByMobile: vi.fn(async () => ({ id: '00000000-0000-4000-8000-000000000001', mobile: '919399385943', name: 'A', role: adminState.role })),
}));

const BASE = '/api/v1/admin/whatsapp';
const UUID = '11111111-1111-4111-8111-111111111111';
const TEMPLATE = 'tejotime_store_intro';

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
};

/** Every route, with a body that passes validation, so a 403 can only come from the role gate. */
const ROUTES: [method: 'get' | 'post' | 'put', path: string, body?: object][] = [
  ['get', '/templates'],
  ['get', `/templates/${TEMPLATE}/preview`],
  ['get', '/stores'],
  ['post', '/audience', { templateName: TEMPLATE, selection: { mode: 'all', excludeIds: [] } }],
  ['post', '/test', { templateName: TEMPLATE }],
  ['post', '/batches', { templateName: TEMPLATE, selection: { mode: 'ids', ids: [UUID] } }],
  ['get', '/batches'],
  ['get', `/batches/${UUID}`],
  ['get', `/batches/${UUID}/messages`],
  ['post', `/batches/${UUID}/cancel`],
  ['get', '/failed'],
  ['get', '/failed/count'],
  ['post', '/failed/retry', { messageIds: [UUID] }],
  ['get', `/businesses/${UUID}/messages`],
  ['put', `/stores/${UUID}/invalid`, { invalid: true }],
  ['put', `/stores/${UUID}/whatsapp-phone`, { phone: '919876543210' }],
];

/** Store ids for the audience rows: a..h as uuids (the API validates them). */
const ID = Object.fromEntries(
  ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((k, i) => [k, `22222222-2222-4222-8222-00000000000${i + 1}`]),
) as Record<'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h', string>;

/** A business row as STORE_SELECT returns it. */
function storeRow(key: keyof typeof ID, over: Record<string, unknown> = {}) {
  const id = ID[key];
  return {
    id,
    name: `Store ${key}`,
    slug: `store-${key}`,
    category: 'Salon & Barber',
    area: 'Navrangpura',
    city: 'Ahmedabad',
    phone_full: '919876543210',
    whatsapp_phone: null,
    is_active: true,
    created_at: new Date('2026-11-01T00:00:00Z'),
    whatsapp_opted_out: false,
    whatsapp_invalid: false,
    whatsapp_interested: false,
    last_whatsapp_at: null,
    last_status: null,
    last_message_at: null,
    last_template: null,
    ...over,
  };
}

describe('WhatsApp Messaging routes', { timeout: 30_000 }, () => {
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

  async function call(method: 'get' | 'post' | 'put', path: string, body?: object, env?: Record<string, string>) {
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
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
  });

  it('401 without an admin token, and for a store owner’s token', async () => {
    const a = await app();
    expect((await request(a).get(`${BASE}/templates`)).status).toBe(401);
    const { signAccessToken } = await import('../../src/modules/auth/token.service');
    const owner = signAccessToken({ userId: UUID, businessId: UUID, role: 'owner', plan: 'free', isSuperOwner: true });
    expect((await request(a).get(`${BASE}/templates`).set('authorization', `Bearer ${owner}`)).status).toBe(401);
  });

  it('403 for an employee admin on every route, before any data is read', async () => {
    adminState.role = 'employee';
    for (const [method, path, body] of ROUTES) {
      const res = await call(method, path, body);
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(many).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('lists the configured templates with a filled preview and the server’s sending state', async () => {
    const res = await call('get', '/templates');
    expect(res.status).toBe(200);
    const intro = res.body.data.find((t: { name: string }) => t.name === TEMPLATE);
    expect(intro).toBeTruthy();
    expect(intro.preview.body).not.toMatch(/\{\{\d+\}\}/);
    expect(intro.preview.body).toContain('https://www.tejotime.com/919876543210?src=wa_tejotime_store_intro');
    // TEST_ENV has WHATSAPP_ENABLED=false: that flag is the customer messages' switch, not this one's.
    expect(res.body.settings).toMatchObject({ enabled: true, testMode: false, separateSender: true, gstPercent: 18, defaultRateInr: 0.8631 });
  });

  it('refuses to send anything without the Meta credentials (and only then)', async () => {
    for (const blank of ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']) {
      // The marketing number alone is not enough: blank both so no sender is left.
      const env: Record<string, string> =
        blank === 'WHATSAPP_PHONE_NUMBER_ID' ? { [blank]: '', WHATSAPP_MARKETING_PHONE_NUMBER_ID: '' } : { [blank]: '' };
      for (const [method, path, body] of ROUTES.filter(([, p]) => ['/test', '/batches', '/failed/retry'].includes(p))) {
        if (method === 'get') continue; // GET /batches shares the path: reading history needs no credentials
        vi.resetModules();
        const res = await call(method, path, body, { ...env, WHATSAPP_ENABLED: 'true' });
        expect(res.status, `${path} with blank ${blank}`).toBe(409);
        expect(res.body.error.code).toBe('WHATSAPP_DISABLED');
      }
    }
    vi.resetModules();
    expect((await call('get', '/templates', undefined, { WHATSAPP_ACCESS_TOKEN: '' })).body.settings.enabled).toBe(false);
  });

  it('an unknown template is a 404, and bad filters a 400', async () => {
    expect((await call('post', '/audience', { templateName: 'nope', selection: { mode: 'all' } })).status).toBe(404);
    expect((await call('get', '/stores?lastStatus=queued')).status).toBe(400);
    expect((await call('get', '/stores?createdFrom=yesterday')).status).toBe(400);
  });

  // WACRM broadcasts are batches here too (source = 'wacrm', docs/wacrm.md). Before 0048 the Failed
  // list and its retry were source-blind, and retryFailed — which only knows the templates in code —
  // would have closed a WACRM failure as "template removed" without retrying it.
  it('keeps WACRM broadcasts off the Failed list and its retry, and drafts out of History', async () => {
    const sqlOf = () => many.mock.calls.map(([sql]) => String(sql)).join('\n') + one.mock.calls.map(([sql]) => String(sql)).join('\n');

    expect((await call('get', '/failed')).status).toBe(200);
    expect(sqlOf()).toContain(`ob.source = 'messaging'`);

    many.mockClear();
    one.mockClear();
    one.mockResolvedValueOnce({ n: '0' });
    expect((await call('get', '/failed/count')).status).toBe(200);
    expect(sqlOf()).toContain(`ob.source = 'messaging'`);

    // A WACRM failure is not an "open failed message" here: nothing is selected, so nothing is closed.
    many.mockClear();
    one.mockClear();
    const retry = await call('post', '/failed/retry', { messageIds: [UUID] });
    expect(retry.status).toBe(404);
    expect(sqlOf()).toContain(`ob.source = 'messaging'`);
    expect(exec).not.toHaveBeenCalled();

    many.mockClear();
    expect((await call('get', '/batches')).status).toBe(200);
    expect(sqlOf()).toContain(`b.status not in ('draft', 'scheduled')`);
  });

  it('refuses a batch nobody can receive', async () => {
    const res = await call('post', '/batches', { templateName: TEMPLATE, selection: { mode: 'all', excludeIds: [] } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMPTY_AUDIENCE');
  });

  it('works out who a send reaches: exclusions are counted, and the oldest store keeps a shared number', async () => {
    const rows = [
      storeRow('a', { phone_full: '919000000001', created_at: new Date('2026-10-01T00:00:00Z') }),
      // Same number as a, newer: a duplicate.
      storeRow('b', { phone_full: '919000000099', whatsapp_phone: '919000000001', created_at: new Date('2026-11-01T00:00:00Z') }),
      storeRow('c', { phone_full: '919000000003', whatsapp_opted_out: true }),
      storeRow('d', { phone_full: '15125559999' }),
      storeRow('e', { phone_full: '15125550101' }), // a homepage demo store
      storeRow('f', { phone_full: '919000000006', whatsapp_invalid: true }),
      storeRow('g', { phone_full: null }),
      storeRow('h', { phone_full: '919000000008' }),
    ];
    many.mockImplementation(async (sql: string) => (String(sql).includes('left join lateral') ? rows : []));

    const res = await call('post', '/audience', {
      templateName: TEMPLATE,
      filters: { city: 'Ahmedabad' },
      selection: { mode: 'all', excludeIds: [] },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      selected: 8,
      recipients: 2,
      excluded: { opted_out: 1, invalid: 2, other_country: 1, duplicate: 1, demo: 1 },
      excludedTotal: 6,
      firstStore: { id: ID.a },
    });
    expect(res.body.preview.body).toContain('https://www.tejotime.com/919000000001?src=wa_tejotime_store_intro');
    expect(res.body.cost).toMatchObject({ recipients: 2, rateInr: 0.8631, gstPercent: 18, totalInr: 2.04 });

    // The filters ran on the server: the city went into the SQL as a parameter.
    const storeQuery = many.mock.calls.find(([sql]) => String(sql).includes('left join lateral'))!;
    expect(String(storeQuery[0])).toContain('b.city = $1');
    expect(storeQuery[1]).toEqual(['Ahmedabad']);

    // Unticking the keeper hands the shared number to the other store.
    const unticked = await call('post', '/audience', {
      templateName: TEMPLATE,
      selection: { mode: 'all', excludeIds: [ID.a] },
    });
    expect(unticked.body).toMatchObject({ selected: 7, recipients: 2, excluded: { duplicate: 0 }, firstStore: { id: ID.b } });
  });

  it('sends the test to the admin’s own mobile, from the marketing sender, with the store’s link', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ messages: [{ id: 'wamid.TEST' }] }) });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);

    const res = await call('post', '/test', { templateName: TEMPLATE });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, wamid: 'wamid.TEST', to: '+91 93993 85943' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v23.0/marketing-sender/messages');
    const sent = JSON.parse(String(init.body));
    expect(sent.to).toBe('919399385943');
    expect(sent.template.name).toBe(TEMPLATE);
    expect(sent.template.language).toEqual({ code: 'en' });
    expect(sent.template.components).toContainEqual({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: '919876543210?src=wa_tejotime_store_intro' }],
    });
  });

  it('a refused test send says why in plain words', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { code: 132001, message: 'Template name does not exist' } }) }) as typeof fetch,
    );
    const res = await call('post', '/test', { templateName: TEMPLATE });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('WHATSAPP_SEND_FAILED');
    expect(res.body.error.message).toMatch(/Template not found/);
  });

  it('a WhatsApp number must be a real number in an allowed country', async () => {
    const bad = await call('put', `/stores/${UUID}/whatsapp-phone`, { phone: '12345' });
    expect(bad.status).toBe(400);
    const abroad = await call('put', `/stores/${UUID}/whatsapp-phone`, { phone: '+1 512 555 0199' });
    expect(abroad.status).toBe(400);
    expect(abroad.body.error.message).toMatch(/\+91/);
    expect(exec).not.toHaveBeenCalled();
  });
});
