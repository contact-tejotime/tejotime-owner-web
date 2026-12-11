import { createHmac } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tracking domains and Beacon relays (docs/mailcrm.md §Tracking domains and Beacon). The relay side
 * runs against a stand-in relay in scripts/smoke-mailcrm-tracking.mjs; this file covers the rules
 * that need no relay and no network:
 *   - the setup URL, the relay's network errors in words, the links registered with each email
 *     (the open pixel always among them), and batches of 250;
 *   - which hostnames are accepted, and what Verify says for each way a hostname can fail;
 *   - where a mailbox's links point (relay, own hostname, app) and the preview unsubscribe link;
 *   - every refusal of the ingest route, the signature taken over the exact bytes, and an event only
 *     counting for a link of the mailbox whose secret signed it;
 *   - the tracking-host guard: tracking links pass, anything else on a tracking hostname is vague.
 */

vi.hoisted(() => {
  // Before any import reads config/env (dotenv never overrides what is already set).
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    ENCRYPTION_DATA_KEY: '',
    APP_BASE_URL: 'https://api.example.test',
    MAILCRM_PUBLIC_BASE_URL: 'https://mail.example.test',
    MAILCRM_MODE: 'production',
    MAILCRM_TRACKING_CNAME_UI: 'true',
  });
});

const db = vi.hoisted(() => ({
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
}));
vi.mock('../../src/db/pool', () => ({
  one: db.one,
  many: db.many,
  exec: vi.fn(async () => 1),
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn(), totalCount: 0, idleCount: 0, waitingCount: 0 },
}));

const net = vi.hoisted(() => ({ safeGet: vi.fn(), safePost: vi.fn() }));
vi.mock('../../src/lib/safe-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/safe-fetch')>()),
  safeGet: net.safeGet,
  safePost: net.safePost,
}));

// No DNS: the address check is the outbound module's own business, tested in mailcrm-extras.
const outbound = vi.hoisted(() => ({ checkTargetAtSave: vi.fn(async (): Promise<string | null> => null) }));
vi.mock('../../src/modules/mailcrm/outbound', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/mailcrm/outbound')>()),
  checkTargetAtSave: outbound.checkTargetAtSave,
}));

