import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * MailCRM's API-key mount (/api/v1/mailcrm-api/*, docs/mailcrm.md §API keys) and its MCP endpoint,
 * through the real routers and error handler. Stubbed: the database. Proves:
 *   - EVERY route on the MailCRM router maps to a known scope, except the API-key routes, which no
 *     key can reach (read from the router itself, so a route added later cannot slip past);
 *   - keys: the format, the hash, scope checks, expiry/revocation by query, an employee's key refused;
 *   - a request with a key never reaches a route its scopes do not cover;
 *   - MCP: initialize, tools/list filtered by scope, tools/call, notifications, GET 405, batches.
 */

const { many, one, exec, transaction } = vi.hoisted(() => ({
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  exec: vi.fn(async (_sql: string, _params?: unknown[]) => 1),
  transaction: vi.fn(),
}));

vi.mock('../../src/db/pool', () => ({ exec, many, one, transaction, pool: { on: vi.fn() } }));

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const KEY_ID = '22222222-2222-4222-8222-222222222222';
const UUID = '11111111-1111-4111-8111-111111111111';
const BASE = '/api/v1/mailcrm-api';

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
  ENCRYPTION_DATA_KEY: '',
  MAILCRM_MODE: 'production',
  MAILCRM_MAILBOXES: '',
  MAILCRM_TEST_TO: '',
  MAILCRM_SMTP_HOST: '',
  MAILCRM_SMTP_PORT: '',
  MAILCRM_IMAP_HOST: 'imappro.zoho.in',
  MAILCRM_IMAP_PORT: '',
  // The origins the API trusts; MCP refuses a browser request from any other (DNS-rebinding guard).
  CORS_ALLOWED_ORIGINS: 'https://admin.example.test',
};

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** The key row the lookup returns: whatever `keyState` says. */
const keyState = { scopes: ['leads:read'] as string[], role: 'owner' as 'owner' | 'employee', active: true, found: true };

function stubKeyLookup() {
  one.mockImplementation(async (sql: string) => {
    if (sql.includes('from mailcrm_api_key k join admins')) {
      return keyState.found
        ? { id: KEY_ID, scopes: keyState.scopes, last_used_at: null, admin_id: ADMIN_ID, mobile: '919399385943', role: keyState.role, is_active: keyState.active }
        : null;
    }
    return null;
  });
}

