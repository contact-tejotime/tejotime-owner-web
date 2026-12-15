import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * MailCRM API (/admin/mailcrm/*, docs/mailcrm.md) through the real admin router and error handler.
 * Stubbed: the database and the admin identity lookup (so the role can be flipped), and global
 * fetch (to prove nothing calls out). Proves:
 *   - EVERY route is 401 without an admin token, and for a store owner's token;
 *   - EVERY route is 403 for an EMPLOYEE admin, before any data is read or anything is called.
 *     The list is read from the router itself, so a route added later cannot slip past;
 *   - mailboxes come from MAILCRM_MAILBOXES only (Zoho): no add route, no credentials route, no
 *     OAuth; the connection settings are read from env and never carry the password;
 *   - request validation on the mailbox routes.
 * The real SQL and the end-to-end flows are covered by scripts/smoke-mailcrm.mjs.
 */

const { adminState, many, one, exec, transaction } = vi.hoisted(() => ({
  adminState: { role: 'owner' as 'owner' | 'employee' },
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  exec: vi.fn(async (_sql: string, _params?: unknown[]): Promise<number> => 0),
  transaction: vi.fn(),
}));

vi.mock('../../src/db/pool', () => ({ exec, many, one, transaction, pool: { on: vi.fn() } }));

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
vi.mock('../../src/modules/admin/admin.service', () => ({
  getActiveAdminByMobile: vi.fn(async () => ({ id: ADMIN_ID, mobile: '919399385943', name: 'A', role: adminState.role })),
}));

const BASE = '/api/v1/admin/mailcrm';
const UUID = '11111111-1111-4111-8111-111111111111';
/** queue/lock.ts: rebuilds run under it, and deletes that reach the slots take it first. */
const QUEUE_LOCK = /^select pg_advisory_xact_lock\(hashtext\('mailcrm:queue_recalculate'\)\)$/;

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
  WHATSAPP_ENABLED: 'false',
  // Explicit: dotenv would otherwise fill these from backend/.env.
  MAILCRM_MODE: 'production',
  MAILCRM_MAILBOXES: '',
  MAILCRM_TEST_TO: '',
  MAILCRM_SMTP_HOST: '',
  MAILCRM_SMTP_PORT: '',
  MAILCRM_IMAP_HOST: 'imappro.zoho.in',
  MAILCRM_IMAP_PORT: '',
  MAILCRM_MAILTESTER_API_KEY: '',
  MAILCRM_MAILTESTER_URL: '',
};

const ZOHO_MAILBOX = JSON.stringify([{ email: 'support@tejotime.com', name: 'TejoTime', password: 'zoho-app-password' }]);

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Every route on the MailCRM router, as [method, concrete path]: params become a uuid. */
async function routeTable(): Promise<[Method, string][]> {
  process.env = { ...process.env, ...TEST_ENV };
  const { mailcrmRouter } = await import('../../src/modules/mailcrm');
  const out: [Method, string][] = [];
  for (const layer of (mailcrmRouter as unknown as { stack: { route?: { path: string; methods: Record<string, boolean> } }[] }).stack) {
    if (!layer.route) continue;
    const path = layer.route.path.replace(/:[A-Za-z]+(\([^)]*\))?/g, UUID);
    for (const m of Object.keys(layer.route.methods)) out.push([m as Method, path]);
  }
  return out;
}