const events = vi.hoisted(() => ({
  recordOpen: vi.fn(async () => true),
  recordClick: vi.fn(async () => 'https://brand.example/x'),
  unsubscribe: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../../src/modules/mailcrm/tracking-events', () => events);

import { SafeFetchError } from '../../src/lib/safe-fetch';
import {
  BEACON_REGISTER_BATCH,
  beaconCredsOf,
  describeNetworkError,
  ingestBeaconEvent,
  parseSetupUrl,
  registerBeaconItems,
  sendItems,
  type BeaconItem,
} from '../../src/modules/mailcrm/beacon';
import { PUBLIC_PREFIX, cnameTarget, previewUnsubscribeUrl, trackingBaseFor } from '../../src/modules/mailcrm/config';
import { clearTrackingHostCache, domainProblem, serverInfo, trackingHostGuard, verifyTrackingDomain } from '../../src/modules/mailcrm/tracking-domains';

const APP = 'https://mail.example.test';

beforeEach(() => {
  vi.clearAllMocks();
  db.one.mockImplementation(async () => null);
  db.many.mockImplementation(async () => []);
  outbound.checkTargetAtSave.mockImplementation(async () => null);
  clearTrackingHostCache();
});

// ---- The relay client ----

describe('the Beacon setup URL', () => {
  it('gives the relay origin and its token, whatever else the link carries', () => {
    expect(parseSetupUrl('https://track.brand.example/?token=abc123')).toEqual({ base: 'https://track.brand.example', token: 'abc123' });
    expect(parseSetupUrl('  http://localhost:9197/setup/page?x=1&token=t-2&y=2  ')).toEqual({ base: 'http://localhost:9197', token: 't-2' });
  });

  it('says what is wrong with a link it cannot use', () => {
    expect(() => parseSetupUrl('track.brand.example')).toThrow('That is not a valid setup URL');
    expect(() => parseSetupUrl('ftp://track.brand.example/?token=a')).toThrow('The setup URL must start with http:// or https://');
    expect(() => parseSetupUrl('https://track.brand.example/')).toThrow('The setup URL has no token');
    expect(() => parseSetupUrl('https://track.brand.example/?token=%20')).toThrow('The setup URL has no token');
  });
});

describe("the relay's network errors in words", () => {
  it.each([
    [new SafeFetchError('TIMEOUT', 'timed out'), 'it did not answer in time'],
    [new SafeFetchError('BLOCKED', 'blocked'), 'that address is private or not allowed'],
    [new SafeFetchError('NETWORK', 'failed', 'ENOTFOUND'), 'the name does not resolve (check its DNS record)'],
    [new SafeFetchError('NETWORK', 'failed', 'ECONNREFUSED'), 'the connection was refused'],
    [new SafeFetchError('NETWORK', 'failed', 'ECONNRESET'), 'the connection was dropped'],
    [new SafeFetchError('NETWORK', 'failed', 'CERT_HAS_EXPIRED'), 'its HTTPS certificate is not valid (yet)'],
    [new SafeFetchError('NETWORK', 'failed', 'ERR_TLS_CERT_ALTNAME_INVALID'), 'its HTTPS certificate is not valid (yet)'],
    [new SafeFetchError('NETWORK', 'The request failed'), 'The request failed'],
    [new Error('boom'), 'boom'],
  ])('%s', (err, words) => {
    expect(describeNetworkError(err)).toBe(words);
  });
});

describe('the links registered with each email', () => {
  it('always include the open pixel, then each link with its address, then the unsubscribe link', () => {
    const items = sendItems(7, 'open-1', [{ token: 'c-1', url: 'https://brand.example/a' }, { token: 'c-2', url: 'https://brand.example/b' }], 'u-1');
    expect(items).toEqual([
      { kind: 'open', token: 'open-1', inbox_id: 7 },
      { kind: 'click', token: 'c-1', original_url: 'https://brand.example/a', inbox_id: 7 },
      { kind: 'click', token: 'c-2', original_url: 'https://brand.example/b', inbox_id: 7 },
      { kind: 'unsubscribe', token: 'u-1', inbox_id: 7 },
    ]);
    // With no links (and tracking of opens off), the pixel is still registered: a relay that later
    // receives it must not count it as a link MailCRM forgot.
    expect(sendItems(7, 'open-2', [], 'u-2').map((i) => i.kind)).toEqual(['open', 'unsubscribe']);
  });

  it('go in batches of 250, with the relay token, and a refusal stops the send', async () => {
    net.safePost.mockResolvedValue({ status: 200, contentType: 'application/json', body: Buffer.from('{"ok":true}') });
    const items: BeaconItem[] = Array.from({ length: 600 }, (_, i) => ({ kind: 'open', token: `t${i}`, inbox_id: 7 }));
    await registerBeaconItems({ base: 'https://relay.example', token: 'relay-token', inboxId: 7 }, items);

    expect(BEACON_REGISTER_BATCH).toBe(250);
    expect(net.safePost).toHaveBeenCalledTimes(3);
    const sizes = net.safePost.mock.calls.map((c) => (JSON.parse(String(c[1])) as { items: unknown[] }).items.length);
    expect(sizes).toEqual([250, 250, 100]);
    const [url, , opts] = net.safePost.mock.calls[0]!;
    expect(url).toBe('https://relay.example/api/v1/register');
    expect((opts as { headers: Record<string, string> }).headers.authorization).toBe('Bearer relay-token');

    net.safePost.mockResolvedValueOnce({ status: 503, contentType: 'text/plain', body: Buffer.from('busy') });
    await expect(registerBeaconItems({ base: 'https://relay.example', token: 'relay-token', inboxId: 7 }, items.slice(0, 1))).rejects.toThrow(
      'The Beacon refused the links: HTTP 503',
    );
  });

  it('need both the relay address and its token', () => {
    const row = { id: 'mb-1', beacon_inbox_id: '7', beacon_connected: true, beacon_base_url: 'https://relay.example/', beacon_setup_token_sealed: 'tok' };
    expect(beaconCredsOf(row)).toEqual({ base: 'https://relay.example', token: 'tok', inboxId: 7 });
    expect(beaconCredsOf({ ...row, beacon_setup_token_sealed: null })).toBeNull();
    expect(beaconCredsOf({ ...row, beacon_base_url: ' ' })).toBeNull();
  });
});

// ---- Tracking hostnames ----

describe('which tracking hostnames are accepted', () => {
  it.each(['track.brand.example', 'a-b.c.io', 'x1.y2.z3.example'])('%s', (d) => expect(domainProblem(d)).toBeNull());

  it('refuses the rest, saying why', () => {
    expect(domainProblem('')).toBe('Enter a hostname such as track.yourdomain.com');
    expect(domainProblem('localhost')).toBe('Enter a hostname such as track.yourdomain.com');
    expect(domainProblem('203.0.113.7')).toBe('IP addresses are not allowed: use a hostname');
    expect(domainProblem('[2001:db8::1]')).toBe('IP addresses are not allowed: use a hostname');
    expect(domainProblem('track.brand.example:8443')).toBe('Leave out the port: tracking links always use HTTPS on port 443');
    for (const bad of ['exa_mple.com', 'a..b.com', '-a.com', 'a-.com', `${'x'.repeat(64)}.com`]) {
      expect(domainProblem(bad)).toBe('That is not a valid hostname');
    }
  });
});

describe('Verify', () => {
  const probe = `https://track.brand.example${PUBLIC_PREFIX}/tracking-probe`;
  const answer = (status: number, body: string) => net.safeGet.mockResolvedValueOnce({ status, contentType: 'application/json', body: Buffer.from(body) });

  it("passes a hostname that reaches this server's tracking check over HTTPS, cleaning what was typed", async () => {
    answer(200, '{"ok":true}');
    await expect(verifyTrackingDomain(' HTTPS://Track.Brand.Example/some/path?x=1 ')).resolves.toEqual({ ok: true });
    expect(net.safeGet).toHaveBeenCalledWith(probe, expect.objectContaining({ timeoutMs: 30_000 }));
  });

  it('explains every other outcome without probing a name it refuses', async () => {
    await expect(verifyTrackingDomain('203.0.113.7')).resolves.toEqual({ ok: false, error: 'IP addresses are not allowed: use a hostname' });
    expect(net.safeGet).not.toHaveBeenCalled();

    outbound.checkTargetAtSave.mockResolvedValueOnce('it points at a private address');
    await expect(verifyTrackingDomain('track.brand.example')).resolves.toEqual({ ok: false, error: 'That domain is not allowed: it points at a private address' });
    expect(net.safeGet).not.toHaveBeenCalled();

    answer(301, '');
    const redirect = await verifyTrackingDomain('track.brand.example');
    expect(redirect).toMatchObject({ ok: false });
    expect((redirect as { error: string }).error).toContain(`point its CNAME at ${cnameTarget()}`);

    answer(404, 'not found');
    await expect(verifyTrackingDomain('track.brand.example')).resolves.toEqual({
      ok: false,
      error: 'The probe answered HTTP 404: the domain reaches a server, but not this one',
    });

    answer(200, '<html>parked domain</html>');
    await expect(verifyTrackingDomain('track.brand.example')).resolves.toEqual({ ok: false, error: 'The domain answered, but not with this server’s tracking check' });

    net.safeGet.mockRejectedValueOnce(new SafeFetchError('NETWORK', 'failed', 'CERT_HAS_EXPIRED'));
    await expect(verifyTrackingDomain('track.brand.example')).resolves.toEqual({
      ok: false,
      error: 'Could not reach https://track.brand.example: its HTTPS certificate is not valid (yet)',
    });
  });
});

describe('where a mailbox’s links point', () => {
  it('a connected relay first, then its own hostname, then the app address', () => {
    expect(trackingBaseFor({})).toBe(`${APP}${PUBLIC_PREFIX}`);
    expect(trackingBaseFor({ tracking_domain: 'track.brand.example' })).toBe(`https://track.brand.example${PUBLIC_PREFIX}`);
    expect(trackingBaseFor({ tracking_domain: 'track.brand.example', beacon_connected: true, beacon_base_url: 'https://relay.example/' })).toBe(
      'https://relay.example',
    );
    // An address left behind by a relay that is no longer connected is not used.
    expect(trackingBaseFor({ beacon_connected: false, beacon_base_url: 'https://relay.example' })).toBe(`${APP}${PUBLIC_PREFIX}`);
  });

  it("a preview's unsubscribe link stays on this server behind a relay, which does not know the placeholder", () => {
    expect(previewUnsubscribeUrl({ beacon_connected: true, beacon_base_url: 'https://relay.example' })).toBe(`${APP}${PUBLIC_PREFIX}/u/preview`);
    expect(previewUnsubscribeUrl({ tracking_domain: 'track.brand.example' })).toBe(`https://track.brand.example${PUBLIC_PREFIX}/u/preview`);
    expect(previewUnsubscribeUrl(null)).toBe(`${APP}${PUBLIC_PREFIX}/u/preview`);
  });

  it('server info tells the panel the CNAME target and where a proxy asks before issuing a certificate', () => {
    expect(serverInfo('9.9.9')).toEqual({
      version: '9.9.9',
      mode: 'production',
      baseUrl: APP,
      trackingBaseUrl: `${APP}${PUBLIC_PREFIX}`,
      cnameTarget: 'mail.example.test',
      customTrackingCnameUiEnabled: true,
      tlsAskUrl: `${APP}${PUBLIC_PREFIX}/tls-ask`,
    });
  });
});

// ---- Ingest ----

describe("the relay's events", () => {
  const SECRET = 'relay-secret';
  const sign = (body: Buffer | string, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const send = (payload: unknown, signature?: string) => {
    const raw = Buffer.from(JSON.stringify(payload));
    return ingestBeaconEvent(raw, signature ?? sign(raw));
  };

  beforeEach(() => {
    db.one.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('from mailcrm_mailbox where beacon_inbox_id')) {
        if (params[0] === 7) return { id: 'mb-1', beacon_webhook_secret_sealed: SECRET };
        if (params[0] === 8) return { id: 'mb-2', beacon_webhook_secret_sealed: null };
        return null;
      }
      const ownedBy1 = params[1] === 'mb-1';
      if (sql.includes('from mailcrm_email_log where open_token')) return ownedBy1 && params[0] === 'open-1' ? { '?column?': 1 } : null;
      if (sql.includes('from mailcrm_tracked_link')) return ownedBy1 && params[0] === 'click-1' ? { original_url: 'https://brand.example/a' } : null;
      if (sql.includes('from mailcrm_unsub_token')) return ownedBy1 && params[0] === 'unsub-1' ? { '?column?': 1 } : null;
      return null;
    });
  });

  it('refuse a body that is not a JSON object (400)', async () => {
    for (const raw of [Buffer.from('{not json'), Buffer.from('[]'), Buffer.from('null'), null]) {
      await expect(ingestBeaconEvent(raw, '')).resolves.toEqual({ status: 400, body: { ok: false, error: 'invalid JSON body' } });
    }
  });

  it('refuse an event with no usable mailbox number or kind (422)', async () => {
    for (const p of [{ inbox_id: '7', kind: 'open' }, { inbox_id: 7.5, kind: 'open' }, { inbox_id: 7, kind: 'bounce' }, { kind: 'open' }]) {
      await expect(send(p)).resolves.toEqual({ status: 422, body: { ok: false, error: 'invalid payload' } });
    }
  });

  it('refuse an unknown mailbox, one with no relay secret, and every signature but the right one (401)', async () => {
    const unknown = { status: 401, body: { ok: false, error: 'unknown mailbox or Beacon not configured' } };
    await expect(send({ inbox_id: 99, kind: 'open', path_token: 'open-1' })).resolves.toEqual(unknown);
    await expect(send({ inbox_id: 8, kind: 'open', path_token: 'open-1' })).resolves.toEqual(unknown);

    const bad = { status: 401, body: { ok: false, error: 'invalid signature' } };
    const payload = { inbox_id: 7, kind: 'open', path_token: 'open-1' };
    const raw = Buffer.from(JSON.stringify(payload));
    await expect(ingestBeaconEvent(raw, '')).resolves.toEqual(bad);
    await expect(ingestBeaconEvent(raw, sign(raw, 'another-secret'))).resolves.toEqual(bad);
    await expect(ingestBeaconEvent(raw, sign(raw).slice('sha256='.length))).resolves.toEqual(bad);
    // The same event laid out differently is different bytes: the signature is over what was sent.
    const pretty = Buffer.from(JSON.stringify(payload, null, 2));
    await expect(ingestBeaconEvent(pretty, sign(raw))).resolves.toEqual(bad);
    // Upper-case hex is the same signature.
    await expect(ingestBeaconEvent(raw, `sha256=${sign(raw).slice(7).toUpperCase()}`)).resolves.toEqual({ status: 200, body: { ok: true } });
    expect(events.recordOpen).toHaveBeenCalledTimes(1);
  });

  it('refuse a signed event that is incomplete (422)', async () => {
    await expect(send({ inbox_id: 7, kind: 'open' })).resolves.toEqual({ status: 422, body: { ok: false, error: 'missing path_token' } });
    await expect(send({ inbox_id: 7, kind: 'open', path_token: 'open-1', ip_address: 5 })).resolves.toEqual({
      status: 422,
      body: { ok: false, error: 'invalid ip_address' },
    });
    await expect(send({ inbox_id: 7, kind: 'click', path_token: 'click-1' })).resolves.toEqual({
      status: 422,
      body: { ok: false, error: 'click requires original_url' },
    });
    expect(events.recordOpen).not.toHaveBeenCalled();
    expect(events.recordClick).not.toHaveBeenCalled();
  });

  it("count an event only for a link of the mailbox whose secret signed it; another's is skipped", async () => {
    const skipped = { status: 200, body: { ok: true, skipped: true } };
    const ok = { status: 200, body: { ok: true } };

    await expect(send({ inbox_id: 7, kind: 'open', path_token: 'open-of-another-mailbox' })).resolves.toEqual(skipped);
    await expect(send({ inbox_id: 7, kind: 'open', path_token: 'open-1', ip_address: '203.0.113.7', user_agent: 'Mail/1' })).resolves.toEqual(ok);
    expect(events.recordOpen).toHaveBeenCalledTimes(1);
    expect(events.recordOpen).toHaveBeenCalledWith('open-1', '203.0.113.7', 'Mail/1');

    // A click must name the address its link goes to.
    await expect(send({ inbox_id: 7, kind: 'click', path_token: 'click-1', original_url: 'https://elsewhere.example/' })).resolves.toEqual(skipped);
    await expect(send({ inbox_id: 7, kind: 'click', path_token: 'click-1', original_url: 'https://brand.example/a' })).resolves.toEqual(ok);
    expect(events.recordClick).toHaveBeenCalledTimes(1);

    await expect(send({ inbox_id: 7, kind: 'unsubscribe', path_token: 'unsub-of-another-mailbox' })).resolves.toEqual(skipped);
    await expect(send({ inbox_id: 7, kind: 'unsubscribe', path_token: 'unsub-1' })).resolves.toEqual(ok);
    expect(events.unsubscribe).toHaveBeenCalledTimes(1);
    expect(events.unsubscribe).toHaveBeenCalledWith('unsub-1');
  });

  it('the route answers a body it cannot take in the relay’s own words, never with a 500', async () => {
    await import('../../src/modules/mailcrm/tracking.routes'); // registers the route
    const { mailcrmPublicRouter } = await import('../../src/modules/mailcrm/public.routes');
    const app = express();
    app.use(mailcrmPublicRouter);
    const post = () => request(app).post('/api/beacon/ingest');

    const big = await post().set('content-type', 'application/json').send(Buffer.alloc(64 * 1024 + 1, 0x20));
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ ok: false, error: 'body too large' });

    const unreadable = await post().set('content-type', 'application/json').set('content-encoding', 'x-unknown').send('{}');
    expect(unreadable.status).toBe(415);
    expect(unreadable.body).toEqual({ ok: false, error: 'unreadable body' });

    const notJson = await post().set('content-type', 'text/plain').send('not json');
    expect(notJson.status).toBe(400);
    expect(notJson.body).toEqual({ ok: false, error: 'invalid JSON body' });
    expect(events.recordOpen).not.toHaveBeenCalled();
  });
});

