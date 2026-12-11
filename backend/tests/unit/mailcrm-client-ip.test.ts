import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

/**
 * Client addresses behind proxies (docs/mailcrm.md §Addresses behind proxies; Quickly's
 * app/client_ip.py). supertest connects from 127.0.0.1, which plays the proxy. Proves:
 *   - with MAILCRM_TRUSTED_PROXIES blank, MailCRM sees what the API sees (`trust proxy 1`);
 *   - with it set, headers count only on a connection from a listed proxy, in Quickly's order;
 *   - X-Forwarded-For and Forwarded are read from the right, past the listed proxies, so an entry
 *     the client wrote at the left end is not taken (Quickly took it);
 *   - quoted, bracketed and port-suffixed addresses, CIDRs with host bits, and entries that are not
 *     addresses (ignored: a list of none trusts no proxy).
 */

vi.hoisted(() => {
  // Before config/env is read (dotenv never overrides what is already set).
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
    JWT_ACCESS_SECRET: 'test-access-secret',
    JWT_REFRESH_SECRET: 'test-refresh-secret',
    MAILCRM_TRUSTED_PROXIES: ' 127.0.0.1 , not-an-ip, 10.0.0.0/99 ',
  });
});

import { clientIpWith, headerIp, mailcrmClientIp, parseTrustedProxies } from '../../src/modules/mailcrm/client-ip';
import { normalizeIp } from '../../src/modules/mailcrm/outbound';

/** An app that answers with the address MailCRM works out, given MAILCRM_TRUSTED_PROXIES as `raw`. */
function appWith(raw: string | null) {
  const app = express();
  app.set('trust proxy', 1);
  const proxies = parseTrustedProxies(raw)?.list ?? null;
  app.get('/', (req, res) => {
    res.json({ ip: clientIpWith(req, proxies) });
  });
  return app;
}

async function ipFrom(raw: string | null, headers: Record<string, string> = {}): Promise<string | null> {
  let r = request(appWith(raw)).get('/');
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return (await r).body.ip;
}