describe('MailCRM API keys and MCP', { timeout: 60_000 }, () => {
  const originalEnv = { ...process.env };
  let ipSeq = 0;
  /** A fresh client address per request, so the rejected-key limiter never trips mid-walk. */
  const nextIp = () => `10.9.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

  async function load() {
    process.env = { ...originalEnv, ...TEST_ENV };
    return import('../../src/modules/mailcrm');
  }

  async function routeTable(): Promise<[Method, string][]> {
    const { mailcrmRouter } = await load();
    const out: [Method, string][] = [];
    for (const layer of (mailcrmRouter as unknown as { stack: { route?: { path: string; methods: Record<string, boolean> } }[] }).stack) {
      if (!layer.route) continue;
      const path = layer.route.path.replace(/:[A-Za-z]+(\([^)]*\))?/g, UUID);
      for (const m of Object.keys(layer.route.methods)) out.push([m as Method, path]);
    }
    return out;
  }

  async function app() {
    const { mailcrmApiRouter } = await load();
    const { errorHandler } = await import('../../src/middleware/error-handler');
    const { requestId } = await import('../../src/middleware/request-id');
    const a = express();
    a.set('trust proxy', true);
    a.use(express.json());
    a.use(requestId);
    a.use(BASE, mailcrmApiRouter);
    a.use(errorHandler);
    return a;
  }

  async function validKey(): Promise<string> {
    const { generateApiKey } = await import('../../src/modules/mailcrm/api-keys');
    return generateApiKey().key;
  }

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv, ...TEST_ENV };
    many.mockReset();
    many.mockResolvedValue([]);
    one.mockReset();
    one.mockResolvedValue(null);
    exec.mockReset();
    exec.mockResolvedValue(1);
    transaction.mockReset();
    Object.assign(keyState, { scopes: ['leads:read'], role: 'owner', active: true, found: true });
    stubKeyLookup();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
  });

  it('maps every MailCRM route to a known scope, and no key can reach the API-key routes', async () => {
    const { scopeFor, API_KEY_SCOPES } = await import('../../src/modules/mailcrm/api-keys');
    const routes = await routeTable();
    expect(routes.length).toBeGreaterThan(100);
    const keyRoutes = routes.filter(([, p]) => p.startsWith('/settings/api-keys'));
    expect(keyRoutes.length).toBe(4);
    for (const [method, path] of routes) {
      const scope = scopeFor(method, path);
      if (path.startsWith('/settings/api-keys')) expect(scope, `${method} ${path}`).toBeNull();
      else expect(API_KEY_SCOPES, `${method} ${path} → ${scope}`).toContain(scope);
    }
    // The router matches paths case-insensitively and a client may percent-encode: still refused.
    expect(scopeFor('GET', '/Settings/API-Keys')).toBeNull();
    expect(scopeFor('POST', '/settings/%61pi-keys')).toBeNull();
    expect(scopeFor('GET', '//settings//api-keys/')).toBeNull();
    expect(scopeFor('GET', '/nowhere')).toBeNull();
    // Areas and methods.
    expect(scopeFor('GET', '/campaigns/x/leads')).toBe('campaigns:read');
    expect(scopeFor('POST', '/campaigns/x/leads')).toBe('campaigns:write');
    expect(scopeFor('POST', '/smtp/mailboxes/x/diagnose')).toBe('mailboxes:write');
    expect(scopeFor('GET', '/health')).toBe('health:read');
    expect(scopeFor('POST', '/health/queue-mode')).toBe('settings:write');
    expect(scopeFor('GET', '/settings/backup/config')).toBe('backup:read');
    expect(scopeFor('POST', '/settings/backup/run')).toBe('backup:write');
    expect(scopeFor('POST', '/analytics/daily')).toBeNull();
  });

  it('keys are mc_ + 64 url-safe characters; the stored hash is an HMAC, never the key', async () => {
    const { generateApiKey, hashApiKey } = await import('../../src/modules/mailcrm/api-keys');
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.key).toMatch(/^mc_[A-Za-z0-9_-]{64}$/);
    expect(a.prefix).toBe(a.key.slice(0, 12));
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(hashApiKey(a.key));
    expect(a.hash).not.toBe(b.hash);
    expect(a.hash).not.toContain(a.key.slice(3, 20));
  });

  it('creating a key: scopes are checked and ordered; the key comes back once', async () => {
    const { createApiKey, normalizeScopes } = await import('../../src/modules/mailcrm/api-keys');
    expect(normalizeScopes(['leads:write', 'LEADS:read', 'leads:write'])).toEqual(['leads:read', 'leads:write']);
    expect(() => normalizeScopes(['leads:admin'])).toThrow(/Unknown scope/);
    expect(() => normalizeScopes([])).toThrow(/at least one scope/);
    one.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('count(*)')) return { n: 0 };
      if (sql.startsWith('insert into mailcrm_api_key')) {
        const p = params as unknown[];
        return { id: KEY_ID, name: p[1], prefix: p[3], scopes: p[4], revoked: false, expires_at: null, last_used_at: null, created_at: new Date() };
      }
      return null;
    });
    const made = await createApiKey(ADMIN_ID, { name: ' n8n ', scopes: ['campaigns:write', 'leads:read'], expiresInDays: 30 });
    expect(made.key).toMatch(/^mc_/);
    expect(made.prefix).toBe(made.key.slice(0, 12));
    expect(made.scopes).toEqual(['campaigns:write', 'leads:read']);
    const insert = one.mock.calls.find(([sql]) => sql.startsWith('insert into mailcrm_api_key'))!;
    const params = insert[1] as unknown[];
    expect(params[1]).toBe('n8n');
    expect(params[2]).toMatch(/^[0-9a-f]{64}$/); // the hash
    expect(params).not.toContain(made.key); // never the key itself
    expect(params[5]).toBe(30);
    // The 51st active key is refused.
    one.mockImplementation(async (sql: string) => (sql.includes('count(*)') ? { n: 50 } : null));
    await expect(createApiKey(ADMIN_ID, { name: 'x', scopes: ['leads:read'] })).rejects.toThrow(/at most 50/);
  });

  it('401 without a key, with a malformed one, a panel token, an unknown key, or an employee’s key', async () => {
    const a = await app();
    const routes = await routeTable();
    for (const [method, path] of routes) {
      const res = await request(a)[method](BASE + path).set('x-forwarded-for', nextIp());
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    expect((await request(a).get(`${BASE}/leads`).set('x-api-key', 'qk_nope').set('x-forwarded-for', nextIp())).status).toBe(401);
    const jwt = await request(a).get(`${BASE}/leads`).set('authorization', 'Bearer aaa.bbb.ccc').set('x-forwarded-for', nextIp());
    expect(jwt.status).toBe(401);
    expect(jwt.body.error.message).toMatch(/MailCRM API key/);
    keyState.found = false;
    const unknown = await request(a).get(`${BASE}/leads`).set('x-api-key', await validKey()).set('x-forwarded-for', nextIp());
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.message).toBe('Invalid API key');
    // The lookup itself asks for a live key: not revoked, not expired.
    const lookup = one.mock.calls.find(([sql]) => sql.includes('from mailcrm_api_key k join admins'))![0];
    expect(lookup).toMatch(/not k\.revoked/);
    expect(lookup).toMatch(/k\.expires_at is null or k\.expires_at > now\(\)/);
    keyState.found = true;
    keyState.role = 'employee';
    expect((await request(a).get(`${BASE}/leads`).set('x-api-key', await validKey()).set('x-forwarded-for', nextIp())).status).toBe(401);
    keyState.role = 'owner';
    keyState.active = false;
    expect((await request(a).get(`${BASE}/leads`).set('x-api-key', await validKey()).set('x-forwarded-for', nextIp())).status).toBe(401);
  });

  it('too many rejected keys from one address are throttled', async () => {
    const a = await app();
    keyState.found = false;
    const key = await validKey();
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await request(a).get(`${BASE}/leads`).set('x-api-key', key).set('x-forwarded-for', '10.1.1.1')).status);
    expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(30)).toEqual([429, 429]);
  });

  it('a key reaches only what its scopes cover; Bearer works like X-API-Key', async () => {
    const a = await app();
    const key = await validKey();
    keyState.scopes = ['leads:read'];
    const ok = await request(a).get(`${BASE}/leads`).set('x-api-key', key).set('x-forwarded-for', nextIp());
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual([]);
    const bearer = await request(a).get(`${BASE}/leads`).set('authorization', `Bearer ${key}`).set('x-forwarded-for', nextIp());
    expect(bearer.status).toBe(200);
    for (const [method, path] of [
      ['post', '/leads/bulk-status'],
      ['get', '/campaigns'],
      ['get', '/settings/webhooks'],
      ['get', '/settings/backup/config'],
    ] as [Method, string][]) {
      const res = await request(a)[method](BASE + path).set('x-api-key', key).set('x-forwarded-for', nextIp()).send({});
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error.code).toBe('MISSING_SCOPE');
    }
    // Even a key with every scope cannot list, make or revoke keys.
    const { API_KEY_SCOPES } = await import('../../src/modules/mailcrm/api-keys');
    keyState.scopes = [...API_KEY_SCOPES];
    for (const [method, path] of [
      ['get', '/settings/api-keys'],
      ['get', '/settings/api-keys/scopes'],
      ['post', '/settings/api-keys'],
      ['delete', `/settings/api-keys/${UUID}`],
      ['get', '/Settings/Api-Keys'],
    ] as [Method, string][]) {
      const res = await request(a)[method](BASE + path).set('x-api-key', key).set('x-forwarded-for', nextIp()).send({ name: 'x', scopes: ['leads:read'] });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    // Nor stage or restore a backup. The answer says who can: it said "done from the panel" until the
    // panel lost its restore screen (2026-12-11).
    for (const path of ['/settings/backup/copies/a.mcbk/stage', '/settings/backup/restore/metadata', '/settings/backup/restore/preview', '/settings/backup/restore/execute']) {
      const res = await request(a).post(BASE + path).set('x-api-key', key).set('x-forwarded-for', nextIp()).send({ restoreToken: 'x'.repeat(16) });
      expect(res.status, path).toBe(403);
      expect(res.body.error.message, path).toBe('Only the owner, signed in, can restore a backup; an API key cannot do it');
    }
    expect(exec.mock.calls.some(([sql]) => sql.startsWith('update mailcrm_api_key set revoked'))).toBe(false);
    expect(one.mock.calls.some(([sql]) => sql.startsWith('insert into mailcrm_api_key'))).toBe(false);
  });

  it('records the key’s use at most once a minute, and ignores the panel-only client-IP header', async () => {
    const a = await app();
    const key = await validKey();
    keyState.scopes = ['settings:read'];
    const ip = nextIp();
    const res = await request(a).get(`${BASE}/settings/known-ips`).set('x-api-key', key).set('x-forwarded-for', ip).set('x-mailcrm-client-ip', '203.0.113.7');
    expect(res.status).toBe(200);
    expect(res.body.currentIp).toBe(ip);
    await request(a).get(`${BASE}/settings/known-ips`).set('x-api-key', key).set('x-forwarded-for', nextIp());
    const touches = exec.mock.calls.filter(([sql]) => sql.includes('set last_used_at = now()'));
    expect(touches.length).toBe(1);
    expect(touches[0][1]).toEqual([KEY_ID]);
  });

  it('GET /me describes the calling key whatever its scopes, without its owner’s details; no key is a 401', async () => {
    const a = await app();
    const key = await validKey();
    keyState.scopes = ['analytics:read'];
    const created = new Date('2026-12-01T00:00:00Z');
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from mailcrm_api_key k join admins')) {
        return { id: KEY_ID, scopes: keyState.scopes, last_used_at: null, admin_id: ADMIN_ID, mobile: '919399385943', role: 'owner', is_active: true };
      }
      if (sql.includes('from mailcrm_api_key where id = $1')) {
        return { id: KEY_ID, name: 'n8n', prefix: key.slice(0, 12), scopes: keyState.scopes, revoked: false, expires_at: null, last_used_at: null, created_at: created };
      }
      return null;
    });
    const res = await request(a).get(`${BASE}/me`).set('x-api-key', key).set('x-forwarded-for', nextIp());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: KEY_ID,
      name: 'n8n',
      prefix: key.slice(0, 12),
      scopes: ['analytics:read'],
      revoked: false,
      lastUsedAt: null,
      expiresAt: null,
      createdAt: created.toISOString(),
      expired: false,
    });
    const none = await request(a).get(`${BASE}/me`).set('x-forwarded-for', nextIp());
    expect(none.status).toBe(401);
  });

  describe('MCP', () => {
    const rpc = (method: string, params?: object, id: number | string = 1) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

    async function mcp(body: unknown, headers: Record<string, string> = {}) {
      const a = await app();
      const key = await validKey();
      let r = request(a).post(`${BASE}/mcp`).set('x-api-key', key).set('x-forwarded-for', nextIp());
      for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
      return r.send(body as object);
    }

    it('initialize answers the asked protocol version when known, else the newest', async () => {
      const known = await mcp(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
      expect(known.status).toBe(200);
      expect(known.body.result.protocolVersion).toBe('2025-03-26');
      expect(known.body.result.capabilities).toEqual({ tools: { listChanged: false } });
      expect(known.body.result.serverInfo.name).toBe('mailcrm-leads');
      const unknown = await mcp(rpc('initialize', { protocolVersion: '1999-01-01' }));
      expect(unknown.body.result.protocolVersion).toBe('2025-11-25');
      expect(known.headers['mcp-session-id']).toBeUndefined();
    });

    it('tools/list shows only the tools the key may call', async () => {
      keyState.scopes = ['leads:read'];
      const read = await mcp(rpc('tools/list'));
      expect(read.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_leads', 'get_lead']);
      keyState.scopes = ['leads:read', 'leads:write', 'campaigns:write'];
      const all = await mcp(rpc('tools/list'));
      const tools = all.body.result.tools as { name: string; inputSchema: { type: string }; annotations: { destructiveHint: boolean } }[];
      expect(tools.map((t) => t.name)).toEqual(['list_leads', 'get_lead', 'update_lead', 'delete_lead', 'add_campaign_leads']);
      expect(tools.every((t) => t.inputSchema.type === 'object')).toBe(true);
      expect(tools.find((t) => t.name === 'delete_lead')!.annotations.destructiveHint).toBe(true);
    });

    it('tools/call runs a permitted tool, and refuses one outside the key’s scopes', async () => {
      keyState.scopes = ['leads:read'];
      const listed = await mcp(rpc('tools/call', { name: 'list_leads', arguments: { q: 'acme' } }));
      expect(listed.body.result.isError).toBe(false);
      expect(JSON.parse(listed.body.result.content[0].text)).toEqual([]);
      const denied = await mcp(rpc('tools/call', { name: 'delete_lead', arguments: { lead_id: UUID } }));
      expect(denied.body.result.isError).toBe(true);
      expect(JSON.parse(denied.body.result.content[0].text).code).toBe('MISSING_SCOPE');
      expect(transaction).not.toHaveBeenCalled();
      const bad = await mcp(rpc('tools/call', { name: 'get_lead', arguments: { lead_id: '42' } }));
      expect(bad.body.result.isError).toBe(true);
      expect(JSON.parse(bad.body.result.content[0].text).message).toMatch(/lead_id: Must be a UUID/);
      const missing = await mcp(rpc('tools/call', { name: 'get_lead', arguments: { lead_id: UUID } }));
      expect(JSON.parse(missing.body.result.content[0].text)).toMatchObject({ error: true, statusCode: 404 });
      const nope = await mcp(rpc('tools/call', { name: 'drop_tables', arguments: {} }));
      expect(nope.body.error.code).toBe(-32602);
    });

    it('notifications get 202; unknown methods -32601; batches; GET/DELETE 405; bad protocol header 400', async () => {
      const note = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(note.status).toBe(202);
      expect(note.text).toBe('');
      const unknown = await mcp(rpc('resources/list'));
      expect(unknown.body.error.code).toBe(-32601);
      const batch = await mcp([rpc('ping', undefined, 'a'), { jsonrpc: '2.0', method: 'notifications/initialized' }, rpc('ping', undefined, 'b')]);
      expect(batch.body).toEqual([
        { jsonrpc: '2.0', id: 'a', result: {} },
        { jsonrpc: '2.0', id: 'b', result: {} },
      ]);
      const invalid = await mcp({ id: 1, method: 'ping' });
      expect(invalid.body.error.code).toBe(-32600);
      const a = await app();
      const key = await validKey();
      expect((await request(a).get(`${BASE}/mcp`).set('x-api-key', key).set('x-forwarded-for', nextIp())).status).toBe(405);
      expect((await request(a).delete(`${BASE}/mcp`).set('x-api-key', key).set('x-forwarded-for', nextIp())).status).toBe(405);
      const header = await mcp(rpc('ping'), { 'mcp-protocol-version': '1999-01-01' });
      expect(header.status).toBe(400);
      // And the endpoint is behind the key like everything else.
      expect((await request(a).post(`${BASE}/mcp`).set('x-forwarded-for', nextIp()).send(rpc('ping'))).status).toBe(401);
    });

    it('a browser page may call only from an origin the API trusts; a client outside a browser sends none', async () => {
      const foreign = await mcp(rpc('ping'), { origin: 'https://evil.example' });
      expect(foreign.status).toBe(403);
      expect(foreign.body.error).toMatchObject({ code: -32600, message: 'Origin not allowed' });
      const trusted = await mcp(rpc('ping'), { origin: 'https://admin.example.test' });
      expect(trusted.status).toBe(200);
      expect(trusted.body).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
      expect((await mcp(rpc('ping'))).status).toBe(200);
    });
  });
});