describe('MailCRM routes', { timeout: 60_000 }, () => {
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
    expect(routes.length).toBeGreaterThan(10);
    for (const [method, path] of routes) {
      expect((await request(a)[method](BASE + path)).status, `${method} ${path}`).toBe(401);
      expect((await request(a)[method](BASE + path).set('authorization', `Bearer ${owner}`)).status, `${method} ${path}`).toBe(401);
    }
  });

  it('403 for an employee admin on every route, before any data is read or a provider is called', async () => {
    adminState.role = 'employee';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    // One app for every route, as in the 401 walk above: requireOwner runs before any MailCRM
    // limiter, and the identity stub reads the role per request. Re-importing the admin router per
    // route took ~50 s and timed out under the full suite's load.
    const a = await app();
    const { signAdminToken } = await import('../../src/modules/auth/token.service');
    const token = `Bearer ${signAdminToken('919399385943')}`;
    for (const [method, path] of await routeTable()) {
      const res = await request(a)[method](BASE + path).set('authorization', token).send({});
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(many).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the route table has the Phase 1 areas, and nothing that adds a mailbox or stores credentials', async () => {
    const paths = new Set((await routeTable()).map(([m, p]) => `${m} ${p}`));
    for (const expected of [
      'get /mailboxes',
      `get /mailboxes/${UUID}`,
      `get /mailboxes/${UUID}/usage`,
      `patch /mailboxes/${UUID}`,
      `delete /mailboxes/${UUID}`,
      `post /mailboxes/${UUID}/pause`,
      `post /mailboxes/${UUID}/unpause`,
      `post /mailboxes/${UUID}/test`,
      `post /mailboxes/${UUID}/send-test`,
      'get /smtp/accounts',
      `get /smtp/mailboxes/${UUID}`,
      `post /smtp/mailboxes/${UUID}/diagnose`,
    ]) {
      expect(paths.has(expected), expected).toBe(true);
    }
    for (const gone of ['post /mailboxes', `put /smtp/mailboxes/${UUID}`, 'post /smtp/diagnose', `post /mailboxes/${UUID}/generate-connect-url`]) {
      expect(paths.has(gone), gone).toBe(false);
    }
    expect([...paths].filter((p) => /oauth|gmail|office365/.test(p))).toEqual([]);
  });

  it('has no Beacon relay or DNS setup routes (owner, 2026-12-11): every link uses the app address', async () => {
    const paths = new Set((await routeTable()).map(([m, p]) => `${m} ${p}`));
    expect(paths.has('get /settings/server-info')).toBe(true);
    expect([...paths].filter((p) => /beacon|tracking-domain/.test(p))).toEqual([]);
  });

  it('email verification takes its key from env (owner, 2026-12-11): the body is the on switch, and there is no custom API', async () => {
    const paths = new Set((await routeTable()).map(([m, p]) => `${m} ${p}`));
    expect(paths.has('post /settings/email-verification/test')).toBe(true);
    expect(paths.has('post /settings/email-verification/test-custom')).toBe(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    // A key, a provider or a custom API in the body is refused, never stored.
    for (const body of [{ enabled: false, apiKey: 'mk-1' }, { enabled: false, provider: 'custom' }, { enabled: false, customUrl: 'https://x.example/?e={email}' }, {}]) {
      expect((await call('post', '/settings/email-verification', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('post', '/settings/email-verification/test', { apiKey: 'mk-1' })).status).toBe(400);
    expect(exec.mock.calls.filter(([sql]) => String(sql).includes('mailcrm_setting'))).toEqual([]);
    // Without the env key, switching on and testing name the variable to set, and call nobody.
    const on = await call('post', '/settings/email-verification', { enabled: true });
    expect(on.status).toBe(400);
    expect(on.body.error.message).toContain('MAILCRM_MAILTESTER_API_KEY');
    const test = await call('post', '/settings/email-verification/test', {});
    expect(test.status).toBe(400);
    expect(test.body.error.message).toContain('MAILCRM_MAILTESTER_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
    // The view says where the key comes from, and never the key. (A new env is read on a fresh import.)
    vi.resetModules();
    const view = await call('get', '/settings/email-verification', undefined, { MAILCRM_MAILTESTER_API_KEY: 'mk-secret-1' });
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ enabled: false, provider: 'mailtester', apiKeySet: true, keyVar: 'MAILCRM_MAILTESTER_API_KEY', connectionTested: false });
    expect(JSON.stringify(view.body)).not.toContain('mk-secret');
  });

  it('server info gives only the version, the mode and the one tracking address', async () => {
    const res = await call('get', '/settings/server-info');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['baseUrl', 'mode', 'trackingBaseUrl', 'version']);
    expect(res.body.trackingBaseUrl).toBe(`${res.body.baseUrl}/api/v1/public/mailcrm`);
  });

  const mailboxRow = (over: Record<string, unknown> = {}) => ({
    id: UUID,
    email: 'support@tejotime.com',
    display_name: 'TejoTime',
    signature: '',
    detached: false,
    paused: false,
    max_per_day: 40,
    wait_minutes: 5,
    jitter_seconds: 180,
    ramp_up_enabled: false,
    ramp_up_start: 1,
    ramp_up_step: 1,
    ramp_up_period_days: 42,
    ramp_up_started_at: null,
    ramp_up_paused_at: null,
    // Left from before the Beacon relay and DNS setup were removed: still in the table, never shown.
    tracking_domain: 'track.brand.example',
    beacon_base_url: 'https://relay.example',
    beacon_connected: true,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    ...over,
  });

  it('GET /mailboxes lists mailboxes with computed limits; connected = in MAILCRM_MAILBOXES', async () => {
    const listed = {
      sent_today: '3',
      pending_slots: '7',
      last_test_ok: true,
      last_test_at: new Date('2026-01-02T00:00:00Z'),
      last_test_error: null,
      last_send_error: null,
      last_send_at: null,
    };
    many.mockResolvedValueOnce([mailboxRow(listed), mailboxRow({ ...listed, id: '22222222-2222-4222-8222-222222222222', email: 'old@tejotime.com', detached: true })]);
    const res = await call('get', '/mailboxes', undefined, { MAILCRM_MAILBOXES: ZOHO_MAILBOX });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toMatchObject({
      id: UUID,
      email: 'support@tejotime.com',
      effectiveMaxPerDay: 40,
      sentToday: 3,
      pendingSlots: 7,
      health: 'ok',
      connected: true,
      imapConfigured: true,
    });
    expect(res.body[0]).not.toHaveProperty('provider');
    // The columns stay in the database (preprod has them); a mailbox set up before the removal
    // shows none of it.
    expect(Object.keys(res.body[0]).filter((k) => /beacon|tracking/i.test(k))).toEqual([]);
    expect(res.body[1]).toMatchObject({ email: 'old@tejotime.com', detached: true, connected: false, imapConfigured: false });
  });

  it('the connection settings are Zoho\'s, from env, with the address as login and no password', async () => {
    one.mockResolvedValueOnce(mailboxRow()).mockResolvedValueOnce(null);
    const res = await call('get', `/smtp/mailboxes/${UUID}`, undefined, { MAILCRM_MAILBOXES: ZOHO_MAILBOX });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      inEnv: true,
      smtpHost: 'smtppro.zoho.in',
      smtpPort: 465,
      smtpSsl: true,
      smtpStartTls: false,
      smtpUsername: 'support@tejotime.com',
      imapHost: 'imappro.zoho.in',
      imapPort: 993,
      imapSsl: true,
    });
    expect(JSON.stringify(res.body)).not.toContain('zoho-app-password');
  });

  it('a mailbox that left env can\'t be tested: 409 MAILBOX_NOT_IN_ENV, nothing is dialled', async () => {
    one.mockResolvedValueOnce(mailboxRow({ detached: true }));
    const res = await call('post', `/mailboxes/${UUID}/test`, {}, { MAILCRM_MAILBOXES: '' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MAILBOX_NOT_IN_ENV');
  });

  it('validates mailbox input: limits and pause action', async () => {
    expect((await call('patch', `/mailboxes/${UUID}`, { jitterSeconds: 601 })).status).toBe(400);
    expect((await call('patch', `/mailboxes/${UUID}`, { maxPerDay: 5000 })).status).toBe(400);
    expect((await call('patch', `/mailboxes/${UUID}`, { provider: 'gmail' })).status).toBe(400);
    expect((await call('patch', `/mailboxes/${UUID}`, { trackingDomain: 'track.brand.example' })).status).toBe(400);
    expect((await call('post', `/mailboxes/${UUID}/pause`, { action: 'stop' })).status).toBe(400);
    expect((await call('get', '/mailboxes/not-a-uuid')).status).toBe(400);
    expect(exec).not.toHaveBeenCalled();
  });

  it('deleting a mailbox that is still in env is refused', async () => {
    one.mockResolvedValueOnce(mailboxRow());
    const res = await call('delete', `/mailboxes/${UUID}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MAILBOX_IN_ENV');
  });

  it('deleting a mailbox releases the leads it paused, then rebuilds the queue', async () => {
    one.mockResolvedValueOnce(mailboxRow({ detached: true }));
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ id: 'job-1', status: 'queued' }], rowCount: 2 }));
    transaction.mockImplementation(async (fn: (client: { query: typeof query }) => Promise<unknown>) => fn({ query }));
    const res = await call('delete', `/mailboxes/${UUID}`);
    expect(res.status).toBe(200);
    const sqls = query.mock.calls.map((c) => String(c[0]));
    // First the queue lock: the cascade reaches slots a running rebuild may be writing.
    expect(sqls[0]).toMatch(QUEUE_LOCK);
    const release = sqls.findIndex((s) => /update mailcrm_campaign_lead set sending_paused = false, paused_by_mailbox_id = null/.test(s));
    const remove = sqls.findIndex((s) => /delete from mailcrm_mailbox/.test(s));
    // Released BEFORE the delete: afterwards the foreign key has already nulled who paused them.
    expect(release).toBeGreaterThanOrEqual(0);
    expect(remove).toBeGreaterThan(release);
    // Not asked to reassign, but leads came free, so the queue is rebuilt for them.
    expect(sqls.some((s) => /mailcrm_job/.test(s))).toBe(true);
  });

  it('every delete that reaches planned emails takes the queue lock first, so it waits for a rebuild instead of deadlocking with it', async () => {
    // A rebuild replaces every slot in one transaction under this lock. A delete whose cascade
    // reaches those slots without it deadlocked with a running rebuild (found by
    // scripts/smoke-mailcrm-campaigns.mjs); the first statement of each delete's transaction is the lock.
    const firsts: string[] = [];
    transaction.mockImplementation(async (fn: (client: { query: (sql: string) => Promise<unknown> }) => Promise<unknown>) => {
      let first = true;
      return fn({
        query: async (sql: string) => {
          if (first) firsts.push(String(sql));
          first = false;
          // Enough for every path to reach its delete: a campaign, a step, an enrolled lead, a queued job.
          return { rows: [{ id: UUID, lead_id: UUID, yes: true, position: 1, sequence_type: 'standard', status: 'queued' }], rowCount: 1 };
        },
      });
    });
    one.mockResolvedValue({ id: UUID, name: 'C' }); // the campaign, read before a bulk remove
    const deletes: [Method, string, object?][] = [
      ['delete', `/campaigns/${UUID}`],
      ['delete', `/campaigns/${UUID}/leads/${UUID}`],
      ['post', `/campaigns/${UUID}/leads/bulk-remove`, { leadIds: [UUID] }],
      ['delete', `/leads/${UUID}`],
      ['post', '/leads/bulk-delete', { leadIds: [UUID] }],
      ['delete', `/campaigns/${UUID}/steps/${UUID}`],
      ['delete', `/campaigns/${UUID}/steps/${UUID}/variants/${UUID}`],
    ];
    for (const [method, path, body] of deletes) {
      firsts.length = 0;
      const res = await call(method, path, body);
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(200);
      expect(firsts[0], `${method} ${path}`).toMatch(QUEUE_LOCK);
    }
  });

  it('an upload over its limit is a 413 with the reason, not a 500 (the body parser\'s error is mapped)', async () => {
    const a = await app();
    const { signAdminToken } = await import('../../src/modules/auth/token.service');
    const token = `Bearer ${signAdminToken('919399385943')}`;
    const big = Buffer.alloc(25 * 1024 * 1024 + 1, 0x61);
    for (const path of [`/campaigns/${UUID}/leads/import`, `/campaigns/${UUID}/leads/import/async`, '/leads/recover-import']) {
      const res = await request(a).post(BASE + path).set('authorization', token).set('content-type', 'text/csv').send(big);
      expect(res.status, path).toBe(413);
      expect(res.body.error, path).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', message: 'CSV is larger than 25 MB; split the file' });
    }
    expect(transaction).not.toHaveBeenCalled();

    // The limit itself: a body at it passes, one byte more does not.
    const { rawBody } = await import('../../src/modules/mailcrm/raw-body');
    const { errorHandler } = await import('../../src/middleware/error-handler');
    const mini = express();
    mini.post('/u', rawBody(10, 'Too big'), (req, res) => {
      res.json({ bytes: (req.body as Buffer).length });
    });
    mini.use(errorHandler);
    const at = await request(mini).post('/u').set('content-type', 'application/octet-stream').send(Buffer.alloc(10, 0x61));
    expect(at.status).toBe(200);
    expect(at.body).toEqual({ bytes: 10 });
    const over = await request(mini).post('/u').set('content-type', 'text/plain').send('x'.repeat(11));
    expect(over.status).toBe(413);
    expect(over.body.error).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', message: 'Too big' });
  });

  it('notifications split by type (owner, 2026-12-15): the list, its per-type counts and the bulk actions', async () => {
    const sqlOf = (fn: typeof many | typeof exec) => fn.mock.calls.map((c) => [String(c[0]).replace(/\s+/g, ' '), c[1]] as const);

    // The type narrows the list, but not the per-type counts: picking one type must not zero the others.
    const list = await call('get', '/notifications?event=email.opened&unreadOnly=true');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body).toMatchObject({ items: [], matching: 0, byEvent: [] });
    const [rows, facet] = sqlOf(many);
    expect(rows[0]).toMatch(/where admin_id = \$1 and read_at is null and event = \$2 order by/);
    expect(rows[1]).toEqual([ADMIN_ID, 'email.opened', 50, 0]);
    expect(facet[0]).toMatch(/where admin_id = \$1 and read_at is null group by event/);
    expect(facet[1]).toEqual([ADMIN_ID]);

    many.mockClear();
    expect((await call('get', '/notifications?event=email.nope')).status).toBe(400);
    expect(many).not.toHaveBeenCalled();
    // The groups still work for API keys and n8n.
    expect((await call('get', '/notifications?category=email')).status).toBe(200);

    // No body marks everything read, as before (n8n's "Mark All Read").
    exec.mockClear();
    const all = await call('post', '/notifications/read-all');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(sqlOf(exec)[0]).toEqual(['update mailcrm_notification set read_at = now() where admin_id = $1 and read_at is null', [ADMIN_ID]]);

    // "Mark these as read": only the picked type, within the search.
    exec.mockClear();
    exec.mockResolvedValueOnce(3);
    const these = await call('post', '/notifications/read-all', { event: 'email.opened', q: 'spring' });
    expect(these.body).toEqual({ ok: true, updated: 3 });
    expect(sqlOf(exec)[0][0]).toMatch(/where admin_id = \$1 and read_at is null and \(title ilike \$2 .*\) and event = \$3$/);
    expect(sqlOf(exec)[0][1]).toEqual([ADMIN_ID, '%spring%', 'email.opened']);

    // "Delete these" needs a type: never a delete of the whole list.
    exec.mockClear();
    for (const body of [{}, { event: 'email.nope' }, { event: 'email.clicked', category: 'email' }]) {
      expect((await call('post', '/notifications/bulk-delete', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(exec).not.toHaveBeenCalled();
    exec.mockResolvedValueOnce(2);
    const del = await call('post', '/notifications/bulk-delete', { event: 'email.clicked', unreadOnly: true });
    expect(del.body).toEqual({ ok: true, deleted: 2 });
    expect(sqlOf(exec)[0]).toEqual(['delete from mailcrm_notification where admin_id = $1 and read_at is null and event = $2', [ADMIN_ID, 'email.clicked']]);
  });

  it('Inbox "Needs reply" (TSB-24, 0063): the filter, its count, and "No reply needed" on lead threads only', async () => {
    const THREAD = '77777777-7777-4777-8777-777777777777';
    const flat = (sql: unknown) => String(sql).replace(/\s+/g, ' ');

    // The filter: lead threads still waiting, and the count for the pill on every list read.
    one.mockImplementation(async (sql: string) => (flat(sql).startsWith('select count(*) as n') ? { n: '4' } : null));
    const list = await call('get', '/unibox?needsReply=true');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body).toMatchObject({ items: [], total: 4, needsReplyCount: 4 });
    const counts = one.mock.calls.map(([sql]) => flat(sql)).filter((s) => s.startsWith('select count(*) as n'));
    expect(counts[0]).toMatch(/where true and t\.is_lead_thread and t\.is_lead_thread and t\.needs_reply/);
    // The pill's count ignores the other filters.
    expect(counts[1]).toBe('select count(*) as n from mailcrm_thread t where t.is_lead_thread and t.needs_reply');
    const rows = many.mock.calls.map(([sql]) => flat(sql)).find((s) => s.includes('from mailcrm_thread t join mailcrm_mailbox'));
    expect(rows).toMatch(/\(t\.is_lead_thread and t\.needs_reply\) as needs_reply/);

    // Without it the list is as before: no needs_reply condition in the where clause.
    one.mockClear();
    await call('get', '/unibox?leadsOnly=false');
    expect(flat(one.mock.calls[0][0])).not.toMatch(/where true .*t\.needs_reply/);
    expect((await call('get', '/unibox?needsReply=maybe')).status).toBe(400);

    // "No reply needed": a strict body, and only a lead's conversation.
    for (const body of [{}, { needsReply: 'no' }, { needsReply: false, extra: 1 }]) {
      expect((await call('post', `/unibox/threads/${THREAD}/needs-reply`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('post', '/unibox/threads/not-a-uuid/needs-reply', { needsReply: false })).status).toBe(400);
    one.mockImplementation(async () => null);
    expect((await call('post', `/unibox/threads/${THREAD}/needs-reply`, { needsReply: false })).status).toBe(404);
    one.mockImplementation(async (sql: string) => (flat(sql).startsWith('select is_lead_thread') ? { is_lead_thread: false, mailbox_id: 'm' } : null));
    const other = await call('post', `/unibox/threads/${THREAD}/needs-reply`, { needsReply: false });
    expect(other.status).toBe(400);
    expect(other.body.error.message).toMatch(/lead/);

    one.mockClear();
    one.mockImplementation(async (sql: string) => {
      const s = flat(sql);
      if (s.startsWith('select is_lead_thread')) return { is_lead_thread: true, mailbox_id: 'm' };
      if (s.startsWith('select count(*) as n')) return { n: '3' };
      return { id: THREAD };
    });
    const done = await call('post', `/unibox/threads/${THREAD}/needs-reply`, { needsReply: false });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toEqual({ ok: true, threadId: THREAD, needsReply: false, needsReplyCount: 3 });
    const update = one.mock.calls.find(([sql]) => flat(sql).startsWith('update mailcrm_thread set needs_reply'))!;
    expect(flat(update[0])).toBe('update mailcrm_thread set needs_reply = $2, updated_at = now() where id = $1 and needs_reply <> $2 returning id');
    expect(update[1]).toEqual([THREAD, false]);
    // Undo puts it back.
    const undo = await call('post', `/unibox/threads/${THREAD}/needs-reply`, { needsReply: true });
    expect(undo.body.needsReply).toBe(true);
    one.mockImplementation(async () => null);
  });

  it('every queue rebuild a route can ask for has a job handler, so none fails for want of one', async () => {
    // What server.ts and app.ts load at startup (the admin router loads MailCRM on first use).
    process.env = { ...originalEnv, ...TEST_ENV };
    await import('../../src/modules/mailcrm');
    const { hasJobHandler } = await import('../../src/modules/mailcrm/jobs');
    for (const kind of [
      'recalculate_global',
      'recalculate_campaign',
      'recalculate_reserve',
      // Phase 6: queued by the reply sync, enrollments, recoveries and every event.
      'ai_classify_reply',
      'verify_leads',
      'webhook_delivery',
      'notification_dispatch',
      // 0060: the minute sweep, Start / Resume and a time set in the past queue it.
      'release_due_batches',
    ]) {
      expect(hasJobHandler(kind), kind).toBe(true);
    }
  });

  it('asking again for a job that ends at that moment is never lost: a new one is queued, or the requeued one kept', async () => {
    process.env = { ...originalEnv, ...TEST_ENV };
    const { enqueueJob } = await import('../../src/modules/mailcrm/jobs');
    let looks: { id: string; status: string }[][] = [];
    let flags: number[] = [];
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [], rowCount: 1 };
      if (/^select id, status from mailcrm_job/.test(sql)) {
        const rows = looks.shift() ?? [];
        return { rows, rowCount: rows.length };
      }
      if (/^update mailcrm_job set rerun_requested = true/.test(sql)) return { rows: [], rowCount: flags.shift() ?? 0 };
      if (/^insert into mailcrm_job/.test(sql)) return { rows: [{ id: '8' }], rowCount: 1 };
      throw new Error(`unexpected SQL: ${sql}`);
    });
    transaction.mockImplementation(async (fn: (client: { query: typeof query }) => Promise<unknown>) => fn({ query }));
    const ask = () => enqueueJob('recalculate_global', { reason: 'test' }, { dedupeKey: 'recalculate_global' });
    const sqls = () => query.mock.calls.map((c) => String(c[0]));

    // Still running: flagged to run once more. The flag is conditional on it still running.
    looks = [[{ id: '7', status: 'running' }]];
    flags = [1];
    expect(await ask()).toBe('7');
    expect(sqls().find((s) => s.startsWith('update mailcrm_job'))).toMatch(/where id = \$1 and status = 'running'$/);

    // It finished between the look and the flag (finish() takes no lock): a new job is queued.
    query.mockClear();
    looks = [[{ id: '7', status: 'running' }], []];
    flags = [0];
    expect(await ask()).toBe('8');
    expect(sqls().some((s) => s.startsWith('insert into mailcrm_job'))).toBe(true);

    // It finished with a rerun already asked for, so it is queued again: that one is kept.
    query.mockClear();
    looks = [[{ id: '7', status: 'running' }], [{ id: '7', status: 'queued' }]];
    flags = [0];
    expect(await ask()).toBe('7');
    expect(sqls().some((s) => s.startsWith('insert into mailcrm_job'))).toBe(false);
  });
});

describe('MailCRM public router', { timeout: 60_000 }, () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('has no OAuth callback or connect pages any more (404)', async () => {
    vi.resetModules();
    process.env = { ...originalEnv, ...TEST_ENV };
    const { mailcrmPublicRouter } = await import('../../src/modules/mailcrm');
    const a = express();
    a.use('/api/v1/public/mailcrm', mailcrmPublicRouter);
    for (const path of ['/oauth/google/callback?code=a&state=b', '/oauth/office365/callback', '/oauth/connected?email=a@b.c&sig=x']) {
      expect((await request(a).get('/api/v1/public/mailcrm' + path)).status, path).toBe(404);
    }
  });

  it('the HTML page helper escapes its title', async () => {
    const { htmlPage } = await import('../../src/modules/mailcrm/public.routes');
    const html = htmlPage('<script>x</script>', 'ok');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('<script>x</script>');
  });
});