describe('with MAILCRM_TRUSTED_PROXIES blank', () => {
  it("MailCRM sees what the rest of the API sees: the address the one proxy in front saw", async () => {
    expect(await ipFrom(null, { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' })).toBe('203.0.113.9');
    expect(await ipFrom(null)).toBe('127.0.0.1');
    // Proxy-specific headers are not read without a trusted list.
    expect(await ipFrom(null, { 'cf-connecting-ip': '203.0.113.50' })).toBe('127.0.0.1');
  });
});

describe('with MAILCRM_TRUSTED_PROXIES set', () => {
  const PROXY = '127.0.0.1';

  it("reads the headers in Quickly's order, skipping values that are not addresses", async () => {
    const all = {
      'cf-connecting-ip': '203.0.113.1',
      'true-client-ip': '203.0.113.2',
      'x-forwarded-for': '203.0.113.3',
      'x-real-ip': '203.0.113.4',
      forwarded: 'for=203.0.113.5',
    };
    expect(await ipFrom(PROXY, all)).toBe('203.0.113.1');
    expect(await ipFrom(PROXY, { ...all, 'cf-connecting-ip': 'garbage' })).toBe('203.0.113.2');
    expect(await ipFrom(PROXY, { 'x-forwarded-for': all['x-forwarded-for'], 'x-real-ip': all['x-real-ip'], forwarded: all.forwarded })).toBe('203.0.113.3');
    expect(await ipFrom(PROXY, { 'x-real-ip': all['x-real-ip'], forwarded: all.forwarded })).toBe('203.0.113.4');
    expect(await ipFrom(PROXY, { forwarded: 'for=203.0.113.5' })).toBe('203.0.113.5');
    // A listed proxy that sent nothing usable is known by its own address.
    expect(await ipFrom(PROXY, { 'x-forwarded-for': 'unknown', 'x-real-ip': '' })).toBe('127.0.0.1');
    expect(await ipFrom(PROXY)).toBe('127.0.0.1');
  });

  it('reads the forwarded chain from the right, so an address the client wrote first is not taken', async () => {
    // The client sent "X-Forwarded-For: 1.1.1.1"; the proxy added the address it saw.
    expect(await ipFrom(PROXY, { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' })).toBe('203.0.113.9');
    // Hops that are listed proxies themselves are passed over.
    expect(await ipFrom(`${PROXY}, 10.0.0.0/8`, { 'x-forwarded-for': '1.1.1.1, 203.0.113.9, 10.1.2.3' })).toBe('203.0.113.9');
    // When every hop is a listed proxy, the furthest one is the best there is.
    expect(await ipFrom(`${PROXY}, 10.0.0.0/8`, { 'x-forwarded-for': '10.9.9.9, 10.1.2.3' })).toBe('10.9.9.9');
    expect(await ipFrom(PROXY, { 'x-forwarded-for': 'unknown, 203.0.113.9' })).toBe('203.0.113.9');
    expect(
      await ipFrom(PROXY, { forwarded: 'for=1.1.1.1;proto=https, for="[2001:DB8:0:0::1]:443";by=203.0.113.43, for=unknown' }),
    ).toBe('2001:db8::1');
    expect(await ipFrom(PROXY, { forwarded: 'proto=https;For="192.0.2.60:8080"' })).toBe('192.0.2.60');
  });

  it('ignores every header on a connection that is not from a listed proxy', async () => {
    const forged = { 'cf-connecting-ip': '203.0.113.1', 'x-forwarded-for': '203.0.113.3', 'x-real-ip': '203.0.113.4' };
    expect(await ipFrom('203.0.113.10', forged)).toBe('127.0.0.1');
    // A list in which nothing is an address trusts no one.
    expect(await ipFrom('not-an-ip, 10.0.0.0/99, 1.2.3.4/8/9', forged)).toBe('127.0.0.1');
  });

  it('is what mailcrmClientIp uses, with the configured list (its bad entries ignored)', async () => {
    const app = express();
    app.get('/', (req, res) => {
      res.json({ ip: mailcrmClientIp(req) });
    });
    const res = await request(app).get('/').set('x-forwarded-for', '1.1.1.1, 203.0.113.9');
    expect(res.body.ip).toBe('203.0.113.9');
  });
});

describe('the address forms proxies write', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['  203.0.113.7  ', '203.0.113.7'],
    ['"203.0.113.7"', '203.0.113.7'],
    ['192.0.2.10:443', '192.0.2.10'],
    ['[2001:db8::1]', '2001:db8::1'],
    ['"[2001:DB8::1]:443"', '2001:db8::1'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8::1'],
    ['unknown', null],
    ['_hidden', null],
    ['', null],
    ['203.0.113.7:notaport', null],
  ])('%j → %j', (raw, ip) => {
    expect(headerIp(raw)).toBe(ip);
  });

  it('one spelling per IPv6 address, everywhere MailCRM compares addresses', () => {
    expect(normalizeIp('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1');
    expect(normalizeIp('::1')).toBe('::1');
  });
});

describe('MAILCRM_TRUSTED_PROXIES', () => {
  it('takes addresses and CIDRs, a host address inside a CIDR included, and reports what it ignores', () => {
    const parsed = parseTrustedProxies('10.1.2.3/8, 2001:db8::/32, ::1, 192.0.2.5, bogus, 10.0.0.0/33, /8')!;
    expect(parsed.ignored).toEqual(['bogus', '10.0.0.0/33', '/8']);
    const has = (ip: string) => parsed.list.check(ip, ip.includes(':') ? 'ipv6' : 'ipv4');
    expect(has('10.200.0.1')).toBe(true);
    expect(has('11.0.0.1')).toBe(false);
    expect(has('2001:db8:ffff::1')).toBe(true);
    expect(has('::1')).toBe(true);
    expect(has('192.0.2.5')).toBe(true);
    expect(has('192.0.2.6')).toBe(false);
    expect(parseTrustedProxies('')).toBeNull();
    expect(parseTrustedProxies('   ')).toBeNull();
  });
});