// ---- The tracking-host guard ----

describe('a tracking hostname', () => {
  const app = express();
  app.use(trackingHostGuard);
  app.use((_req, res) => {
    res.json({ passed: true });
  });
  const get = (host: string, path: string) => request(app).get(path).set('Host', host);

  beforeEach(() => {
    db.many.mockImplementation(async (sql: string) => (sql.includes('tracking_domain') ? [{ d: 'track.brand.example' }] : []));
  });

  it('answers its tracking links', async () => {
    for (const path of ['/o/abc', '/c/abc', '/u/abc', '/u/abc/', '/tracking-probe']) {
      const res = await get('track.brand.example', `${PUBLIC_PREFIX}${path}`);
      expect(res.body, path).toEqual({ passed: true });
    }
  });

  it('gives nothing away for anything else', async () => {
    for (const path of ['/', '/api/v1/admin/mailcrm/mailboxes', `${PUBLIC_PREFIX}/o/abc/more`, `${PUBLIC_PREFIX}/tls-ask`, `${PUBLIC_PREFIX}/api/beacon/ingest`]) {
      const res = await get('Track.Brand.Example', path);
      expect(res.status, path).toBe(200);
      expect(res.body, path).toEqual({ ts: null, ref: 0 });
    }
  });

  it("never stands in the way of the API's own names, addresses or other hosts", async () => {
    for (const host of ['mail.example.test', 'api.example.test', 'localhost', '127.0.0.1', 'other.example']) {
      const res = await get(host, '/api/v1/admin/mailcrm/mailboxes');
      expect(res.body, host).toEqual({ passed: true });
    }
  });
});
